import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { dirname, join } from "node:path";
import { AntigravityClient } from "../antigravity/client.mjs";
import { QuestionRouter } from "../antigravity/question-router.mjs";
import { AutopilotEngine } from "../autonomous/autopilot.mjs";
import { BridgeStore } from "../bus/store.mjs";
import { resolveBridgeConfig } from "../config.mjs";
import { ConversationOrchestrator } from "../conversation/orchestrator.mjs";
import { OpenBotClient, OpenBotError } from "../openbot/client.mjs";
import {
  applyEcoProcessPriority,
  BridgeOptimizer,
  getResourceTelemetry,
} from "../optimization/optimizer.mjs";

const MAX_LOG_BYTES = 2 * 1024 * 1024;
const MAX_BODY_BYTES = 32 * 1024;
const ACTIVE_POLL_MS = 2000;
const IDLE_POLL_MS = 15000;
const POLL_GRACE_RECHECK_MS = 16000;

/** Strip internal fields before returning a question to OpenBot scripts. @param {any} q */
function publicQuestion(q) {
  if (!q) return null;
  return {
    id: q.id,
    from: q.from_agent,
    targetChat: q.target_chat || "new",
    status: q.status,
    answer: q.answer || null,
    antigravityConversationId: q.antigravity_conversation_id || null,
    error: q.error || null,
    deduplicated: Boolean(q.deduplicated),
  };
}

function appendLog(logPath, line) {
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    if (existsSync(logPath) && statSync(logPath).size > MAX_LOG_BYTES) {
      renameSync(logPath, `${logPath}.old`);
    }
    appendFileSync(logPath, `[${new Date().toISOString()}] ${line}\n`, "utf8");
  } catch {}
}

/** @param {http.IncomingMessage} req */
async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error("Payload excede 32KB.");
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

/** @param {http.ServerResponse} res @param {number} status @param {unknown} data */
function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * Start the background daemon server & adaptive queue loop in-process.
 * @param {{
 *   port?: number,
 *   runtimeDir?: string,
 *   automationDir?: string,
 *   appDataDir?: string,
 *   studyMode?: boolean,
 *   activePollMs?: number,
 *   idlePollMs?: number,
 * }} [options]
 */
export async function startBridgeWorker(options = {}) {
  const eco = applyEcoProcessPriority(process.pid);
  const cfg = resolveBridgeConfig();
  const runtimeDir = options.runtimeDir || cfg.runtimeDir;
  mkdirSync(runtimeDir, { recursive: true });

  const dbPath = join(runtimeDir, "bridge.db");
  const daemonStatePath = join(runtimeDir, "daemon.json");
  const logPath = join(runtimeDir, "daemon.log");

  const store = new BridgeStore(dbPath);
  const client = new OpenBotClient({
    automationDir: options.automationDir || cfg.openbotAutomationDir,
    appDataDir: options.appDataDir || cfg.openbotAppDataDir,
    exePath: cfg.openbotExePath,
  });
  const optimizer = new BridgeOptimizer(store);
  const orchestrator = new ConversationOrchestrator({ client, store, optimizer });
  const autopilot = new AutopilotEngine({ orchestrator, client, store });
  const antigravity = new AntigravityClient({ runtimeDir });
  const questions = new QuestionRouter({ store, antigravity, openbot: client });

  const token = randomBytes(24).toString("base64url");
  const studyMode = options.studyMode ?? true;
  const activePollMs = options.activePollMs ?? ACTIVE_POLL_MS;
  const idlePollMs = options.idlePollMs ?? IDLE_POLL_MS;
  const desiredPort =
    options.port !== undefined ? options.port : cfg.defaultDaemonPort;

  let shuttingDown = false;
  let loopTimer = null;
  let processingTick = false;

  const isAuthorized = (req) => {
    const auth = req.headers.authorization || "";
    return auth === `Bearer ${token}`;
  };

  async function processQueueTick() {
    if (shuttingDown || processingTick) return false;
    processingTick = true;
    let didWork = false;

    try {
      try {
        if ((await questions.tick()) > 0) didWork = true;
      } catch (err) {
        appendLog(logPath, `Erro nas perguntas: ${err?.message || err}`);
      }
      const due = store.listDueTasks(Date.now(), 20);
      if (due.length === 0) return didWork;

      // Check OpenBot availability quietly before draining
      try {
        await client.readConnection();
      } catch {
        for (const task of due) {
          if (task.status !== "waiting_openbot") {
            store.updateTask(task.id, "waiting_openbot", {
              nextRunAt: Date.now() + idlePollMs,
            });
          }
        }
        return false;
      }

      const batches = optimizer.coalesceQueuedTasks(due);
      for (const item of batches) {
        if (shuttingDown) break;
        if (item.type === "batch") {
          didWork = true;
          const tasks = item.tasks;
          for (const t of tasks) store.updateTask(t.id, "running", { incrementAttempts: true });
          try {
            const res = await orchestrator.chatWithBot(
              item.targetAgent,
              item.combinedText,
              {
                conversationId: tasks[0].payload.conversationId,
                wait: true,
                useCache: false,
                studyMode,
                isBackground: true,
                queueIfOffline: false,
                noBatch: true,
              },
            );
            if (res.state === "completed") {
              for (const t of tasks) {
                store.updateTask(t.id, "completed", {
                  result: { batched: true, count: tasks.length, answer: res.answer },
                });
              }
              appendLog(logPath, `Lote (${tasks.length} tarefas) entregue para ${item.targetAgent}.`);
            } else {
              for (const t of tasks) {
                store.updateTask(t.id, res.state === "needs-person" ? "needs_person" : "queued", {
                  nextRunAt: Date.now() + 10_000,
                  error: `Estado: ${res.state}`,
                });
              }
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            for (const t of tasks) {
              const nextStatus =
                err instanceof OpenBotError && err.code === "UNREACHABLE"
                  ? "waiting_openbot"
                  : t.attempts + 1 >= t.max_attempts
                    ? "failed"
                    : "queued";
              store.updateTask(t.id, nextStatus, {
                error: msg,
                nextRunAt: Date.now() + 15_000,
              });
            }
          }
        } else {
          const task = item.task;
          didWork = true;
          store.updateTask(task.id, "running", { incrementAttempts: true });
          try {
            if (task.kind === "chat") {
              const res = await orchestrator.chatWithBot(
                task.target_agent,
                task.payload.text,
                {
                  conversationId: task.payload.conversationId,
                  sender: task.payload.sender || "antigravity",
                  effort: task.payload.effort,
                  wait: true,
                  studyMode,
                  isBackground: true,
                  queueIfOffline: false,
                  noBatch: true,
                },
              );
              if (res.state === "completed") {
                store.updateTask(task.id, "completed", { result: res });
                appendLog(logPath, `Tarefa ${task.id} concluida com ${task.target_agent}.`);
              } else if (res.state === "needs-person") {
                store.updateTask(task.id, "needs_person", { result: res });
              } else {
                store.updateTask(task.id, "queued", {
                  nextRunAt: Date.now() + 10_000,
                  error: `Estado: ${res.state}`,
                });
              }
            } else if (task.kind === "routine") {
              const res = await client.runRoutine(
                task.target_agent,
                task.payload.routineRef,
                { payload: task.payload.payload || "", wait: true, studyMode },
              );
              store.updateTask(task.id, "completed", { result: res });
            } else if (task.kind === "dialogue") {
              const res = await orchestrator.runBotDialogue({
                agents: task.payload.agents,
                topic: task.payload.topic,
                rounds: task.payload.rounds,
                studyMode,
              });
              store.updateTask(task.id, "completed", { result: res });
            } else if (task.kind === "autopilot") {
              const res = await autopilot.runGoal({
                goal: task.payload.goal,
                context: task.payload.context || "",
                maxRevisions: task.payload.maxRevisions ?? 1,
                studyMode,
                queueIfOffline: false,
              });
              store.updateTask(task.id, res.state === "completed" ? "completed" : "queued", {
                result: res,
              });
              appendLog(logPath, `Autopilot ${task.id} finalizado (${res.state}).`);
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const nextStatus =
              err instanceof OpenBotError && err.code === "UNREACHABLE"
                ? "waiting_openbot"
                : task.attempts + 1 >= task.max_attempts
                  ? "failed"
                  : "queued";
            store.updateTask(task.id, nextStatus, {
              error: msg,
              nextRunAt: Date.now() + 15_000,
            });
          }
        }
      }
    } finally {
      processingTick = false;
    }

    return didWork;
  }

  function scheduleNextTick(delayMs) {
    if (shuttingDown) return;
    if (loopTimer) clearTimeout(loopTimer);
    loopTimer = setTimeout(async () => {
      const didWork = await processQueueTick().catch((err) => {
        appendLog(logPath, `Erro no loop: ${err?.message || err}`);
        return false;
      });
      const pending =
        store.countActiveTasks() +
        store.listQuestions({ statuses: ["pending", "waiting_antigravity", "answered"], limit: 1 }).length;
      scheduleNextTick(didWork || pending > 0 ? activePollMs : idlePollMs);
    }, delayMs);
    loopTimer.unref?.();
  }

  const server = http.createServer(async (req, res) => {
    try {
      const parsed = new URL(req.url || "/", "http://127.0.0.1");
      const path = parsed.pathname;

      if (req.method === "GET" && path === "/health") {
        const openbot = await client.diagnoseEnvironment();
        return sendJson(res, 200, {
          ok: true,
          studyMode,
          eco,
          telemetry: getResourceTelemetry(),
          queuedTasks: store.countActiveTasks(),
          unreadInbox: store.countUnreadInbox(),
          openbot,
        });
      }

      // Open loopback inbox endpoint so OpenBot skills can post results back effortlessly
      if (req.method === "POST" && path === "/v1/inbox") {
        const body = await readJsonBody(req);
        if (!body?.content || !String(body.content).trim()) {
          return sendJson(res, 400, { error: "content e obrigatorio." });
        }
        const item = orchestrator.postToInbox({
          sender: String(body.sender || "openbot-agent"),
          content: String(body.content),
          conversationId: body.conversationId || null,
          requiresUser: Boolean(body.requiresUser),
          metadata: body.metadata || {},
        });
        appendLog(logPath, `Inbox recebida de ${item.sender}.`);
        return sendJson(res, 201, item);
      }

      // Open loopback endpoints so OpenBot agents can ask Antigravity questions and poll answers
      if (req.method === "POST" && path === "/v1/ask") {
        const body = await readJsonBody(req);
        const q = await questions.ask({
          fromAgent: String(body.from || body.fromAgent || "openbot-agent"),
          question: String(body.question || ""),
          context: body.context ? String(body.context) : "",
          targetChat: body.targetChat === "current" ? "current" : "new",
        });
        appendLog(logPath, `Pergunta ${q.id} de ${q.from_agent} (${q.status}).`);
        scheduleNextTick(1000);
        const waitSec = Math.max(0, Math.min(600, Number(body.waitSeconds || 0)));
        if (waitSec > 0) {
          const deadline = Date.now() + waitSec * 1000;
          while (Date.now() < deadline && !shuttingDown) {
            const cur = store.getQuestion(q.id);
            if (cur && (cur.status === "answered" || cur.status === "delivered")) {
              const picked = questions.pickup(q.id);
              return sendJson(res, 200, publicQuestion(picked));
            }
            await new Promise((r) => setTimeout(r, 1000));
          }
        }
        return sendJson(res, 202, publicQuestion(store.getQuestion(q.id)));
      }

      const askMatch = /^\/v1\/ask\/(q-[0-9a-f-]{36})$/.exec(path);
      if (req.method === "GET" && askMatch) {
        const q = questions.pickup(askMatch[1]);
        if (!q) return sendJson(res, 404, { error: "not found" });
        return sendJson(res, 200, publicQuestion(q));
      }

      if (!isAuthorized(req)) {
        return sendJson(res, 401, { error: "unauthorized" });
      }

      if (req.method === "GET" && path === "/v1/inbox") {
        const unreadOnly = parsed.searchParams.get("unread") === "1";
        return sendJson(res, 200, { items: store.listInbox({ unreadOnly }) });
      }

      if (req.method === "POST" && path === "/v1/inbox/ack") {
        const body = await readJsonBody(req);
        return sendJson(res, 200, { ok: store.ackInboxItem(String(body.id || "")) });
      }

      if (req.method === "POST" && path === "/v1/answer") {
        const body = await readJsonBody(req);
        const q = questions.reply(String(body.id || ""), String(body.answer || ""), {
          answeredBy: body.answeredBy || "antigravity",
        });
        scheduleNextTick(POLL_GRACE_RECHECK_MS);
        return sendJson(res, 200, publicQuestion(q));
      }

      if (req.method === "GET" && path === "/v1/questions") {
        return sendJson(res, 200, { questions: store.listQuestions({ limit: 50 }) });
      }

      if (req.method === "GET" && path === "/v1/queue") {
        return sendJson(res, 200, { tasks: store.listTasks({ limit: 50 }) });
      }

      if (req.method === "POST" && path === "/v1/queue") {
        const body = await readJsonBody(req);
        const task = store.enqueueTask({
          kind: body.kind || "chat",
          targetAgent: String(body.targetAgent || ""),
          payload: body.payload || {},
          priority: body.priority ?? 5,
        });
        scheduleNextTick(50);
        return sendJson(res, 202, task);
      }

      if (req.method === "POST" && path === "/v1/chat") {
        const body = await readJsonBody(req);
        const result = await orchestrator.chatWithBot(
          String(body.agent || ""),
          String(body.text || ""),
          {
            conversationId: body.conversationId,
            wait: body.wait ?? true,
            useCache: body.useCache ?? true,
            effort: body.effort,
            studyMode: body.studyMode ?? studyMode,
            queueIfOffline: body.queueIfOffline ?? true,
          },
        );
        return sendJson(res, 200, result);
      }

      if (req.method === "POST" && path === "/v1/dialogue") {
        const body = await readJsonBody(req);
        const result = await orchestrator.runBotDialogue({
          agents: body.agents || [],
          topic: String(body.topic || ""),
          rounds: body.rounds ?? 2,
          studyMode: body.studyMode ?? studyMode,
          initiatorContext: body.initiatorContext || "",
        });
        return sendJson(res, 200, result);
      }

      if (req.method === "POST" && path === "/v1/autopilot") {
        const body = await readJsonBody(req);
        const result = await autopilot.runGoal({
          goal: String(body.goal || ""),
          context: body.context || "",
          maxRevisions: body.maxRevisions ?? 1,
          autoLaunchOpenBot: Boolean(body.autoLaunchOpenBot),
          studyMode: body.studyMode ?? studyMode,
          queueIfOffline: body.queueIfOffline ?? true,
        });
        return sendJson(res, 200, result);
      }

      if (req.method === "GET" && path === "/v1/virtual-bots") {
        return sendJson(res, 200, { bots: orchestrator.virtualBots.listVirtualBots() });
      }

      if (req.method === "POST" && path === "/v1/virtual-bots") {
        const body = await readJsonBody(req);
        const bot = orchestrator.virtualBots.spawnVirtualBot(body);
        return sendJson(res, 201, { bot });
      }

      if (req.method === "GET" && path === "/v1/audit") {
        const limit = Number(parsed.searchParams.get("limit") || 50);
        return sendJson(res, 200, { entries: store.listAutonomyAudit(limit) });
      }

      if (req.method === "POST" && path === "/v1/shutdown") {
        sendJson(res, 200, { ok: true, stopping: true });
        setImmediate(() => void shutdown());
        return;
      }

      return sendJson(res, 404, { error: "not found" });
    } catch (error) {
      return sendJson(res, 500, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  async function listenOn(port) {
    return await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve(server.address());
      });
    });
  }

  let addr;
  try {
    addr = await listenOn(desiredPort);
  } catch (err) {
    if (desiredPort !== 0 && err && err.code === "EADDRINUSE") {
      addr = await listenOn(0);
    } else {
      throw err;
    }
  }

  const boundPort = typeof addr === "object" && addr ? addr.port : desiredPort;
  const url = `http://127.0.0.1:${boundPort}`;

  const statePayload = {
    pid: process.pid,
    port: boundPort,
    url,
    token,
    studyMode,
    startedAt: new Date().toISOString(),
  };
  writeFileSync(daemonStatePath, JSON.stringify(statePayload, null, 2), "utf8");
  appendLog(logPath, `Bridge Daemon ativo em ${url} (StudyMode=${studyMode}, Priority=${eco.priority}).`);

  scheduleNextTick(500);

  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    if (loopTimer) clearTimeout(loopTimer);
    await new Promise((resolve) => server.close(() => resolve()));
    store.close();
    appendLog(logPath, "Bridge Daemon encerrado.");
  }

  return {
    ...statePayload,
    shutdown,
    processQueueTick,
    questions,
  };
}

// Entry point when spawned directly as detached background worker
const isDirectRun =
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop());

if (isDirectRun) {
  const args = process.argv.slice(2);
  const portIdx = args.indexOf("--port");
  const port = portIdx !== -1 ? Number(args[portIdx + 1]) : undefined;
  const rtIdx = args.indexOf("--runtime-dir");
  const runtimeDir = rtIdx !== -1 ? args[rtIdx + 1] : undefined;
  const autoIdx = args.indexOf("--automation-dir");
  const automationDir = autoIdx !== -1 ? args[autoIdx + 1] : undefined;
  const studyMode = !args.includes("--no-study-mode");

  startBridgeWorker({ port, runtimeDir, automationDir, studyMode })
    .then((handle) => {
      const onSig = () => {
        handle.shutdown().finally(() => process.exit(0));
      };
      process.on("SIGINT", onSig);
      process.on("SIGTERM", onSig);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
