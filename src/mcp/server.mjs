#!/usr/bin/env node
import { join } from "node:path";
import { AutopilotEngine } from "../autonomous/autopilot.mjs";
import { buildOpenBotImportZip, createCustomBotSpec } from "../bots/creator.mjs";
import { buildStudyTeamPresets } from "../bots/presets.mjs";
import { BridgeStore } from "../bus/store.mjs";
import { resolveBridgeConfig } from "../config.mjs";
import { ConversationOrchestrator } from "../conversation/orchestrator.mjs";
import { getDaemonStatus } from "../daemon/manager.mjs";
import { OpenBotClient } from "../openbot/client.mjs";
import { ensureOpenBotRunning } from "../openbot/lifecycle.mjs";
import { BridgeOptimizer } from "../optimization/optimizer.mjs";

const TOOLS = [
  {
    name: "openbot_status",
    description:
      "Verifica o status do OpenBot local (Local scripts), do Bridge Daemon em segundo plano e itens pendentes na caixa de entrada.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "openbot_list_agents",
    description:
      "Lista os bots do OpenBot que estao com 'Local scripts' ativado e suas rotinas.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "openbot_chat",
    description:
      "Envia uma mensagem para um bot do OpenBot, usando cache, economia de contexto e fila offline automatica no Modo Estudo.",
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", description: "Nome ou ID do bot no OpenBot" },
        message: { type: "string", description: "Mensagem ou tarefa para o bot" },
        conversationId: { type: "string" },
        effort: { type: "string", enum: ["low", "medium", "high"] },
        wait: { type: "boolean", default: true },
        useCache: { type: "boolean", default: true },
      },
      required: ["agent", "message"],
    },
  },
  {
    name: "openbot_dialogue",
    description:
      "Executa um dialogo colaborativo multi-rodada entre Antigravity e 1 ou mais bots do OpenBot no modo silencioso.",
    inputSchema: {
      type: "object",
      properties: {
        agents: {
          type: "array",
          items: { type: "string" },
          description: "Lista de nomes ou IDs dos bots participantes",
        },
        topic: { type: "string", description: "Tema ou objetivo tecnico do dialogo" },
        rounds: { type: "number", default: 2 },
        initiatorContext: { type: "string" },
      },
      required: ["agents", "topic"],
    },
  },
  {
    name: "openbot_create_bot",
    description:
      "Cria um pacote .zip valido no formato openbot-agent-import (para importar no OpenBot) com bot customizado ou equipe completa de estudo.",
    inputSchema: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["custom", "study-team"], default: "custom" },
        name: { type: "string" },
        key: { type: "string" },
        title: { type: "string" },
        persona: { type: "string" },
        memories: { type: "array", items: { type: "string" } },
        outputPath: { type: "string" },
      },
    },
  },
  {
    name: "openbot_inbox_read",
    description:
      "Le mensagens assincronas enviadas pelos bots do OpenBot para o Antigravity e opcionalmente marca como lidas.",
    inputSchema: {
      type: "object",
      properties: {
        unreadOnly: { type: "boolean", default: true },
        ackId: { type: "string" },
      },
    },
  },
  {
    name: "openbot_optimize_agent",
    description:
      "Otimiza um bot do OpenBot (limpa contexto longo, ajusta modelo/esforco ou consulta orcamento de rate-limit).",
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string" },
        clearContext: { type: "boolean", default: false },
        model: { type: "string" },
        effort: { type: "string", enum: ["low", "medium", "high"] },
      },
      required: ["agent"],
    },
  },
  {
    name: "openbot_autopilot",
    description:
      "Executa um objetivo de ponta a ponta de forma autonoma (Planejar -> Implementar -> Revisar/Otimizar -> Resumo Silencioso) ou enfileira automaticamente se o OpenBot estiver fechado.",
    inputSchema: {
      type: "object",
      properties: {
        goal: { type: "string" },
        context: { type: "string" },
        maxRevisions: { type: "number", default: 1 },
        autoLaunchOpenBot: { type: "boolean", default: false },
      },
      required: ["goal"],
    },
  },
  {
    name: "openbot_spawn_virtual_bot",
    description:
      "Cria um bot virtual instantaneo (zero cliques, sem precisar importar .zip) que roda sobre qualquer agente ativo do OpenBot.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        persona: { type: "string" },
        key: { type: "string" },
        title: { type: "string" },
        memories: { type: "array", items: { type: "string" } },
        preferredModel: { type: "string" },
        preferredEffort: { type: "string", enum: ["low", "medium", "high"] },
      },
      required: ["name", "persona"],
    },
  },
  {
    name: "openbot_autonomy_audit",
    description:
      "Lista as decisoes autonomas recentes (respostas de prompts, aprovacoes seguras aceitas/recusadas e trocas de bot virtual).",
    inputSchema: {
      type: "object",
      properties: { limit: { type: "number", default: 30 } },
    },
  },
  {
    name: "openbot_ensure_running",
    description:
      "Inicia o OpenBot minimizado sem roubar foco (SW_SHOWMINNOACTIVE) caso esteja fechado e verifica se Local scripts esta pronto.",
    inputSchema: {
      type: "object",
      properties: { waitMs: { type: "number", default: 20000 } },
    },
  },
];

export function createMcpContext() {
  const cfg = resolveBridgeConfig();
  const store = new BridgeStore(cfg.dbPath);
  const client = new OpenBotClient({
    automationDir: cfg.openbotAutomationDir,
    appDataDir: cfg.openbotAppDataDir,
    exePath: cfg.openbotExePath,
  });
  const optimizer = new BridgeOptimizer(store);
  const orchestrator = new ConversationOrchestrator({ client, store, optimizer });
  const autopilot = new AutopilotEngine({ orchestrator, client, store });
  return { cfg, store, client, optimizer, orchestrator, autopilot };
}

/**
 * Execute an MCP JSON-RPC request and return a JSON-RPC response (or null for notifications).
 * @param {any} msg
 * @param {ReturnType<typeof createMcpContext>} ctx
 */
export async function handleMcpMessage(msg, ctx) {
  if (!msg || typeof msg !== "object") return null;
  const { id, method, params } = msg;

  // Notifications without id do not expect a response
  if (id === undefined || id === null) {
    return null;
  }

  try {
    if (method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "antigravity-openbot-bridge", version: "1.0.0" },
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
    }

    if (method === "tools/call") {
      const name = params?.name;
      const args = params?.arguments || {};
      const payload = await executeTool(name, args, ctx);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        },
      };
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Metodo desconhecido: ${method}` },
    };
  } catch (error) {
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32000,
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

async function executeTool(name, args, ctx) {
  switch (name) {
    case "openbot_status": {
      const [openbot, daemon] = await Promise.all([
        ctx.client.diagnoseEnvironment(),
        getDaemonStatus({ runtimeDir: ctx.cfg.runtimeDir }),
      ]);
      return {
        openbot,
        daemon,
        unreadInbox: ctx.store.countUnreadInbox(),
        activeQueueTasks: ctx.store.countActiveTasks(),
      };
    }
    case "openbot_list_agents":
      return { agents: await ctx.client.listAgents() };

    case "openbot_chat":
      return await ctx.orchestrator.chatWithBot(args.agent, args.message, {
        conversationId: args.conversationId,
        effort: args.effort,
        wait: args.wait ?? true,
        useCache: args.useCache ?? true,
        studyMode: true,
      });

    case "openbot_dialogue":
      return await ctx.orchestrator.runBotDialogue({
        agents: args.agents,
        topic: args.topic,
        rounds: args.rounds ?? 2,
        initiatorContext: args.initiatorContext || "",
        studyMode: true,
      });

    case "openbot_create_bot": {
      if (args.mode === "study-team") {
        const out =
          args.outputPath ||
          join(ctx.cfg.projectRoot, "dist", "openbot-study-team.zip");
        return buildOpenBotImportZip({
          agents: buildStudyTeamPresets(),
          outputPath: out,
          bridgePort: ctx.cfg.defaultDaemonPort,
        });
      }
      const spec = createCustomBotSpec({
        key: args.key,
        name: args.name,
        title: args.title,
        persona: args.persona,
        memories: args.memories || [],
      });
      const out =
        args.outputPath ||
        join(ctx.cfg.projectRoot, "dist", `${spec.key}.zip`);
      return buildOpenBotImportZip({
        agents: [spec],
        outputPath: out,
        bridgePort: ctx.cfg.defaultDaemonPort,
      });
    }

    case "openbot_inbox_read": {
      if (args.ackId) {
        ctx.store.ackInboxItem(args.ackId);
      }
      return {
        items: ctx.store.listInbox({ unreadOnly: args.unreadOnly ?? true }),
      };
    }

    case "openbot_optimize_agent": {
      const agent = await ctx.client.findAgent(args.agent);
      const actions = {};
      if (args.clearContext) {
        actions.contextCleared = await ctx.client.clearContext(agent.id);
      }
      if (args.model || args.effort) {
        actions.settings = await ctx.client.updateSettings(agent.id, {
          ...(args.model ? { model: args.model } : {}),
          ...(args.effort ? { reasoningEffort: args.effort } : {}),
        });
      }
      actions.rateBudget = ctx.optimizer.checkRateBudget(agent.id);
      return { agent, ...actions };
    }

    case "openbot_autopilot":
      return await ctx.autopilot.runGoal({
        goal: args.goal,
        context: args.context || "",
        maxRevisions: args.maxRevisions ?? 1,
        autoLaunchOpenBot: Boolean(args.autoLaunchOpenBot),
        studyMode: true,
      });

    case "openbot_spawn_virtual_bot":
      return {
        bot: ctx.orchestrator.virtualBots.spawnVirtualBot({
          key: args.key,
          name: args.name,
          title: args.title,
          persona: args.persona,
          memories: args.memories || [],
          preferredModel: args.preferredModel,
          preferredEffort: args.preferredEffort,
        }),
      };

    case "openbot_autonomy_audit":
      return {
        entries: ctx.store.listAutonomyAudit(args.limit ?? 30),
      };

    case "openbot_ensure_running":
      return await ensureOpenBotRunning({
        automationDir: ctx.cfg.openbotAutomationDir,
        appDataDir: ctx.cfg.openbotAppDataDir,
        exePath: ctx.cfg.openbotExePath,
        waitMs: args.waitMs ?? 20_000,
      });

    default:
      throw new Error(`Ferramenta MCP desconhecida: ${name}`);
  }
}

function startStdioTransport() {
  const ctx = createMcpContext();
  let buffer = Buffer.alloc(0);
  let framingMode = "unknown"; // "lsp" | "ndjson"

  function writeMessage(obj) {
    const json = JSON.stringify(obj);
    if (framingMode === "lsp") {
      const payload = Buffer.from(json, "utf8");
      process.stdout.write(`Content-Length: ${payload.length}\r\n\r\n`);
      process.stdout.write(payload);
    } else {
      process.stdout.write(`${json}\n`);
    }
  }

  async function processBuffer() {
    while (buffer.length > 0) {
      const textStart = buffer.toString("utf8", 0, Math.min(32, buffer.length));
      if (
        framingMode === "lsp" ||
        textStart.startsWith("Content-Length:")
      ) {
        framingMode = "lsp";
        const sepIdx = buffer.indexOf("\r\n\r\n");
        if (sepIdx === -1) return;
        const headerStr = buffer.subarray(0, sepIdx).toString("utf8");
        const match = /Content-Length:\s*(\d+)/i.exec(headerStr);
        if (!match) {
          buffer = buffer.subarray(sepIdx + 4);
          continue;
        }
        const len = Number(match[1]);
        const bodyStart = sepIdx + 4;
        if (buffer.length < bodyStart + len) return;
        const body = buffer.subarray(bodyStart, bodyStart + len).toString("utf8");
        buffer = buffer.subarray(bodyStart + len);
        const msg = JSON.parse(body);
        const res = await handleMcpMessage(msg, ctx);
        if (res) writeMessage(res);
      } else {
        framingMode = "ndjson";
        const nlIdx = buffer.indexOf("\n");
        if (nlIdx === -1) return;
        const line = buffer.subarray(0, nlIdx).toString("utf8").trim();
        buffer = buffer.subarray(nlIdx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const res = await handleMcpMessage(msg, ctx);
        if (res) writeMessage(res);
      }
    }
  }

  let chain = Promise.resolve();
  process.stdin.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    chain = chain.then(() => processBuffer()).catch((err) => {
      process.stderr.write(`MCP error: ${err?.message || err}\n`);
    });
  });

  process.stdin.on("end", () => {
    chain.finally(() => {
      ctx.store.close();
      process.exit(0);
    });
  });
}

const isDirectRun =
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop());

if (isDirectRun) {
  startStdioTransport();
}
