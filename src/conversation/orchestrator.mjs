import { VirtualBotManager } from "../bots/virtual-bots.mjs";
import { AutonomousResponder } from "../autonomous/auto-responder.mjs";
import { OpenBotError } from "../openbot/client.mjs";
import { ensureOpenBotRunning } from "../openbot/lifecycle.mjs";

const CONSENSUS_MARKERS = ["[CONCLUIDO]", "[DONE]", "[FINALIZADO]"];

/**
 * Orchestrates bidirectional conversations between Antigravity and OpenBot agents,
 * dynamic zero-click Virtual Bots, safe autonomous prompt/approval resolution,
 * multi-bot dialogues, Study-Mode offline queuing, and async inbox messaging.
 */
export class ConversationOrchestrator {
  /**
   * @param {{
   *   client: import("../openbot/client.mjs").OpenBotClient,
   *   store: import("../bus/store.mjs").BridgeStore,
   *   optimizer: import("../optimization/optimizer.mjs").BridgeOptimizer,
   *   virtualBots?: VirtualBotManager,
   *   responder?: AutonomousResponder,
   * }} deps
   */
  constructor({ client, store, optimizer, virtualBots, responder }) {
    this.client = client;
    this.store = store;
    this.optimizer = optimizer;
    this.virtualBots = virtualBots || new VirtualBotManager(store);
    this.responder = responder || new AutonomousResponder({ client, store });
    this.virtualBots.seedDefaultVirtualBots();
  }

  /**
   * Resolve a target bot either as a real OpenBot agent or as a SQLite Virtual Bot
   * multiplexed onto an active host OpenBot agent.
   * @param {string} agentRef
   */
  async #resolveTarget(agentRef) {
    try {
      const agent = await this.client.findAgent(agentRef);
      return { agent, virtualBot: null };
    } catch (error) {
      if (error instanceof OpenBotError && error.code === "NOT_FOUND") {
        const vbot = this.virtualBots.getVirtualBot(agentRef);
        if (vbot) {
          const { hostAgent } = await this.virtualBots.bindToHostAgent(vbot, this.client);
          return { agent: hostAgent, virtualBot: vbot };
        }
      }
      throw error;
    }
  }

  /**
   * Send a chat message to an OpenBot agent (or Virtual Bot) with cache, rate-budgeting,
   * auto-compaction, safe autonomous prompt/approval handling, and offline queuing.
   *
   * @param {string} agentRef
   * @param {string} text
   * @param {{
   *   conversationId?: string,
   *   sender?: string,
   *   wait?: boolean,
   *   timeoutMs?: number,
   *   pollMs?: number,
   *   useCache?: boolean,
   *   cacheTtlMs?: number,
   *   effort?: "low" | "medium" | "high",
   *   autoEffort?: boolean,
   *   studyMode?: boolean,
   *   isBackground?: boolean,
   *   queueIfOffline?: boolean,
   *   noBatch?: boolean,
   *   autonomyPolicy?: "autonomous-safe" | "conservative" | "manual",
   *   autoLaunchOpenBot?: boolean,
   * }} [options]
   */
  async chatWithBot(agentRef, text, options = {}) {
    const sender = options.sender || "antigravity";
    const studyMode = options.studyMode ?? true;
    const wait = options.wait ?? true;
    const queueIfOffline = options.queueIfOffline ?? true;
    const useCache = options.useCache ?? true;
    const autonomyPolicy = options.autonomyPolicy || "autonomous-safe";

    let conv = options.conversationId
      ? this.store.getConversation(options.conversationId)
      : null;
    if (!conv) {
      conv = this.store.createConversation({
        id: options.conversationId,
        title: String(text).slice(0, 72),
        participants: [sender, agentRef],
      });
    }

    // 1. Check response cache before hitting OpenBot
    if (useCache) {
      const cached = this.optimizer.lookupCache(agentRef, text);
      if (cached) {
        this.store.appendMessage({
          conversationId: conv.id,
          direction: "ag_to_openbot",
          sender,
          recipient: agentRef,
          content: text,
          status: "completed",
          metadata: { cached: true },
        });
        this.store.appendMessage({
          conversationId: conv.id,
          direction: "openbot_to_ag",
          sender: agentRef,
          recipient: sender,
          content: cached.answer,
          status: "completed",
          metadata: { cached: true, cacheKey: cached.cacheKey },
        });
        return {
          conversationId: conv.id,
          agent: { id: agentRef, name: agentRef },
          state: "completed",
          cached: true,
          answer: cached.answer,
        };
      }
    }

    // 2. Optionally ensure OpenBot is running (minimized, zero focus) if requested
    if (options.autoLaunchOpenBot) {
      await ensureOpenBotRunning({
        automationDir: this.client.automationDir,
        appDataDir: this.client.appDataDir,
        exePath: this.client.exePath,
      });
    }

    // 3. Resolve OpenBot host agent or Virtual Bot
    let resolved;
    try {
      resolved = await this.#resolveTarget(agentRef);
    } catch (error) {
      if (
        error instanceof OpenBotError &&
        (error.code === "UNREACHABLE" || error.code === "NOT_FOUND") &&
        queueIfOffline
      ) {
        const queuedTask = this.store.enqueueTask({
          kind: "chat",
          targetAgent: agentRef,
          status: error.code === "UNREACHABLE" ? "waiting_openbot" : "queued",
          payload: {
            text,
            sender,
            conversationId: conv.id,
            effort: options.effort,
            noBatch: Boolean(options.noBatch),
          },
        });
        return {
          conversationId: conv.id,
          state: "queued_offline",
          taskId: queuedTask.id,
          reason: error.message,
          answer: null,
        };
      }
      throw error;
    }

    const { agent, virtualBot } = resolved;
    const displayName = virtualBot ? virtualBot.name : agent.name;

    // 4. Check sliding-window rate budget
    const budget = this.optimizer.checkRateBudget(agent.id, {
      isBackground: Boolean(options.isBackground),
    });
    if (!budget.allowed) {
      const task = this.store.enqueueTask({
        kind: "chat",
        targetAgent: agentRef,
        status: "queued",
        nextRunAt: budget.nextAvailableAt,
        payload: {
          text,
          sender,
          conversationId: conv.id,
          effort: options.effort,
          noBatch: Boolean(options.noBatch),
        },
      });
      return {
        conversationId: conv.id,
        agent,
        virtualBot: virtualBot ? virtualBot.key : null,
        state: "rate_limited_queued",
        taskId: task.id,
        nextAvailableAt: budget.nextAvailableAt,
        answer: null,
      };
    }

    // 5. Compact conversation context automatically if over token budget
    const compaction = await this.optimizer.compactContextIfNeeded(
      conv.id,
      agent.id,
      this.client,
    );
    let outgoingText =
      compaction.compacted && compaction.summary
        ? `[Contexto Resumido]:\n${compaction.summary}\n\n[Nova Mensagem]:\n${text}`
        : text;

    if (virtualBot) {
      outgoingText = this.virtualBots.wrapPrompt(virtualBot, outgoingText);
    }

    // 6. Optional adaptive effort routing
    if (options.effort || options.autoEffort) {
      const targetEffort =
        options.effort || this.optimizer.classifyTaskEffort(text);
      try {
        await this.client.updateSettings(agent.id, {
          reasoningEffort: targetEffort,
        });
      } catch {
        // Non-fatal: some models/providers lock effort
      }
    }

    // 7. Send message & record turn
    this.store.appendMessage({
      conversationId: conv.id,
      direction: "ag_to_openbot",
      sender,
      recipient: displayName,
      content: text,
      status: "sent",
      metadata: virtualBot ? { virtualBot: virtualBot.key, hostAgentId: agent.id } : {},
    });

    this.optimizer.consumeRateSlot(agent.id);

    const onPending =
      autonomyPolicy === "manual"
        ? undefined
        : async (targetAgent, pending) =>
            await this.responder.handlePending(targetAgent, pending, {
              policy: autonomyPolicy,
            });

    const delivery = await this.client.sendMessage(agent.id, outgoingText, {
      wait,
      timeoutMs: options.timeoutMs ?? 300_000,
      pollMs: options.pollMs ?? 2000,
      studyMode,
      onPending,
    });

    if (delivery.state === "completed" && delivery.answer) {
      this.store.appendMessage({
        conversationId: conv.id,
        direction: "openbot_to_ag",
        sender: displayName,
        recipient: sender,
        content: delivery.answer,
        deliveryId: delivery.deliveryId,
        status: "completed",
      });
      if (useCache) {
        this.optimizer.storeCache(
          agentRef,
          text,
          delivery.answer,
          options.cacheTtlMs,
        );
        if (!virtualBot && agent.id !== agentRef) {
          this.optimizer.storeCache(
            agent.id,
            text,
            delivery.answer,
            options.cacheTtlMs,
          );
        }
      }
    } else if (delivery.state === "needs-person") {
      this.store.addInboxItem({
        sender: displayName,
        conversationId: conv.id,
        requiresUser: true,
        content: `O bot "${displayName}" aguarda uma resposta ou aprovacao no OpenBot (delivery ${delivery.deliveryId}).`,
        metadata: {
          deliveryId: delivery.deliveryId,
          pending: delivery.pending,
        },
      });
    }

    return {
      conversationId: conv.id,
      compacted: compaction.compacted,
      virtualBot: virtualBot ? virtualBot.key : null,
      ...delivery,
    };
  }

  /**
   * Orchestrate a multi-round collaborative dialogue between Antigravity and 1..N OpenBot agents
   * (or Virtual Bots), stopping early if `[CONCLUIDO]` / `[DONE]` is emitted or `needs-person` occurs.
   *
   * @param {{
   *   agents: string[],
   *   topic: string,
   *   rounds?: number,
   *   studyMode?: boolean,
   *   initiatorContext?: string,
   *   pollMs?: number,
   *   timeoutMs?: number,
   *   autonomyPolicy?: "autonomous-safe" | "conservative" | "manual",
   * }} options
   */
  async runBotDialogue(options) {
    const agents = (options.agents || []).filter(Boolean);
    if (agents.length === 0) {
      throw new Error("Informe ao menos 1 bot para iniciar o diálogo.");
    }
    const rounds = Math.max(1, Math.min(8, Number(options.rounds || 2)));
    const studyMode = options.studyMode ?? true;

    const conv = this.store.createConversation({
      title: `Dialogo: ${String(options.topic).slice(0, 60)}`,
      participants: ["antigravity", ...agents],
    });

    const transcript = [];
    let currentPrompt =
      `[Modo Colaborativo Silencioso - Antigravity ↔ OpenBot]\n` +
      `Objetivo: ${options.topic}\n` +
      (options.initiatorContext
        ? `Contexto inicial:\n${options.initiatorContext}\n`
        : "") +
      `Regras: seja direto, tecnico, nao interrompa o usuario durante o estudo. ` +
      `Se a solucao estiver fechada e pronta, termine com [CONCLUIDO].`;

    let stoppedReason = "completed_rounds";

    outer: for (let round = 1; round <= rounds; round++) {
      for (const target of agents) {
        const res = await this.chatWithBot(target, currentPrompt, {
          conversationId: conv.id,
          sender:
            transcript.length > 0
              ? transcript[transcript.length - 1].speaker
              : "antigravity",
          wait: true,
          useCache: false,
          studyMode,
          isBackground: true,
          queueIfOffline: false,
          noBatch: true,
          autonomyPolicy: options.autonomyPolicy || "autonomous-safe",
          pollMs: options.pollMs ?? 1000,
          timeoutMs: options.timeoutMs ?? 120_000,
        });

        const reply = res.answer || "";
        const speakerName = res.virtualBot ? target : (res.agent?.name || target);
        transcript.push({
          round,
          speaker: speakerName,
          state: res.state,
          content: reply,
        });

        if (res.state === "needs-person") {
          stoppedReason = "needs_person";
          break outer;
        }
        if (res.state !== "completed") {
          stoppedReason = res.state || "error";
          break outer;
        }

        const upper = reply.toUpperCase();
        if (CONSENSUS_MARKERS.some((marker) => upper.includes(marker))) {
          stoppedReason = "consensus";
          break outer;
        }

        currentPrompt =
          `[Rodada ${round} - Resposta de ${speakerName} sobre "${options.topic}"]\n` +
          `${reply}\n\n` +
          `Revise, complemente ou refine a proposta de forma concisa. ` +
          `Se concordar que esta pronto para implementacao, encerre com [CONCLUIDO].`;
      }
    }

    const summaryLines = transcript.map(
      (t) => `[R${t.round}] ${t.speaker}: ${t.content.slice(0, 220)}`,
    );
    const summary = summaryLines.join("\n");
    this.store.updateConversationSummary(conv.id, summary);
    this.store.setConversationStatus(conv.id, stoppedReason);

    this.store.addInboxItem({
      sender: agents.join(" + "),
      conversationId: conv.id,
      requiresUser: stoppedReason === "needs_person",
      content: `Diálogo "${options.topic}" finalizado (${stoppedReason}) em ${transcript.length} turno(s).`,
      metadata: { stoppedReason, turns: transcript.length },
    });

    return {
      conversationId: conv.id,
      topic: options.topic,
      stoppedReason,
      turns: transcript,
      summary,
    };
  }

  /**
   * Store an asynchronous message posted by an OpenBot agent into Antigravity's inbox.
   * @param {{ sender: string, content: string, conversationId?: string | null, requiresUser?: boolean, metadata?: Record<string, unknown> }} input
   */
  postToInbox(input) {
    return this.store.addInboxItem(input);
  }
}
