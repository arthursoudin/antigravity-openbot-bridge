#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { AntigravityClient, linkAntigravityFromEnv } from "../src/antigravity/client.mjs";
import { QuestionRouter } from "../src/antigravity/question-router.mjs";
import { AutopilotEngine } from "../src/autonomous/autopilot.mjs";
import { buildOpenBotImportZip, createCustomBotSpec } from "../src/bots/creator.mjs";
import { buildStudyTeamPresets } from "../src/bots/presets.mjs";
import { VirtualBotManager } from "../src/bots/virtual-bots.mjs";
import { BridgeStore } from "../src/bus/store.mjs";
import { resolveBridgeConfig } from "../src/config.mjs";
import { ConversationOrchestrator } from "../src/conversation/orchestrator.mjs";
import {
  configureWindowsAutostart,
  getDaemonStatus,
  startDaemon,
  stopDaemon,
} from "../src/daemon/manager.mjs";
import { OpenBotClient } from "../src/openbot/client.mjs";
import { ensureOpenBotRunning } from "../src/openbot/lifecycle.mjs";
import { BridgeOptimizer } from "../src/optimization/optimizer.mjs";

const HELP = `Uso: ag-openbot <comando> [opcoes]

Comandos:
  status [--json]
  agents [--json]
  chat <bot> <mensagem> [--no-wait] [--no-cache] [--effort low|medium|high] [--auto-launch] [--json]
  dialogue --agents <bot1,bot2> --topic <texto> [--rounds 2] [--json]
  autopilot --goal <texto> [--context <texto>] [--revisions 1] [--auto-launch] [--json]
  inbox list [--unread] [--json]
  inbox post --from <nome> --text <mensagem> [--requires-user]
  inbox ack <id>
  bot spawn --name <nome> --persona <descricao> [--key <chave>] [--effort low|medium|high] [--model <m>] [--json]
  bot list-virtual [--json]
  bot create --name <nome> --persona <descricao> [--key <chave>] [--title <titulo>] [--out <arquivo.zip>]
  bot build-team [--out ./dist/openbot-study-team.zip]
  optimize <bot> [--clear-context] [--model <modelo>] [--effort low|medium|high]
  openbot-start [--wait 20000] [--json]
  audit [--limit 30] [--json]
  antigravity link [--model flash|pro]   (rode em um terminal do Antigravity)
  antigravity status [--json]
  ask --from <bot> --question <texto> [--context <texto>] [--chat new|current] [--wait 240] [--json]
  reply <id-da-pergunta> --text <resposta> | --file <arquivo>
  questions [--json]
  daemon start [--study-mode] [--port 47831]
  daemon stop
  daemon status [--json]
  daemon autostart <on|off>
  github-publish --remote-url <url> [--branch main]
`;

function parseCliArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function output(data, text, asJson) {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
  } else {
    process.stdout.write(`${text}\n`);
  }
}

async function main() {
  const { positionals, flags } = parseCliArgs(process.argv.slice(2));
  const [cmd, sub, arg3] = positionals;
  const asJson = Boolean(flags.json);

  if (!cmd || flags.help || cmd === "help") {
    process.stdout.write(HELP);
    return;
  }

  const cfg = resolveBridgeConfig();
  const client = new OpenBotClient({
    automationDir: cfg.openbotAutomationDir,
    appDataDir: cfg.openbotAppDataDir,
    exePath: cfg.openbotExePath,
  });

  if (cmd === "status") {
    const store = new BridgeStore(cfg.dbPath);
    try {
      const [openbot, daemon] = await Promise.all([
        client.diagnoseEnvironment(),
        getDaemonStatus({ runtimeDir: cfg.runtimeDir }),
      ]);
      const data = {
        openbot,
        daemon,
        unreadInbox: store.countUnreadInbox(),
        activeQueueTasks: store.countActiveTasks(),
      };
      const lines = [
        `OpenBot instalado: ${openbot.installed ? "sim" : "nao"} (${openbot.exePath || "-"})`,
        `OpenBot pronto (Local scripts): ${openbot.automationReady ? "sim" : "nao"} — ${openbot.hint}`,
        `Bridge Daemon (background): ${daemon.running ? `ativo (PID ${daemon.pid}, ${daemon.url}, RAM ${daemon.health?.telemetry?.rssMb} MB, prioridade ${daemon.health?.telemetry?.priority})` : "parado"}`,
        `Fila pendente: ${data.activeQueueTasks} | Inbox nao lida: ${data.unreadInbox}`,
      ];
      output(data, lines.join("\n"), asJson);
      return;
    } finally {
      store.close();
    }
  }

  if (cmd === "agents") {
    const agents = await client.listAgents();
    output(
      { agents },
      agents.length
        ? agents.map((a) => `${a.id}\t${a.name}`).join("\n")
        : "Nenhum agente com Local scripts ativado.",
      asJson,
    );
    return;
  }

  if (cmd === "chat") {
    const target = sub;
    const message = arg3;
    if (!target || !message) {
      throw new Error("Uso: ag-openbot chat <bot> <mensagem>");
    }
    const store = new BridgeStore(cfg.dbPath);
    try {
      const optimizer = new BridgeOptimizer(store);
      const orchestrator = new ConversationOrchestrator({ client, store, optimizer });
      const res = await orchestrator.chatWithBot(target, message, {
        wait: !flags["no-wait"],
        useCache: !flags["no-cache"],
        effort: typeof flags.effort === "string" ? flags.effort : undefined,
        autoLaunchOpenBot: Boolean(flags["auto-launch"]),
        studyMode: true,
      });
      output(
        res,
        res.answer || `Estado: ${res.state}${res.taskId ? ` (tarefa ${res.taskId})` : ""}`,
        asJson,
      );
      return;
    } finally {
      store.close();
    }
  }

  if (cmd === "dialogue") {
    const agentsRaw = String(flags.agents || "");
    const topic = String(flags.topic || "");
    if (!agentsRaw || !topic) {
      throw new Error("Uso: ag-openbot dialogue --agents <b1,b2> --topic <texto>");
    }
    const agents = agentsRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const store = new BridgeStore(cfg.dbPath);
    try {
      const optimizer = new BridgeOptimizer(store);
      const orchestrator = new ConversationOrchestrator({ client, store, optimizer });
      const res = await orchestrator.runBotDialogue({
        agents,
        topic,
        rounds: flags.rounds ? Number(flags.rounds) : 2,
        studyMode: true,
      });
      const text =
        `Dialogo ${res.conversationId} (${res.stoppedReason}):\n` +
        res.turns.map((t) => `[R${t.round}] ${t.speaker}: ${t.content}`).join("\n\n");
      output(res, text, asJson);
      return;
    } finally {
      store.close();
    }
  }

  if (cmd === "inbox") {
    const store = new BridgeStore(cfg.dbPath);
    try {
      if (sub === "list") {
        const items = store.listInbox({ unreadOnly: Boolean(flags.unread) });
        output(
          { items },
          items.length
            ? items
                .map(
                  (i) =>
                    `${i.id} | ${i.sender} | lido=${Boolean(i.read_at)} | ${i.content}`,
                )
                .join("\n")
            : "Inbox vazia.",
          asJson,
        );
        return;
      }
      if (sub === "post") {
        const from = String(flags.from || "openbot-agent");
        const text = String(flags.text || "");
        if (!text.trim()) throw new Error("--text e obrigatorio.");
        const item = store.addInboxItem({
          sender: from,
          content: text,
          requiresUser: Boolean(flags["requires-user"]),
        });
        output(item, `Registrado na inbox: ${item.id}`, asJson);
        return;
      }
      if (sub === "ack") {
        if (!arg3) throw new Error("Informe o ID do item da inbox.");
        const ok = store.ackInboxItem(arg3);
        output({ ok, id: arg3 }, ok ? `Item ${arg3} marcado como lido.` : "Item nao encontrado.", asJson);
        return;
      }
      throw new Error("Subcomando inbox invalido. Use list, post ou ack.");
    } finally {
      store.close();
    }
  }

  if (cmd === "bot") {
    if (sub === "build-team") {
      const out = resolve(
        String(flags.out || join(cfg.projectRoot, "dist", "openbot-study-team.zip")),
      );
      const res = buildOpenBotImportZip({
        agents: buildStudyTeamPresets(),
        outputPath: out,
        bridgePort: cfg.defaultDaemonPort,
      });
      output(
        res,
        `Pacote de equipe criado em ${res.path} (${res.bytes} bytes, ${res.agents.length} bots: ${res.agents.map((a) => a.name).join(", ")}).`,
        asJson,
      );
      return;
    }

    if (sub === "create") {
      const name = String(flags.name || "");
      const persona = String(flags.persona || "");
      if (!name || !persona) {
        throw new Error("Uso: ag-openbot bot create --name <nome> --persona <texto>");
      }
      const memories = flags.memory
        ? [String(flags.memory)]
        : ["Bot criado via antigravity-openbot-bridge."];
      const spec = createCustomBotSpec({
        key: typeof flags.key === "string" ? flags.key : undefined,
        name,
        title: typeof flags.title === "string" ? flags.title : "",
        persona,
        memories,
      });
      const out = resolve(
        String(flags.out || join(cfg.projectRoot, "dist", `${spec.key}.zip`)),
      );
      const res = buildOpenBotImportZip({
        agents: [spec],
        outputPath: out,
        bridgePort: cfg.defaultDaemonPort,
      });
      output(
        res,
        `Bot "${spec.name}" empacotado em ${res.path} (${res.bytes} bytes). Importe no OpenBot em Configuracoes do servidor -> Importar -> Hermes Agent.`,
        asJson,
      );
      return;
    }

    if (sub === "spawn") {
      const name = String(flags.name || "");
      const persona = String(flags.persona || "");
      if (!name || !persona) {
        throw new Error("Uso: ag-openbot bot spawn --name <nome> --persona <texto>");
      }
      const store = new BridgeStore(cfg.dbPath);
      try {
        const vb = new VirtualBotManager(store);
        const bot = vb.spawnVirtualBot({
          key: typeof flags.key === "string" ? flags.key : undefined,
          name,
          title: typeof flags.title === "string" ? flags.title : "",
          persona,
          memories: flags.memory ? [String(flags.memory)] : [],
          preferredModel: typeof flags.model === "string" ? flags.model : undefined,
          preferredEffort: typeof flags.effort === "string" ? flags.effort : undefined,
        });
        output(
          { bot },
          `Bot virtual "${bot.name}" (${bot.key}) criado instantaneamente — zero cliques necessarios.`,
          asJson,
        );
        return;
      } finally {
        store.close();
      }
    }

    if (sub === "list-virtual") {
      const store = new BridgeStore(cfg.dbPath);
      try {
        const vb = new VirtualBotManager(store);
        vb.seedDefaultVirtualBots();
        const bots = vb.listVirtualBots();
        output(
          { bots },
          bots.map((b) => `${b.key}\t${b.name}\t${b.title}`).join("\n"),
          asJson,
        );
        return;
      } finally {
        store.close();
      }
    }

    throw new Error("Subcomando bot invalido. Use spawn, list-virtual, build-team ou create.");
  }

  if (cmd === "autopilot") {
    const goal = String(flags.goal || "");
    if (!goal) {
      throw new Error("Uso: ag-openbot autopilot --goal <texto> [--context <texto>]");
    }
    const store = new BridgeStore(cfg.dbPath);
    try {
      const optimizer = new BridgeOptimizer(store);
      const orchestrator = new ConversationOrchestrator({ client, store, optimizer });
      const autopilot = new AutopilotEngine({ orchestrator, client, store });
      const res = await autopilot.runGoal({
        goal,
        context: typeof flags.context === "string" ? flags.context : "",
        maxRevisions: flags.revisions ? Number(flags.revisions) : 1,
        autoLaunchOpenBot: Boolean(flags["auto-launch"]),
        studyMode: true,
      });
      output(
        res,
        res.state === "queued_offline"
          ? `Autopilot enfileirado (tarefa ${res.taskId}) — sera executado automaticamente quando o OpenBot conectar.`
          : `Autopilot concluido (${res.stages.length} etapas):\n${res.digest}`,
        asJson,
      );
      return;
    } finally {
      store.close();
    }
  }

  if (cmd === "antigravity") {
    if (sub === "link") {
      const res = linkAntigravityFromEnv({
        runtimeDir: cfg.runtimeDir,
        model: typeof flags.model === "string" ? flags.model : undefined,
      });
      const ag = new AntigravityClient({ runtimeDir: cfg.runtimeDir });
      await ag.ping();
      output(res, `Antigravity vinculado (${res.address}). Os bots do OpenBot ja podem enviar duvidas.`, asJson);
      return;
    }
    if (sub === "status") {
      const ag = new AntigravityClient({ runtimeDir: cfg.runtimeDir });
      let reachable = false;
      let error = null;
      if (ag.isLinked()) {
        try {
          reachable = await ag.ping();
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
        }
      }
      const data = { linked: ag.isLinked(), reachable, error };
      output(
        data,
        data.linked
          ? reachable
            ? "Antigravity vinculado e acessivel."
            : `Antigravity vinculado, mas inacessivel: ${error}. Rode 'antigravity link' novamente.`
          : "Antigravity nao vinculado. Rode 'ag-openbot antigravity link' em um terminal do Antigravity.",
        asJson,
      );
      return;
    }
    throw new Error("Subcomando antigravity invalido. Use link ou status.");
  }

  if (cmd === "ask") {
    const question = String(flags.question || "");
    if (!question.trim()) throw new Error("Uso: ag-openbot ask --from <bot> --question <texto>");
    const status = await getDaemonStatus({ runtimeDir: cfg.runtimeDir });
    if (!status.running) throw new Error("Bridge Daemon parado. Rode 'ag-openbot daemon start'.");
    const res = await fetch(`${status.url}/v1/ask`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        from: String(flags.from || "openbot-agent"),
        question,
        context: typeof flags.context === "string" ? flags.context : "",
        targetChat: flags.chat === "current" ? "current" : "new",
        waitSeconds: flags.wait ? Number(flags.wait) : 0,
      }),
      signal: AbortSignal.timeout(((flags.wait ? Number(flags.wait) : 0) + 30) * 1000),
    }).then((r) => r.json());
    output(res, res.answer ? res.answer : `Pergunta ${res.id}: ${res.status}`, asJson);
    return;
  }

  if (cmd === "reply") {
    const id = sub;
    if (!id) throw new Error("Uso: ag-openbot reply <id> --text <resposta>");
    const text =
      typeof flags.file === "string"
        ? readFileSync(resolve(flags.file), "utf8")
        : String(flags.text || "");
    const store = new BridgeStore(cfg.dbPath);
    try {
      const router = new QuestionRouter({
        store,
        antigravity: new AntigravityClient({ runtimeDir: cfg.runtimeDir }),
        openbot: client,
      });
      const q = router.reply(id, text, { answeredBy: "antigravity" });
      output(
        q,
        q.alreadyAnswered
          ? `Pergunta ${id} ja tinha sido respondida.`
          : `Resposta registrada para ${id}. O daemon entrega ao bot "${q.from_agent}" no OpenBot.`,
        asJson,
      );
      return;
    } finally {
      store.close();
    }
  }

  if (cmd === "questions") {
    const store = new BridgeStore(cfg.dbPath);
    try {
      const items = store.listQuestions({ limit: 30 });
      output(
        { questions: items },
        items.length
          ? items.map((q) => `${q.id} | ${q.from_agent} | ${q.target_chat || "new"} | ${q.status} | ${q.question.slice(0, 80)}`).join("\n")
          : "Nenhuma pergunta do OpenBot ainda.",
        asJson,
      );
      return;
    } finally {
      store.close();
    }
  }

  if (cmd === "openbot-start") {
    const res = await ensureOpenBotRunning({
      automationDir: cfg.openbotAutomationDir,
      appDataDir: cfg.openbotAppDataDir,
      exePath: cfg.openbotExePath,
      waitMs: flags.wait ? Number(flags.wait) : 20_000,
    });
    output(res, res.hint, asJson);
    return;
  }

  if (cmd === "audit") {
    const store = new BridgeStore(cfg.dbPath);
    try {
      const entries = store.listAutonomyAudit(flags.limit ? Number(flags.limit) : 30);
      output(
        { entries },
        entries.length
          ? entries
              .map((e) => `${new Date(e.created_at).toISOString()} | ${e.action_kind} | ${e.agent_id}`)
              .join("\n")
          : "Nenhuma acao autonoma registrada ainda.",
        asJson,
      );
      return;
    } finally {
      store.close();
    }
  }

  if (cmd === "optimize") {
    if (!sub) throw new Error("Informe o nome ou ID do bot.");
    const store = new BridgeStore(cfg.dbPath);
    try {
      const optimizer = new BridgeOptimizer(store);
      const agent = await client.findAgent(sub);
      const res = { agent, budget: optimizer.checkRateBudget(agent.id) };
      if (flags["clear-context"]) {
        res.cleared = await client.clearContext(agent.id);
      }
      if (flags.model || flags.effort) {
        res.updated = await client.updateSettings(agent.id, {
          ...(typeof flags.model === "string" ? { model: flags.model } : {}),
          ...(typeof flags.effort === "string"
            ? { reasoningEffort: flags.effort }
            : {}),
        });
      }
      output(res, JSON.stringify(res, null, 2), asJson);
      return;
    } finally {
      store.close();
    }
  }

  if (cmd === "daemon") {
    if (sub === "start") {
      const res = await startDaemon({
        studyMode: !flags["no-study-mode"],
        port: flags.port ? Number(flags.port) : undefined,
        runtimeDir: cfg.runtimeDir,
        automationDir: cfg.openbotAutomationDir,
      });
      output(
        res,
        `Bridge Daemon rodando silenciosamente em ${res.url} (PID ${res.pid}, StudyMode=${res.health?.studyMode}).`,
        asJson,
      );
      return;
    }
    if (sub === "stop") {
      const res = await stopDaemon({ runtimeDir: cfg.runtimeDir });
      output(
        res,
        res.wasRunning ? `Bridge Daemon (PID ${res.pid}) parado.` : "Bridge Daemon nao estava ativo.",
        asJson,
      );
      return;
    }
    if (sub === "status") {
      const res = await getDaemonStatus({ runtimeDir: cfg.runtimeDir });
      output(
        res,
        res.running
          ? `Ativo em ${res.url} (PID ${res.pid}, RAM ${res.health?.telemetry?.rssMb} MB)`
          : "Parado.",
        asJson,
      );
      return;
    }
    if (sub === "autostart") {
      const enable = arg3 === "on" || arg3 === "true";
      const res = configureWindowsAutostart({ enable, runtimeDir: cfg.runtimeDir });
      output(
        res,
        res.enabled ? `Autostart ativado em ${res.path}` : "Autostart removido.",
        asJson,
      );
      return;
    }
    throw new Error("Subcomando daemon invalido. Use start, stop, status ou autostart.");
  }

  if (cmd === "github-publish") {
    const remoteUrl = typeof flags["remote-url"] === "string" ? flags["remote-url"] : "";
    const branch = typeof flags.branch === "string" ? flags.branch : "main";
    if (!remoteUrl) {
      const psScript = join(cfg.projectRoot, "scripts", "publish-github.ps1");
      throw new Error(
        `Informe --remote-url <https://github.com/SEU_USUARIO/antigravity-openbot-bridge.git> ou execute ${psScript}.`,
      );
    }
    const cwd = cfg.projectRoot;
    if (!existsSync(join(cwd, ".git"))) {
      throw new Error("Repositorio Git nao inicializado.");
    }
    const existing = spawnSync("git", ["remote", "get-url", "origin"], {
      cwd,
      encoding: "utf8",
      windowsHide: true,
    });
    if (existing.status === 0) {
      spawnSync("git", ["remote", "set-url", "origin", remoteUrl], {
        cwd,
        stdio: "inherit",
        windowsHide: true,
      });
    } else {
      spawnSync("git", ["remote", "add", "origin", remoteUrl], {
        cwd,
        stdio: "inherit",
        windowsHide: true,
      });
    }
    const push = spawnSync("git", ["push", "-u", "origin", branch], {
      cwd,
      stdio: "inherit",
    });
    if (push.status !== 0) {
      throw new Error(`git push falhou com codigo ${push.status}`);
    }
    output({ ok: true, remoteUrl, branch }, `Publicado em ${remoteUrl} (${branch})!`, asJson);
    return;
  }

  throw new Error(`Comando desconhecido: ${cmd}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
