import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { BridgeStore } from "../src/bus/store.mjs";
import { ConversationOrchestrator } from "../src/conversation/orchestrator.mjs";
import { OpenBotClient } from "../src/openbot/client.mjs";
import {
  applyEcoProcessPriority,
  BridgeOptimizer,
} from "../src/optimization/optimizer.mjs";
import { MockOpenBotServer } from "./mock-openbot-server.mjs";

const cleanup = [];
after(async () => {
  for (const fn of cleanup) await fn();
});

describe("Optimization Engine", () => {
  it("aplica cache TTL, reserva interativa de rate-limit, batching e classificacao de esforco", () => {
    const dir = mkdtempSync(join(tmpdir(), "ag-ob-opt-"));
    const store = new BridgeStore(join(dir, "bridge.db"));
    cleanup.push(async () => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const optimizer = new BridgeOptimizer(store, {
      maxRunsPerHour: 5,
      interactiveReserve: 2,
      maxContextTokens: 50,
    });

    // 1. Eco priority check
    const eco = applyEcoProcessPriority(process.pid);
    assert.equal(typeof eco.applied, "boolean");

    // 2. Effort classification
    assert.equal(optimizer.classifyTaskEffort("oi"), "low");
    assert.equal(
      optimizer.classifyTaskEffort("Analise a arquitetura e otimize a seguranca"),
      "high",
    );

    // 3. Cache TTL hit/miss
    optimizer.storeCache("agent-1", "  Qual   o status? ", "Tudo certo", 5000, 1000);
    assert.equal(optimizer.lookupCache("agent-1", "Qual o status?", 2000)?.answer, "Tudo certo");
    assert.equal(optimizer.lookupCache("agent-1", "Qual o status?", 7000), null);

    // 4. Rate budget with interactive reserve (5 max - 2 reserve = 3 background slots)
    optimizer.consumeRateSlot("agent-1", 1000);
    optimizer.consumeRateSlot("agent-1", 2000);
    optimizer.consumeRateSlot("agent-1", 3000);

    const bgBudget = optimizer.checkRateBudget("agent-1", { isBackground: true, now: 4000 });
    assert.equal(bgBudget.allowed, false);
    assert.equal(bgBudget.remaining, 0);

    const liveBudget = optimizer.checkRateBudget("agent-1", { isBackground: false, now: 4000 });
    assert.equal(liveBudget.allowed, true);
    assert.equal(liveBudget.remaining, 2);

    // 5. Batch coalescing
    const t1 = store.enqueueTask({
      kind: "chat",
      targetAgent: "agent-1",
      payload: { text: "Tarefa A", conversationId: "c1" },
    });
    const t2 = store.enqueueTask({
      kind: "chat",
      targetAgent: "agent-1",
      payload: { text: "Tarefa B", conversationId: "c1" },
    });
    const batches = optimizer.coalesceQueuedTasks([t1, t2]);
    assert.equal(batches.length, 1);
    assert.equal(batches[0].type, "batch");
    assert.ok(batches[0].combinedText.includes("1. Tarefa A"));
    assert.ok(batches[0].combinedText.includes("2. Tarefa B"));
  });

  it("compacta contexto e chama OpenBot /context/clear quando ultrapassa maxContextTokens", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ag-ob-compact-"));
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
    const optimizer = new BridgeOptimizer(store, { maxContextTokens: 40 });
    const orchestrator = new ConversationOrchestrator({ client, store, optimizer });

    const r1 = await orchestrator.chatWithBot(
      "Arquiteto Co-Dev",
      "X".repeat(240),
      { pollMs: 20, useCache: false },
    );
    assert.equal(r1.state, "completed");

    const r2 = await orchestrator.chatWithBot(
      "Arquiteto Co-Dev",
      "Continuar com base no resumo",
      { conversationId: r1.conversationId, pollMs: 20, useCache: false },
    );
    assert.equal(r2.compacted, true);
    assert.ok(mock.clearedContexts.includes("agent-arch"));
  });
});
