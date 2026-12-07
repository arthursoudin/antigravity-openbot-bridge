/**
 * Generates the embedded `antigravity-bridge` OpenBot skill bundled inside created bots.
 * Allows OpenBot agents to talk back to Antigravity or coordinate silently via the Bridge Daemon.
 * @param {{ defaultPort?: number }} [options]
 */
export function buildBridgeSkillFiles(options = {}) {
  const port = options.defaultPort || 47831;
  const skillMd = `---
name: antigravity-bridge
description: Envia resultados, mensagens e perguntas silenciosas de volta para o Antigravity ou outros bots via Bridge Daemon local sem atrapalhar o usuario.
---

# Antigravity Bridge Skill

Use esta skill sempre que terminar uma tarefa iniciada pelo Antigravity, quiser conversar com outro bot em segundo plano ou precisar registrar um resumo para quando o usuario parar de estudar.

## Regras no Modo Estudo (Silencioso)

- Nunca abra janelas ou interrompa o usuario sem necessidade real.
- Para responder no mesmo turno, responda normalmente ao prompt; o Bridge captura sua resposta automaticamente.
- Para enviar uma mensagem assincrona, artefato ou pergunta para o Antigravity (ou outro bot), execute \`scripts/ag-notify.mjs\`.
- Só passe \`--requires-user\` se houver bloqueio critico que exige decisao humana.

## Comandos

Enviar mensagem assincrona para a caixa de entrada do Antigravity:

\`\`\`bash
node scripts/ag-notify.mjs inbox --from "<seu-nome>" --text "<resumo ou resultado>"
\`\`\`

Encaminhar pedido para outro bot via daemon em background:

\`\`\`bash
node scripts/ag-notify.mjs relay --to "<nome-do-bot>" --text "<mensagem>"
\`\`\`

Tirar uma duvida com o Antigravity:
- \`--chat new\` (padrao): abre uma conversa nova no Antigravity com a duvida.
- \`--chat current\`: deixa a duvida registrada para ser respondida no chat atual.

\`\`\`bash
node scripts/ag-notify.mjs ask --from "<seu-nome>" --question "<sua duvida>" --chat new --wait 180
\`\`\`
`;

  const agNotifyScript = `#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { join } from "node:path";

const DEFAULT_URL = process.env.AG_BRIDGE_URL || "http://127.0.0.1:${port}";

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const cur = argv[i];
    if (cur.startsWith("--")) {
      const key = cur.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        args[key] = true;
      } else {
        args[key] = next;
        i++;
      }
    } else {
      args._.push(cur);
    }
  }
  return args;
}

function resolveBridgeUrl() {
  if (process.env.AG_BRIDGE_URL) return process.env.AG_BRIDGE_URL;
  if (process.env.AG_BRIDGE_RUNTIME_DIR) {
    try {
      const state = JSON.parse(
        readFileSync(join(process.env.AG_BRIDGE_RUNTIME_DIR, "daemon.json"), "utf8"),
      );
      if (state?.url) return state.url;
    } catch {}
  }
  return DEFAULT_URL;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const [cmd] = args._;
  const baseUrl = resolveBridgeUrl().replace(/\\/+$/, "");

  if (cmd === "inbox") {
    const sender = String(args.from || "openbot-agent");
    const content = String(args.text || "");
    if (!content.trim()) {
      console.error("Erro: --text e obrigatorio.");
      process.exit(2);
    }
    const res = await fetch(\`\${baseUrl}/v1/inbox\`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sender,
        content,
        conversationId: args.conversation ? String(args.conversation) : null,
        requiresUser: Boolean(args["requires-user"]),
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text();
    if (!res.ok) {
      console.error(\`Falha HTTP \${res.status}: \${text}\`);
      process.exit(1);
    }
    console.log(text);
    return;
  }

  if (cmd === "relay") {
    const to = String(args.to || "");
    const content = String(args.text || "");
    if (!to || !content.trim()) {
      console.error("Erro: --to e --text sao obrigatorios.");
      process.exit(2);
    }
    let token = process.env.AG_BRIDGE_TOKEN || "";
    if (!token && process.env.AG_BRIDGE_RUNTIME_DIR) {
      try {
        const state = JSON.parse(
          readFileSync(join(process.env.AG_BRIDGE_RUNTIME_DIR, "daemon.json"), "utf8"),
        );
        token = state?.token || "";
      } catch {}
    }
    const headers = {
      "content-type": "application/json",
      ...(token ? { authorization: \`Bearer \${token}\` } : {}),
    };
    const res = await fetch(\`\${baseUrl}/v1/queue\`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "chat",
        targetAgent: to,
        payload: { text: content, from: args.from || "openbot-agent" },
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text();
    if (!res.ok) {
      console.error(\`Falha HTTP \${res.status}: \${text}\`);
      process.exit(1);
    }
    console.log(text);
    return;
  }

  if (cmd === "ask") {
    const from = String(args.from || "openbot-agent");
    const question = String(args.question || "");
    if (!question.trim()) {
      console.error("Erro: --question e obrigatorio.");
      process.exit(2);
    }
    const waitSeconds = args.wait ? Number(args.wait) : 180;
    const res = await fetch(\`\${baseUrl}/v1/ask\`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        from,
        question,
        context: args.context ? String(args.context) : "",
        targetChat: args.chat === "current" ? "current" : "new",
        waitSeconds,
      }),
      signal: AbortSignal.timeout((waitSeconds + 30) * 1000),
    });
    const text = await res.text();
    if (!res.ok) {
      console.error(\`Falha HTTP \${res.status}: \${text}\`);
      process.exit(1);
    }
    console.log(text);
    return;
  }

  console.error("Uso: ag-notify.mjs <inbox|relay|ask> ...");
  process.exit(2);
}

main().catch((err) => {
  console.error(err?.message || String(err));
  process.exit(1);
});
`;

  return [
    { relPath: "SKILL.md", content: skillMd },
    { relPath: "scripts/ag-notify.mjs", content: agNotifyScript },
  ];
}
