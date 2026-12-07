import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { getDaemonStatus, startDaemon, stopDaemon } from "../src/daemon/manager.mjs";
import { MockOpenBotServer } from "./mock-openbot-server.mjs";

const cleanup = [];
after(async () => {
  for (const fn of cleanup) await fn();
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe("Background Daemon & MCP Stdio Server", () => {
  it("inicia daemon silencioso, enfileira offline, drena lote quando OpenBot fica online e recebe inbox", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ag-ob-daemon-"));
    const runtimeDir = join(dir, "runtime");
    const autoDir = join(dir, "automation");
    const mock = new MockOpenBotServer({ automationDir: autoDir });
    await mock.start();
    mock.goOffline(); // Start with OpenBot offline

    cleanup.push(async () => {
      await stopDaemon({ runtimeDir }).catch(() => {});
      await mock.stop();
      rmSync(dir, { recursive: true, force: true });
    });

    const started = await startDaemon({
      studyMode: true,
      port: 0,
      runtimeDir,
      automationDir: autoDir,
    });
    assert.equal(started.running, true);
    assert.equal(started.health.studyMode, true);

    // Send 2 chat requests while OpenBot is offline -> should queue cleanly
    const r1 = await fetch(`${started.url}/v1/chat`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${started.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ agent: "Arquiteto Co-Dev", text: "Passo offline 1" }),
    }).then((r) => r.json());
    assert.equal(r1.state, "queued_offline");

    const r2 = await fetch(`${started.url}/v1/chat`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${started.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        agent: "Arquiteto Co-Dev",
        text: "Passo offline 2",
        conversationId: r1.conversationId,
      }),
    }).then((r) => r.json());
    assert.equal(r2.state, "queued_offline");

    // OpenBot skill posts back to daemon inbox
    const inboxRes = await fetch(`${started.url}/v1/inbox`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sender: "Revisor e Otimizador",
        content: "Analise concluida em segundo plano.",
        requiresUser: false,
      }),
    });
    assert.equal(inboxRes.status, 201);

    // Bring OpenBot online and wait for background daemon loop (15s idle poll max, or nudge via queue)
    mock.goOnline();
    // Trigger immediate tick by posting a low-cost queue nudge or waiting for next poll
    let completed = false;
    for (let i = 0; i < 40; i++) {
      const q = await fetch(`${started.url}/v1/queue`, {
        headers: { authorization: `Bearer ${started.token}` },
      }).then((r) => r.json());
      const done = q.tasks.filter((t) => t.status === "completed");
      if (done.length >= 2) {
        completed = true;
        break;
      }
      await sleep(450);
    }
    assert.equal(completed, true, "Daemon drenou a fila offline apos OpenBot ficar online");

    const stopped = await stopDaemon({ runtimeDir });
    assert.equal(stopped.stopped, true);
    const afterStatus = await getDaemonStatus({ runtimeDir });
    assert.equal(afterStatus.running, false);
  });

  it("responde initialize, tools/list e tools/call via servidor MCP stdio", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ag-ob-mcp-"));
    const runtimeDir = join(dir, "runtime");
    const autoDir = join(dir, "automation");
    const mock = new MockOpenBotServer({ automationDir: autoDir });
    await mock.start();

    cleanup.push(async () => {
      await mock.stop();
      rmSync(dir, { recursive: true, force: true });
    });

    const mcpPath = resolve("src/mcp/server.mjs");
    const child = spawn(process.execPath, [mcpPath], {
      windowsHide: true,
      env: {
        ...process.env,
        AG_BRIDGE_RUNTIME_DIR: runtimeDir,
        OPENBOT_AUTOMATION_DIR: autoDir,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const responses = [];
    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() || "";
      for (const line of lines) {
        if (line.trim()) responses.push(JSON.parse(line));
      }
    });

    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "openbot_list_agents", arguments: {} },
      }) + "\n",
    );

    for (let i = 0; i < 40 && responses.length < 3; i++) {
      await sleep(100);
    }

    child.stdin.end();
    await new Promise((resolveExit) => child.once("exit", resolveExit));

    assert.equal(responses.length, 3);
    assert.equal(responses[0].result.serverInfo.name, "antigravity-openbot-bridge");
    assert.ok(responses[1].result.tools.some((t) => t.name === "openbot_chat"));
    const listPayload = JSON.parse(responses[2].result.content[0].text);
    assert.equal(listPayload.agents.length, 2);
  });
});
