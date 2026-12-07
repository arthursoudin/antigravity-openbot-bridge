import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";

/**
 * Full mock of OpenBot's AutomationServer (`/v1/agents`, `/messages`, `/deliveries`,
 * `/pending`, `/prompts`, `/approvals`, `/settings`, `/context/clear`, `/routines/run`),
 * enforcing Host + Bearer token + no-Origin header checks exactly like OpenBot v0.85.
 */
export class MockOpenBotServer {
  /**
   * @param {{
   *   automationDir: string,
   *   agents?: Array<any>,
   *   rateLimitPerHour?: number,
   *   onMessage?: (agent: any, text: string, count: number) => any,
   * }} options
   */
  constructor(options) {
    this.automationDir = options.automationDir;
    this.token = randomBytes(16).toString("base64url");
    this.rateLimitPerHour = options.rateLimitPerHour ?? 30;
    this.onMessage = options.onMessage;
    this.agents = options.agents || [
      {
        id: "agent-arch",
        name: "Arquiteto Co-Dev",
        provider: "opencode",
        model: "gpt-4.1",
        reasoningEffort: "medium",
        providerAccountId: null,
        localScripts: true,
        routines: [
          { id: "routine-sync", name: "Sincronizacao silenciosa", active: true },
        ],
      },
      {
        id: "agent-qa",
        name: "Revisor e Otimizador",
        provider: "opencode",
        model: "gpt-4.1",
        reasoningEffort: "medium",
        providerAccountId: null,
        localScripts: true,
        routines: [],
      },
    ];

    this.deliveries = new Map();
    this.pendingByAgent = new Map();
    this.clearedContexts = [];
    this.settingsUpdates = [];
    this.messageCountByAgent = new Map();
    this.server = null;
    this.port = 0;
  }

  async start() {
    mkdirSync(this.automationDir, { recursive: true });
    this.server = http.createServer((req, res) => void this.#handle(req, res));
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.removeListener("error", reject);
        const addr = this.server.address();
        this.port = typeof addr === "object" && addr ? addr.port : 0;
        resolve();
      });
    });
    this.#writeAutomationFiles();
    return { url: `http://127.0.0.1:${this.port}`, token: this.token };
  }

  #writeAutomationFiles() {
    writeFileSync(join(this.automationDir, "url"), `http://127.0.0.1:${this.port}`, "utf8");
    writeFileSync(join(this.automationDir, "token"), this.token, "utf8");
  }

  /** Simulate OpenBot restarting on a new port with a rotated token. */
  async simulateRestart() {
    this.server.closeAllConnections?.();
    await new Promise((resolve) => this.server.close(() => resolve()));
    this.token = randomBytes(16).toString("base64url");
    this.server = http.createServer((req, res) => void this.#handle(req, res));
    await new Promise((resolve) => {
      this.server.listen(0, "127.0.0.1", () => {
        const addr = this.server.address();
        this.port = typeof addr === "object" && addr ? addr.port : 0;
        resolve();
      });
    });
    this.#writeAutomationFiles();
    return { url: `http://127.0.0.1:${this.port}`, token: this.token };
  }

  /** Hide url/token files as if OpenBot is closed. */
  goOffline() {
    rmSync(join(this.automationDir, "url"), { force: true });
    rmSync(join(this.automationDir, "token"), { force: true });
  }

  /** Restore url/token files as if OpenBot came back online. */
  goOnline() {
    this.#writeAutomationFiles();
  }

  async stop() {
    this.goOffline();
    if (this.server) {
      this.server.closeAllConnections?.();
      await new Promise((resolve) => this.server.close(() => resolve()));
      this.server = null;
    }
  }

  async #readJson(req) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    return raw ? JSON.parse(raw) : {};
  }

  async #handle(req, res) {
    const send = (status, data) => {
      const json = JSON.stringify(data);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(json);
    };

    if (
      req.headers.host !== `127.0.0.1:${this.port}` ||
      req.headers.origin !== undefined
    ) {
      return send(403, { error: "forbidden" });
    }
    if (req.headers.authorization !== `Bearer ${this.token}`) {
      return send(401, { error: "unauthorized" });
    }

    const path = new URL(req.url || "/", "http://127.0.0.1").pathname;

    if (path === "/v1/agents" && req.method === "GET") {
      return send(
        200,
        this.agents
          .filter((a) => a.localScripts !== false)
          .map((a) => ({ id: a.id, name: a.name, routines: a.routines || [] })),
      );
    }

    const routineMatch = /^\/v1\/agents\/([^/]+)\/routines\/([^/]+)\/run$/.exec(path);
    if (routineMatch && req.method === "POST") {
      const agentId = decodeURIComponent(routineMatch[1]);
      const routineId = decodeURIComponent(routineMatch[2]);
      const agent = this.agents.find((a) => a.id === agentId);
      if (!agent) return send(404, { error: "not found" });
      if (agent.localScripts === false) return send(403, { error: "automation off" });
      const routine = (agent.routines || []).find((r) => r.id === routineId);
      if (!routine) return send(404, { error: "routine gone" });

      const body = await this.#readJson(req);
      const deliveryId = `deliv-${randomUUID()}`;
      const runId = `run-${randomUUID()}`;
      this.deliveries.set(deliveryId, {
        id: deliveryId,
        recipientAgentId: agent.id,
        status: "completed",
        turnId: `turn-${randomUUID()}`,
        error: null,
        answer: `Rotina "${routine.name}" executada com payload: ${body.payload || ""}`,
      });
      return send(202, { runId, deliveryId });
    }

    const agentMatch =
      /^\/v1\/agents\/([^/]+)\/(messages|pending|settings|context\/clear|deliveries\/([^/]+)|prompts\/([^/]+)\/answer|approvals\/([^/]+)\/respond)$/.exec(
        path,
      );
    if (!agentMatch) return send(404, { error: "not found" });

    const agentId = decodeURIComponent(agentMatch[1]);
    const route = agentMatch[2];
    const reqId = decodeURIComponent(agentMatch[3] || agentMatch[4] || agentMatch[5] || "");
    const agent = this.agents.find((a) => a.id === agentId);
    if (!agent) return send(404, { error: "not found" });
    if (agent.localScripts === false) return send(403, { error: "local scripts off" });

    if (route.startsWith("deliveries/") && req.method === "GET") {
      const d = this.deliveries.get(reqId);
      if (!d || d.recipientAgentId !== agentId) return send(404, { error: "not found" });
      return send(200, d);
    }

    if (route === "pending" && req.method === "GET") {
      return send(
        200,
        this.pendingByAgent.get(agentId) || {
          prompts: [],
          approvals: [],
          browserTakeovers: [],
        },
      );
    }

    if (req.method !== "POST") return send(405, { error: "method not allowed" });

    if (route === "context/clear") {
      this.clearedContexts.push(agentId);
      return send(200, { ok: true });
    }

    const body = await this.#readJson(req);

    if (route === "settings") {
      if (body.model) agent.model = body.model;
      if (body.reasoningEffort) agent.reasoningEffort = body.reasoningEffort;
      if (body.provider) agent.provider = body.provider;
      if (body.providerAccountId !== undefined) agent.providerAccountId = body.providerAccountId;
      this.settingsUpdates.push({ agentId, body });
      return send(200, {
        id: agent.id,
        name: agent.name,
        provider: agent.provider,
        model: agent.model,
        reasoningEffort: agent.reasoningEffort,
        providerAccountId: agent.providerAccountId,
      });
    }

    if (route === "messages") {
      const count = (this.messageCountByAgent.get(agentId) || 0) + 1;
      this.messageCountByAgent.set(agentId, count);
      if (count > this.rateLimitPerHour) {
        return send(429, { error: "rate limited" });
      }

      const deliveryId = `deliv-${randomUUID()}`;
      const messageId = `msg-${randomUUID()}`;
      const custom = this.onMessage ? this.onMessage(agent, body.text, count) : null;

      if (custom && (custom.needsPerson || custom.pending)) {
        const pendingObj = custom.pending || {
          prompts: [
            {
              requestId: "prompt-1",
              requiresOpenBot: Boolean(custom.requiresOpenBot),
              questions: [
                { id: "q1", header: "Confirmar", question: "Aprovar?", options: [] },
              ],
            },
          ],
          approvals: [],
          browserTakeovers: [],
        };
        this.pendingByAgent.set(agentId, pendingObj);
        this.deliveries.set(deliveryId, {
          id: deliveryId,
          recipientAgentId: agentId,
          status: "running",
          turnId: `turn-${randomUUID()}`,
          error: null,
          answer: custom.finalAnswer || `[${agent.name}] Resolvido apos atencao`,
          _pendingCompletion: true,
        });
      } else {
        this.deliveries.set(deliveryId, {
          id: deliveryId,
          recipientAgentId: agentId,
          status: custom?.status || "completed",
          turnId: `turn-${randomUUID()}`,
          error: custom?.error || null,
          answer:
            custom?.answer ??
            `[${agent.name} #${count}] Recebido: ${String(body.text).slice(0, 80)}`,
        });
      }

      return send(202, {
        messageId,
        deliveries: [{ id: deliveryId, recipientAgentId: agentId, status: "queued" }],
      });
    }

    if (route.startsWith("prompts/")) {
      if (!body || typeof body.answers !== "object" || Array.isArray(body.answers)) {
        return send(400, { error: "answers is required." });
      }
      for (const val of Object.values(body.answers)) {
        if (!Array.isArray(val) || !val.every((x) => typeof x === "string")) {
          return send(400, { error: "A prompt answer is invalid." });
        }
      }
      this.pendingByAgent.set(agentId, {
        prompts: [],
        approvals: [],
        browserTakeovers: [],
      });
      for (const d of this.deliveries.values()) {
        if (d.recipientAgentId === agentId && d._pendingCompletion) {
          d.status = "completed";
          d._pendingCompletion = false;
        }
      }
      this.lastPromptAnswer = { agentId, requestId: reqId, answers: body.answers };
      return send(200, { ok: true });
    }

    if (route.startsWith("approvals/")) {
      if (body.decision !== "accept" && body.decision !== "decline") {
        return send(400, { error: "approval decision is invalid." });
      }
      this.pendingByAgent.set(agentId, {
        prompts: [],
        approvals: [],
        browserTakeovers: [],
      });
      for (const d of this.deliveries.values()) {
        if (d.recipientAgentId === agentId && d._pendingCompletion) {
          d.status = body.decision === "accept" ? "completed" : "cancelled";
          d._pendingCompletion = false;
        }
      }
      this.lastApprovalDecision = { agentId, requestId: reqId, decision: body.decision };
      return send(200, { ok: true });
    }

    return send(404, { error: "not found" });
  }
}
