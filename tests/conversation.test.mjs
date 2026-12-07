import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { BridgeStore } from "../src/bus/store.mjs";
import { ConversationOrchestrator } from "../src/conversation/orchestrator.mjs";
import { OpenBotClient } from "../src/openbot/client.mjs";
import { BridgeOptimizer } from "../src/optimization/optimizer.mjs";
import { MockOpenBotServer } from "./mock-openbot-server.mjs";

const cleanup = [];
after(async () => {
  for (const fn of cleanup) await fn();
});

describe("Conversation Orchestrator & OpenBotClient", () => {
  it("conversa com OpenBot, executa rotina, recupera de restart/rotacao de token e grava historico", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ag-ob-conv-"));
    const autoDir = join(dir, "automation");
    const mock = new MockOpenBotServer({ automationDir: autoDir });
    await mock.start();

    const store = new BridgeStore(join(dir, "bridge.db"));
    cleanup.push(async () => {
      store.close();
      await mock.stop();
      rmSync(dir, { recursive: true, force: true });
    });

    const client = new OpenBotClient({ automationDir: autoDir, appDataDir: dir });
    const optimizer = new BridgeOptimizer(store);
    const orchestrator = new ConversationOrchestrator({ client, store, optimizer });

    const agents = await client.listAgents();
    assert.equal(agents.length, 2);

    const chat1 = await orchestrator.chatWithBot("Arquiteto Co-Dev", "Crie a estrutura inicial", {
      pollMs: 20,
    });
    assert.equal(chat1.state, "completed");
    assert.ok(chat1.answer.includes("Arquiteto Co-Dev"));

    // Simulate OpenBot restarting on a new port + new bearer token
    await mock.simulateRestart();
    const chat2 = await orchestrator.chatWithBot("Arquiteto Co-Dev", "Segunda mensagem pos-restart", {
      conversationId: chat1.conversationId,
      pollMs: 20,
    });
    assert.equal(chat2.state, "completed");

    const routineRes = await client.runRoutine("Arquiteto Co-Dev", "Sincronizacao silenciosa", {
      payload: "ping-study",
      wait: true,
      pollMs: 20,
    });
    assert.equal(routineRes.status, "completed");
    assert.ok(routineRes.answer.includes("ping-study"));

    const msgs = store.listMessages(chat1.conversationId);
    assert.equal(msgs.length, 4);
  });

  it("executa dialogo multi-bot com consenso [CONCLUIDO] e registra needs-person silenciosamente", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ag-ob-dlg-"));
    const autoDir = join(dir, "automation");
    const mock = new MockOpenBotServer({
      automationDir: autoDir,
      onMessage(agent, text, count) {
        if (agent.id === "agent-qa") {
          return { answer: "Arquitetura revisada e sem gargalos. [CONCLUIDO]" };
        }
        return { answer: `Proposta modular v${count} baseada em: ${text.slice(0, 30)}` };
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

    const dlg = await orchestrator.runBotDialogue({
      agents: ["Arquiteto Co-Dev", "Revisor e Otimizador"],
      topic: "Bridge em background",
      rounds: 3,
      pollMs: 20,
    });

    assert.equal(dlg.stoppedReason, "consensus");
    assert.equal(dlg.turns.length, 2);

    // Also test Study-Mode non-blocking needs-person handling under manual policy
    mock.onMessage = () => ({ needsPerson: true });
    const blocked = await orchestrator.chatWithBot("Arquiteto Co-Dev", "Perguntar ao usuario", {
      pollMs: 20,
      autonomyPolicy: "manual",
    });
    assert.equal(blocked.state, "needs-person");
    const inbox = store.listInbox({ unreadOnly: true });
    assert.ok(inbox.some((item) => item.requiresUser === true));
  });
});
