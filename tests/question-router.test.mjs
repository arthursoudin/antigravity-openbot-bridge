import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { AntigravityClient, linkAntigravityFromEnv } from "../src/antigravity/client.mjs";
import { QuestionRouter } from "../src/antigravity/question-router.mjs";
import { BridgeStore } from "../src/bus/store.mjs";
import { startBridgeWorker } from "../src/daemon/worker.mjs";
import { OpenBotClient } from "../src/openbot/client.mjs";
import { MockOpenBotServer } from "./mock-openbot-server.mjs";

const cleanup = [];
after(async () => {
  for (const fn of cleanup) await fn();
});

describe("OpenBot -> Antigravity QuestionRouter", () => {
  it("vincula Antigravity, abre conversa para duvida, deduplica, responde e entrega de volta", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ag-ob-q-"));
    const runtimeDir = join(dir, "runtime");
    const autoDir = join(dir, "automation");

    const mockOpenBot = new MockOpenBotServer({ automationDir: autoDir });
    await mockOpenBot.start();

    const createdConvs = [];
    const mockAgServer = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      if (req.headers["x-antigravity-csrf-token"] !== "csrf-test") {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "forbidden" }));
        return;
      }
      if (req.url?.endsWith("/CreateConversation")) {
        const conv = { id: `ag-conv-${createdConvs.length + 1}`, title: body.title, prompt: body.prompt };
        createdConvs.push(conv);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ conversation: conv }));
        return;
      }
      if (req.url?.endsWith("/ListConversations")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ conversations: createdConvs }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => mockAgServer.listen(0, "127.0.0.1", resolve));
    const agPort = mockAgServer.address().port;

    const store = new BridgeStore(join(runtimeDir, "bridge.db"));
    cleanup.push(async () => {
      store.close();
      await mockOpenBot.stop();
      await new Promise((r) => mockAgServer.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    });

    linkAntigravityFromEnv({
      runtimeDir,
      env: {
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${agPort}`,
        ANTIGRAVITY_CSRF_TOKEN: "csrf-test",
        ANTIGRAVITY_CONVERSATION_ID: "parent-1",
      },
    });

    const agClient = new AntigravityClient({ runtimeDir });
    const obClient = new OpenBotClient({ automationDir: autoDir, appDataDir: dir });
    const router = new QuestionRouter({ store, antigravity: agClient, openbot: obClient });

    const q1 = await router.ask({
      fromAgent: "Arquiteto Co-Dev",
      question: "Qual porta o daemon usa por padrao?",
      context: "Arquivo config.mjs",
    });
    assert.equal(q1.status, "forwarded");
    assert.equal(q1.antigravity_conversation_id, "ag-conv-1");
    assert.equal(createdConvs.length, 1);

    // Deduplication within 10 minutes
    const qDup = await router.ask({
      fromAgent: "Arquiteto Co-Dev",
      question: "  Qual porta o daemon usa por padrao? ",
    });
    assert.equal(qDup.deduplicated, true);
    assert.equal(qDup.id, q1.id);
    assert.equal(createdConvs.length, 1);

    // Antigravity replies and bot picks up via poll
    const answered = router.reply(q1.id, "Usa a porta 47831 por padrao.");
    assert.equal(answered.status, "answered");

    const picked = router.pickup(q1.id);
    assert.equal(picked.status, "delivered");
    assert.equal(picked.delivered_via, "poll");
  });

  it("expoe /v1/ask e /v1/answer no daemon e entrega resposta por mensagem se nao houver poll", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ag-ob-qhttp-"));
    const runtimeDir = join(dir, "runtime");
    const autoDir = join(dir, "automation");

    const mockOpenBot = new MockOpenBotServer({ automationDir: autoDir });
    await mockOpenBot.start();

    const worker = await startBridgeWorker({
      port: 0,
      runtimeDir,
      automationDir: autoDir,
      appDataDir: dir,
      activePollMs: 5000,
      idlePollMs: 5000,
    });

    cleanup.push(async () => {
      await worker.shutdown().catch(() => {});
      await mockOpenBot.stop();
      rmSync(dir, { recursive: true, force: true });
    });

    const askRes = await fetch(`${worker.url}/v1/ask`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        from: "Arquiteto Co-Dev",
        question: "Como testar offline?",
      }),
    }).then((r) => r.json());

    assert.ok(askRes.id.startsWith("q-"));
    assert.equal(askRes.status, "waiting_antigravity");

    const ansRes = await fetch(`${worker.url}/v1/answer`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${worker.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        id: askRes.id,
        answer: "Use MockOpenBotServer.",
      }),
    }).then((r) => r.json());
    assert.equal(ansRes.status, "answered");

    // Simulate grace period elapsed -> tick delivers via OpenBot sendMessage
    await worker.questions.tick(Date.now() + 20_000);
    const afterTick = await fetch(`${worker.url}/v1/ask/${askRes.id}`).then((r) => r.json());
    assert.equal(afterTick.status, "delivered");
  });

  it("suporta targetChat=current sem abrir conversa nova no Antigravity", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ag-ob-qcur-"));
    const runtimeDir = join(dir, "runtime");
    const autoDir = join(dir, "automation");

    const mockOpenBot = new MockOpenBotServer({ automationDir: autoDir });
    await mockOpenBot.start();

    const store = new BridgeStore(join(runtimeDir, "bridge.db"));
    let createCalls = 0;
    const agClient = new AntigravityClient({
      runtimeDir,
      link: { address: "127.0.0.1:1", csrfToken: "x" },
    });
    agClient.createConversation = async () => {
      createCalls++;
      return { id: "should-not-happen" };
    };

    cleanup.push(async () => {
      store.close();
      await mockOpenBot.stop();
      rmSync(dir, { recursive: true, force: true });
    });

    const obClient = new OpenBotClient({ automationDir: autoDir, appDataDir: dir });
    const router = new QuestionRouter({ store, antigravity: agClient, openbot: obClient });

    const q = await router.ask({
      fromAgent: "Revisor e Otimizador",
      question: "Posso otimizar este arquivo agora?",
      targetChat: "current",
    });

    assert.equal(q.target_chat, "current");
    assert.equal(q.status, "waiting_current_chat");
    assert.equal(createCalls, 0);
    assert.ok(store.listInbox({ unreadOnly: true }).some((i) => i.metadata?.questionId === q.id));

    const answered = router.reply(q.id, "Sim, pode otimizar.");
    assert.equal(answered.status, "answered");
  });
});
