import { ensureOpenBotRunning } from "../openbot/lifecycle.mjs";

/**
 * End-to-end autonomous pipeline:
 * Plan -> Implement -> QA & Optimization Review (+ optional refinement) -> Silent Study Digest.
 * Queues automatically if OpenBot is offline so the background daemon executes it later.
 */
export class AutopilotEngine {
  /**
   * @param {{
   *   orchestrator: import("../conversation/orchestrator.mjs").ConversationOrchestrator,
   *   client: import("../openbot/client.mjs").OpenBotClient,
   *   store: import("../bus/store.mjs").BridgeStore,
   * }} deps
   */
  constructor({ orchestrator, client, store }) {
    this.orchestrator = orchestrator;
    this.client = client;
    this.store = store;
  }

  /**
   * Run a full multi-stage goal autonomously across OpenBot agents (or virtual bots).
   * @param {{
   *   goal: string,
   *   context?: string,
   *   maxRevisions?: number,
   *   autoLaunchOpenBot?: boolean,
   *   studyMode?: boolean,
   *   pollMs?: number,
   *   queueIfOffline?: boolean,
   * }} options
   */
  async runGoal(options) {
    const goal = String(options?.goal || "").trim();
    if (!goal) {
      throw new Error("O parametro goal e obrigatorio para o Autopilot.");
    }
    const context = options.context ? String(options.context) : "";
    const maxRevisions = Math.max(0, Math.min(3, Number(options.maxRevisions ?? 1)));
    const studyMode = options.studyMode ?? true;
    const queueIfOffline = options.queueIfOffline ?? true;
    const pollMs = options.pollMs ?? 1500;

    if (options.autoLaunchOpenBot) {
      const life = await ensureOpenBotRunning({
        automationDir: this.client.automationDir,
        appDataDir: this.client.appDataDir,
        exePath: this.client.exePath,
      });
      this.store.recordAutonomyAudit({
        agentId: "system",
        actionKind: "auto_launch",
        decision: life,
      });
    }

    // Check if OpenBot has at least 1 reachable agent
    let online = false;
    try {
      const agents = await this.client.listAgents();
      online = Array.isArray(agents) && agents.length > 0;
    } catch {
      online = false;
    }

    if (!online) {
      if (!queueIfOffline) {
        throw new Error(
          "OpenBot esta offline ou sem agentes com Local scripts ativado.",
        );
      }
      const task = this.store.enqueueTask({
        kind: "autopilot",
        targetAgent: "Arquiteto Co-Dev",
        status: "waiting_openbot",
        payload: { goal, context, maxRevisions },
      });
      return {
        state: "queued_offline",
        taskId: task.id,
        goal,
        stages: [],
        digest: null,
      };
    }

    const conv = this.store.createConversation({
      title: `Autopilot: ${goal.slice(0, 60)}`,
      participants: [
        "antigravity",
        "Arquiteto Co-Dev",
        "Revisor e Otimizador",
        "Resumo Silencioso",
      ],
    });

    const stages = [];
    const runStage = async (stageName, agentRef, prompt, effort = "medium") => {
      const res = await this.orchestrator.chatWithBot(agentRef, prompt, {
        conversationId: conv.id,
        sender: "antigravity-autopilot",
        wait: true,
        useCache: false,
        effort,
        studyMode,
        isBackground: true,
        queueIfOffline: false,
        noBatch: true,
        pollMs,
      });
      stages.push({
        stage: stageName,
        agent: agentRef,
        state: res.state,
        answer: res.answer || "",
      });
      return res;
    };

    // Stage 1: Architecture & Plan
    const planRes = await runStage(
      "plan",
      "Arquiteto Co-Dev",
      `[AUTOPILOT - ETAPA 1: ARQUITETURA E PLANO]\nObjetivo: ${goal}\n${context ? `Contexto:\n${context}\n` : ""}Defina um plano objetivo, modular e economico para execucao autonoma.`,
      "high",
    );
    if (planRes.state !== "completed") {
      return { state: planRes.state, conversationId: conv.id, goal, stages, digest: null };
    }

    // Stage 2: Implementation
    let implRes = await runStage(
      "implement",
      "Arquiteto Co-Dev",
      `[AUTOPILOT - ETAPA 2: IMPLEMENTACAO]\nCom base no plano aprovado:\n${planRes.answer}\n\nEntregue o codigo/passos completos e prontos para teste.`,
      "high",
    );
    if (implRes.state !== "completed") {
      return { state: implRes.state, conversationId: conv.id, goal, stages, digest: null };
    }

    // Stage 3: QA & Optimization Review (+ automatic revision if needed)
    let qaRes = await runStage(
      "qa_review",
      "Revisor e Otimizador",
      `[AUTOPILOT - ETAPA 3: REVISAO E OTIMIZACAO]\nObjetivo: ${goal}\nEntrega atual:\n${implRes.answer}\n\nRevise bugs, seguranca e consumo de RAM/CPU. Se estiver aprovado, finalize com [APROVADO] ou [CONCLUIDO].`,
      "high",
    );

    let revisions = 0;
    while (
      qaRes.state === "completed" &&
      revisions < maxRevisions &&
      !/\[(APROVADO|CONCLUIDO)\]/i.test(qaRes.answer || "")
    ) {
      revisions++;
      implRes = await runStage(
        `refine_${revisions}`,
        "Arquiteto Co-Dev",
        `[AUTOPILOT - REFINAMENTO ${revisions}]\nAplique estas correcoes apontadas pelo Revisor:\n${qaRes.answer}`,
        "high",
      );
      if (implRes.state !== "completed") break;

      qaRes = await runStage(
        `qa_recheck_${revisions}`,
        "Revisor e Otimizador",
        `[AUTOPILOT - REVALIDACAO ${revisions}]\nVerifique a versao refinada:\n${implRes.answer}\nSe estiver tudo certo, encerre com [APROVADO].`,
        "medium",
      );
    }

    // Stage 4: Silent Study Digest
    const digestRes = await runStage(
      "digest",
      "Resumo Silencioso",
      `[AUTOPILOT - ETAPA 4: RESUMO SILENCIOSO]\nObjetivo concluido: ${goal}\nResumo tecnico:\n${implRes.answer || ""}\nRevisao:\n${qaRes.answer || ""}\n\nEscreva um resumo curto em portugues (3 a 5 bullets) para o usuario ler na pausa dos estudos.`,
      "low",
    );

    const digest = digestRes.answer || `Autopilot concluido para: ${goal}`;
    this.store.updateConversationSummary(conv.id, digest);
    this.store.setConversationStatus(conv.id, "completed");
    this.store.addInboxItem({
      sender: "Autopilot (Antigravity + OpenBot)",
      conversationId: conv.id,
      requiresUser: false,
      content: digest,
      metadata: { goal, stages: stages.length, revisions },
    });

    return {
      state: "completed",
      conversationId: conv.id,
      goal,
      revisions,
      stages,
      digest,
      auditCount: this.store.listAutonomyAudit(100).length,
    };
  }
}
