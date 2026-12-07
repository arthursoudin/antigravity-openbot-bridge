import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveBridgeConfig } from "../config.mjs";

const ENDED_DELIVERY_STATUSES = new Set([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
]);

export class OpenBotError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, status?: number, stale?: boolean }} [meta]
   */
  constructor(message, meta = {}) {
    super(message);
    this.name = "OpenBotError";
    this.code = meta.code || "OPENBOT_ERROR";
    this.status = meta.status;
    this.stale = Boolean(meta.stale);
  }
}

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * HTTP client for OpenBot's official local AutomationServer API.
 * Reads url + token from OPENBOT_AUTOMATION_DIR without mutating OpenBot's files.
 */
export class OpenBotClient {
  /**
   * @param {{
   *   automationDir?: string,
   *   appDataDir?: string,
   *   exePath?: string,
   *   requestTimeoutMs?: number,
   * }} [options]
   */
  constructor(options = {}) {
    const cfg = resolveBridgeConfig();
    this.automationDir = options.automationDir || cfg.openbotAutomationDir;
    this.appDataDir = options.appDataDir || cfg.openbotAppDataDir;
    this.exePath = options.exePath || cfg.openbotExePath;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
  }

  /** @returns {Promise<{ url: string, token: string }>} */
  async readConnection() {
    const urlPath = join(this.automationDir, "url");
    const tokenPath = join(this.automationDir, "token");
    try {
      const [rawUrl, rawToken] = await Promise.all([
        readFile(urlPath, "utf8"),
        readFile(tokenPath, "utf8"),
      ]);
      const url = rawUrl.trim().replace(/\/+$/, "");
      const token = rawToken.trim();
      if (!url || !token) {
        throw new Error("Empty automation url or token");
      }
      return { url, token };
    } catch {
      throw new OpenBotError(
        `OpenBot não está rodando ou nenhum bot tem 'Local scripts' ativado (pasta ${this.automationDir}).`,
        { code: "UNREACHABLE", stale: false },
      );
    }
  }

  /**
   * Perform an authenticated request, refreshing stale url/token once on 401 or connection drop.
   * Note: fetch never sends an Origin header, matching OpenBot's AutomationServer security check.
   * @param {"GET"|"POST"} method
   * @param {string} path
   * @param {unknown} [body]
   */
  async request(method, path, body) {
    let target = await this.readConnection();
    try {
      return await this.#requestOnce(target, method, path, body);
    } catch (error) {
      if (!(error instanceof OpenBotError) || !error.stale) throw error;
      const fresh = await this.readConnection().catch(() => null);
      if (!fresh || (fresh.url === target.url && fresh.token === target.token)) {
        throw error;
      }
      target = fresh;
      return await this.#requestOnce(target, method, path, body);
    }
  }

  /**
   * @param {{ url: string, token: string }} target
   * @param {"GET"|"POST"} method
   * @param {string} path
   * @param {unknown} [body]
   */
  async #requestOnce(target, method, path, body) {
    let response;
    try {
      response = await fetch(`${target.url}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${target.token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
    } catch (err) {
      throw new OpenBotError(
        `OpenBot não respondeu em ${target.url}: ${err instanceof Error ? err.message : String(err)}`,
        { code: "UNREACHABLE", stale: true },
      );
    }

    const rawText = await response.text();
    let payload = null;
    try {
      payload = rawText ? JSON.parse(rawText) : null;
    } catch {
      payload = null;
    }

    if (response.ok) return payload;

    const reason =
      payload && typeof payload.error === "string"
        ? payload.error
        : `HTTP ${response.status}`;

    if (response.status === 401) {
      throw new OpenBotError(reason, { code: "UNAUTHORIZED", status: 401, stale: true });
    }
    if (response.status === 403) {
      throw new OpenBotError(reason, { code: "FORBIDDEN", status: 403 });
    }
    if (response.status === 429) {
      throw new OpenBotError(reason, { code: "RATE_LIMITED", status: 429 });
    }
    if (response.status === 404) {
      throw new OpenBotError(reason, { code: "NOT_FOUND", status: 404 });
    }
    if (response.status === 409) {
      throw new OpenBotError(reason, { code: "CONFLICT", status: 409 });
    }
    throw new OpenBotError(reason, { code: "API_ERROR", status: response.status });
  }

  /** Read-only diagnostic of OpenBot installation, run state, and Local scripts readiness. */
  async diagnoseEnvironment() {
    const installed = Boolean(this.exePath && existsSync(this.exePath));
    let appRunning = false;
    try {
      const markerRaw = await readFile(
        join(this.appDataDir, "openbot-run-marker-v1.json"),
        "utf8",
      );
      const marker = JSON.parse(markerRaw);
      appRunning = marker?.state === "running";
    } catch {
      appRunning = false;
    }

    let automationReady = false;
    let agents = [];
    let url = null;
    let hint = "";

    try {
      const conn = await this.readConnection();
      url = conn.url;
      agents = await this.listAgents();
      automationReady = true;
      appRunning = true;
      hint =
        agents.length > 0
          ? `${agents.length} agente(s) conectado(s) com Local scripts ativo.`
          : "OpenBot conectado, mas nenhum agente tem Local scripts ativado.";
    } catch (err) {
      hint = err instanceof Error ? err.message : String(err);
    }

    return {
      installed,
      exePath: this.exePath || null,
      appRunning,
      automationReady,
      automationDir: this.automationDir,
      url,
      agentsCount: agents.length,
      agents,
      hint,
    };
  }

  /** @returns {Promise<Array<{ id: string, name: string, routines?: Array<{ id: string, name: string, active: boolean }> }>>} */
  async listAgents() {
    return await this.request("GET", "/v1/agents");
  }

  /** @param {string} reference */
  async findAgent(reference) {
    const agents = await this.listAgents();
    const byId = agents.find((agent) => agent.id === reference);
    if (byId) return byId;

    const wanted = String(reference).trim().toLocaleLowerCase();
    const named = agents.filter(
      (agent) => agent.name.trim().toLocaleLowerCase() === wanted,
    );
    if (named.length === 1 && named[0]) return named[0];
    if (named.length > 1) {
      throw new OpenBotError(
        `Existem ${named.length} agentes chamados "${reference}". Use o ID do agente.`,
        { code: "AMBIGUOUS_AGENT" },
      );
    }
    throw new OpenBotError(
      `Agente "${reference}" não encontrado com 'Local scripts' ativado.`,
      { code: "NOT_FOUND", status: 404 },
    );
  }

  /**
   * Send a message to an OpenBot agent, optionally polling until completion.
   * @param {string} agentRef
   * @param {string} text
   * @param {{
   *   clientMessageId?: string,
   *   wait?: boolean,
   *   timeoutMs?: number,
   *   pollMs?: number,
   *   studyMode?: boolean,
   *   onPending?: (agent: { id: string, name: string }, pending: any) => Promise<{ handled: boolean }>,
   * }} [options]
   */
  async sendMessage(agentRef, text, options = {}) {
    const agent = await this.findAgent(agentRef);
    const clientMessageId = options.clientMessageId || `ag-${randomUUID()}`;
    const receipt = await this.request(
      "POST",
      `/v1/agents/${encodeURIComponent(agent.id)}/messages`,
      { text, clientMessageId },
    );

    const delivery = receipt?.deliveries?.find(
      (item) => item.recipientAgentId === agent.id,
    );
    if (!delivery) {
      throw new OpenBotError("OpenBot não enfileirou a mensagem.", {
        code: "QUEUE_FAILED",
      });
    }

    if (!options.wait) {
      return {
        agent,
        messageId: receipt.messageId,
        deliveryId: delivery.id,
        status: delivery.status,
        state: delivery.status,
        answer: null,
      };
    }

    return await this.waitForDelivery(agent, delivery.id, {
      timeoutMs: options.timeoutMs ?? 300_000,
      pollMs: options.pollMs ?? 2000,
      studyMode: options.studyMode ?? true,
      messageId: receipt.messageId,
      onPending: options.onPending,
    });
  }

  /**
   * Poll delivery status until completion, needs-person, or timeout.
   * @param {{ id: string, name: string }} agent
   * @param {string} deliveryId
   * @param {{ timeoutMs?: number, pollMs?: number, studyMode?: boolean, messageId?: string, onPending?: (agent: { id: string, name: string }, pending: any) => Promise<{ handled: boolean }> }} [options]
   */
  async waitForDelivery(agent, deliveryId, options = {}) {
    const timeoutMs = options.timeoutMs ?? 300_000;
    const pollMs = options.pollMs ?? 2000;
    const studyMode = options.studyMode ?? true;
    const deadline = Date.now() + timeoutMs;

    let lastDelivery = null;
    for (;;) {
      try {
        lastDelivery = await this.getDelivery(agent.id, deliveryId);
        if (ENDED_DELIVERY_STATUSES.has(lastDelivery.status)) {
          return {
            agent,
            messageId: options.messageId ?? null,
            deliveryId,
            ...lastDelivery,
            state: lastDelivery.status,
          };
        }
        if (lastDelivery.status === "running" || lastDelivery.status === "queued") {
          const pending = await this.getPending(agent.id);
          const waiting =
            (pending.prompts?.length || 0) +
            (pending.approvals?.length || 0) +
            (pending.browserTakeovers?.length || 0);
          if (waiting > 0) {
            if (options.onPending) {
              const outcome = await options.onPending(agent, pending);
              if (outcome?.handled) {
                await sleep(Math.min(200, Math.max(10, deadline - Date.now())));
                continue;
              }
            }
            if (studyMode) {
              return {
                agent,
                messageId: options.messageId ?? null,
                deliveryId,
                ...lastDelivery,
                state: "needs-person",
                pending,
              };
            }
          }
        }
      } catch (error) {
        if (
          !(error instanceof OpenBotError) ||
          !error.stale ||
          Date.now() >= deadline
        ) {
          throw error;
        }
      }

      if (Date.now() >= deadline) {
        return {
          agent,
          messageId: options.messageId ?? null,
          deliveryId,
          ...(lastDelivery || { id: deliveryId, status: "running" }),
          state: "timed-out",
        };
      }
      await sleep(Math.min(pollMs, Math.max(10, deadline - Date.now())));
    }
  }

  /** @param {string} agentId @param {string} deliveryId */
  async getDelivery(agentId, deliveryId) {
    return await this.request(
      "GET",
      `/v1/agents/${encodeURIComponent(agentId)}/deliveries/${encodeURIComponent(deliveryId)}`,
    );
  }

  /** @param {string} agentId */
  async getPending(agentId) {
    return await this.request(
      "GET",
      `/v1/agents/${encodeURIComponent(agentId)}/pending`,
    );
  }

  /** @param {string} agentRef @param {string} requestId @param {unknown} answers */
  async answerPrompt(agentRef, requestId, answers) {
    const agent = await this.findAgent(agentRef);
    return await this.request(
      "POST",
      `/v1/agents/${encodeURIComponent(agent.id)}/prompts/${encodeURIComponent(requestId)}/answer`,
      { answers },
    );
  }

  /** @param {string} agentRef @param {string} requestId @param {"accept"|"decline"} decision */
  async respondApproval(agentRef, requestId, decision) {
    const agent = await this.findAgent(agentRef);
    return await this.request(
      "POST",
      `/v1/agents/${encodeURIComponent(agent.id)}/approvals/${encodeURIComponent(requestId)}/respond`,
      { decision },
    );
  }

  /**
   * Run a routine on an OpenBot agent by ID or case-insensitive name.
   * @param {string} agentRef
   * @param {string} routineRef
   * @param {{ payload?: string, waitId?: string, wait?: boolean, timeoutMs?: number, pollMs?: number }} [options]
   */
  async runRoutine(agentRef, routineRef, options = {}) {
    const agent = await this.findAgent(agentRef);
    const routines = agent.routines || [];
    const wanted = String(routineRef).trim().toLocaleLowerCase();
    const routine =
      routines.find((r) => r.id === routineRef) ||
      routines.find((r) => r.name.trim().toLocaleLowerCase() === wanted);
    if (!routine) {
      throw new OpenBotError(
        `Rotina "${routineRef}" não encontrada no agente "${agent.name}".`,
        { code: "NOT_FOUND", status: 404 },
      );
    }

    const body = {
      payload: options.payload ?? "",
      ...(options.waitId !== undefined ? { waitId: options.waitId } : {}),
    };
    const res = await this.request(
      "POST",
      `/v1/agents/${encodeURIComponent(agent.id)}/routines/${encodeURIComponent(routine.id)}/run`,
      body,
    );

    if (!options.wait) {
      return { agent, routine, ...res, state: "queued" };
    }

    const waited = await this.waitForDelivery(agent, res.deliveryId, {
      timeoutMs: options.timeoutMs ?? 300_000,
      pollMs: options.pollMs ?? 2000,
      studyMode: options.studyMode ?? true,
    });
    return { routine, ...waited };
  }

  /**
   * Update model, reasoningEffort, provider, or providerAccountId for an OpenBot agent.
   * @param {string} agentRef
   * @param {{ model?: string, reasoningEffort?: string, provider?: string, providerAccountId?: string }} settings
   */
  async updateSettings(agentRef, settings) {
    const agent = await this.findAgent(agentRef);
    return await this.request(
      "POST",
      `/v1/agents/${encodeURIComponent(agent.id)}/settings`,
      settings,
    );
  }

  /** @param {string} agentRef */
  async clearContext(agentRef) {
    const agent = await this.findAgent(agentRef);
    return await this.request(
      "POST",
      `/v1/agents/${encodeURIComponent(agent.id)}/context/clear`,
    );
  }
}
