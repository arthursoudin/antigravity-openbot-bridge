import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { AutopilotEngine } from "../src/autonomous/autopilot.mjs";
import { BridgeStore } from "../src/bus/store.mjs";
import { ConversationOrchestrator } from "../src/conversation/orchestrator.mjs";
import { startBridgeWorker } from "../src/daemon/worker.mjs";
import { OpenBotClient } from "../src/openbot/client.mjs";
import { BridgeOptimizer } from "../src/optimization/optimizer.mjs";
import { MockOpenBotServer } from "./mock-openbot-server.mjs";

const cleanup = [];
after(async () => {
  for (const fn of cleanup) await fn();
});

describe("Autonomous v2.0 (Virtual Bots, Safe Auto-Responder & Autopilot)", () => {
  it("multiplexa bots virtuais sobre um unico agente OpenBot e limpa contexto na troca de persona", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ag-ob-vbot-"));
    const autoDir = join(dir, "automation");
    const mock = new MockOpenBotServer({
      automationDir: autoDir,
      agents: [
        {
          id: "host-default",
          name: "Default Bot",
          provider: "opencode",
          model: "gpt-4.1",
          reasoningEffort: "medium",
          localScripts: true,
          routines: [],
        },
      ],
    });
    await mock.start();

    const store = new BridgeStore(join(dir, "bridge.db"));
    cleanup.push(async () => {
      store.close();
      await mock.stop();
      rmSync(dir, { recursive: true, force: true });
    });

    const client = new OpenBotClient({ automationDir: autoDir, appDataDir: dir });
    const orchestrator = new ConversationOrchestrator({
      client,
      store,
      optimizer: new BridgeOptimizer(store),
    });

    const rustBot = orchestrator.virtualBots.spawnVirtualBot({
      name: "Especialista Rust",
      persona: "Voce e especialista em Rust seguro e rapido.",
      preferredEffort: "high",
    });
    assert.equal(rustBot.key, "especialista-rust");

    const r1 = await orchestrator.chatWithBot("Especialista Rust", "Crie um parser", {
      pollMs: 20,
      useCache: false,
    });
    assert.equal(r1.state, "completed");
    assert.equal(r1.virtualBot, "especialista-rust");
    assert.equal(mock.clearedContexts.length, 0);

    const r2 = await orchestrator.chatWithBot("Arquiteto Co-Dev", "Revise o modulo", {
      pollMs: 20,
      useCache: false,
    });
    assert.equal(r2.state, "completed");
    assert.equal(r2.virtualBot, "co-dev-architect");
    assert.ok(mock.clearedContexts.includes("host-default"));
  });

  it("aceita aprovacoes seguras, responde prompts recomendados e recusa comandos destrutivos", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ag-ob-auto-"));
    const autoDir = join(dir, "automation");
    const mock = new MockOpenBotServer({
      automationDir: autoDir,
      onMessage(_agent, text) {
        if (text.includes("seguro-approval")) {
          return {
            pending: {
              prompts: [],
              approvals: [{ requestId: "app-safe", title: "Run tests", command: "npm test" }],
              browserTakeovers: [],
            },
            finalAnswer: "Testes executados com sucesso!",
          };
        }
        if (text.includes("perigoso-approval")) {
          return {
            pending: {
              prompts: [],
              approvals: [{ requestId: "app-danger", title: "Delete", command: "rm -rf /important" }],
              browserTakeovers: [],
            },
          };
        }
        if (text.includes("prompt-opcoes")) {
          return {
            pending: {
              prompts: [
                {
                  requestId: "prm-1",
                  requiresOpenBot: false,
                  questions: [
                    {
                      id: "q_mode",
                      header: "Modo",
                      question: "Qual modo usar?",
                      options: [
                        { label: "Manual", description: "Perguntar tudo" },
                        { label: "Autonomo (Recommended)", description: "Executar sozinho" },
                      ],
                    },
                  ],
                },
              ],
              approvals: [],
              browserTakeovers: [],
            },
            finalAnswer: "Modo autonomo aplicado!",
          };
        }
        return null;
      },
    });
    await mock.start();

    const store = new BridgeStore(join(dir, "bridge.db"));
    cleanup.push(async () => {
      store.close();
      await mock.stop();
      rmSync(dir, { recursive: true, force: true });
    });

    const client = new OpenBotClient({ automationDir: autoDir, appDataDir: dir });
    const orchestrator = new ConversationOrchestrator({
      client,
      store,
      optimizer: new BridgeOptimizer(store),
    });

    // 1. Safe approval -> auto-accepted -> turn completes
    const safeRes = await orchestrator.chatWithBot("Arquiteto Co-Dev", "Rodar seguro-approval", {
      pollMs: 20,
      useCache: false,
    });
    assert.equal(safeRes.state, "completed");
    assert.equal(safeRes.answer, "Testes executados com sucesso!");
    assert.equal(mock.lastApprovalDecision.decision, "accept");

    // 2. Prompt with (Recommended) option -> auto-answered -> turn completes
    const promptRes = await orchestrator.chatWithBot("Arquiteto Co-Dev", "Executar prompt-opcoes", {
      pollMs: 20,
      useCache: false,
    });
    assert.equal(promptRes.state, "completed");
    assert.equal(promptRes.answer, "Modo autonomo aplicado!");
    assert.deepEqual(mock.lastPromptAnswer.answers, { q_mode: ["Autonomo (Recommended)"] });

    // 3. Dangerous approval -> auto-declined -> flagged in inbox
    const dangerRes = await orchestrator.chatWithBot("Arquiteto Co-Dev", "Rodar perigoso-approval", {
      pollMs: 20,
      useCache: false,
    });
    assert.equal(dangerRes.state, "needs-person");
    assert.equal(mock.lastApprovalDecision.decision, "decline");
    assert.ok(store.listInbox({ unreadOnly: true }).some((i) => i.requiresUser === true));
    assert.ok(store.listAutonomyAudit(10).length >= 3);
  });

  it("executa Autopilot completo em 4 etapas e drena Autopilot enfileirado offline", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ag-ob-autopilot-"));
    const runtimeDir = join(dir, "runtime");
    const autoDir = join(dir, "automation");
    const mock = new MockOpenBotServer({
      automationDir: autoDir,
      agents: [
        {
          id: "host-1",
          name: "OpenBot Principal",
          provider: "opencode",
          model: "gpt-4.1",
          reasoningEffort: "medium",
          localScripts: true,
          routines: [],
        },
      ],
      onMessage(_agent, text) {
        if (text.includes("ETAPA 3: REVISAO")) {
          return { answer: "Codigo limpo, baixo consumo e seguro. [APROVADO]" };
        }
        if (text.includes("ETAPA 4: RESUMO")) {
          return { answer: "- Modulo criado\n- Revisado e aprovado\n- Pronto para uso" };
        }
        return { answer: "Plano e implementacao concluidos." };
      },
    });
    await mock.start();

    const store = new BridgeStore(join(dir, "bridge.db"));
    const client = new OpenBotClient({ automationDir: autoDir, appDataDir: dir });
    const orchestrator = new ConversationOrchestrator({
      client,
      store,
      optimizer: new BridgeOptimizer(store),
    });
    const autopilot = new AutopilotEngine({ orchestrator, client, store });

    const run = await autopilot.runGoal({
      goal: "Criar monitor de estudo em Node",
      pollMs: 20,
    });
    assert.equal(run.state, "completed");
    assert.equal(run.stages.length, 4);
    assert.ok(run.digest.includes("Modulo criado"));

    // Test offline autopilot queueing + daemon drain
    store.close();
    mock.goOffline();

    const worker = await startBridgeWorker({
      port: 0,
      runtimeDir,
      automationDir: autoDir,
      appDataDir: dir,
      activePollMs: 100,
      idlePollMs: 200,
    });

    cleanup.push(async () => {
      await worker.shutdown().catch(() => {});
      await mock.stop();
      rmSync(dir, { recursive: true, force: true });
    });

    const queued = await fetch(`${worker.url}/v1/autopilot`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${worker.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ goal: "Tarefa offline autonoma" }),
    }).then((r) => r.json());
    assert.equal(queued.state, "queued_offline");

    mock.goOnline();
    await worker.processQueueTick();

    const queueState = await fetch(`${worker.url}/v1/queue`, {
      headers: { authorization: `Bearer ${worker.token}` },
    }).then((r) => r.json());
    const completed = queueState.tasks.find((t) => t.id === queued.taskId);
    assert.equal(completed.status, "completed");
    assert.equal(completed.result.state, "completed");
  });
});
