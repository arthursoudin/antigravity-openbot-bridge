import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { buildOpenBotImportZip, createCustomBotSpec } from "../src/bots/creator.mjs";
import { buildStudyTeamPresets } from "../src/bots/presets.mjs";
import { inspectZipBuffer } from "../src/bots/zip-writer.mjs";

const tempDirs = [];
function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "ag-ob-creator-"));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

describe("Bot Creation Engine (openbot-agent-import v1)", () => {
  it("empacota o time completo de 3 bots com ZIP valido, CRC32 integro e skill antigravity-bridge", () => {
    const dir = makeTempDir();
    const outZip = join(dir, "team.zip");
    const result = buildOpenBotImportZip({
      agents: buildStudyTeamPresets(),
      outputPath: outZip,
    });

    assert.equal(result.agents.length, 3);
    const buf = readFileSync(outZip);
    const files = inspectZipBuffer(buf);

    assert.ok(files.has("openbot-import.json"), "Manifesto na raiz do zip");
    const manifest = JSON.parse(files.get("openbot-import.json").toString("utf8"));
    assert.equal(manifest.format, "openbot-agent-import");
    assert.equal(manifest.version, 1);
    assert.equal(manifest.source.app, "hermes-agent");
    assert.equal(manifest.agents.length, 3);

    for (const agent of manifest.agents) {
      assert.ok(agent.key.length <= 64);
      assert.ok(agent.description.length <= 2000);
      assert.ok(agent.skills.includes(`agents/${agent.key}/skills/antigravity-bridge`));
      assert.ok(files.has(`agents/${agent.key}/skills/antigravity-bridge/SKILL.md`));
      assert.ok(files.has(`agents/${agent.key}/skills/antigravity-bridge/scripts/ag-notify.mjs`));
    }
  });

  it("divide personas > 2000 caracteres para files/SOUL.md e valida limites de memoria", () => {
    const dir = makeTempDir();
    const outZip = join(dir, "long-persona.zip");
    const longPersona = "A".repeat(2600);
    const longMemory = "M".repeat(950);

    const spec = createCustomBotSpec({
      name: "Bot Especialista!",
      persona: longPersona,
      memories: [longMemory],
      routines: [
        {
          name: "Check periodico",
          instruction: "Checar fila",
          schedule: { kind: "interval", amount: 10, unit: "minutes" },
        },
      ],
    });

    buildOpenBotImportZip({ agents: [spec], outputPath: outZip });
    const files = inspectZipBuffer(readFileSync(outZip));
    const manifest = JSON.parse(files.get("openbot-import.json").toString("utf8"));
    const a = manifest.agents[0];

    assert.equal(a.key, "bot-especialista");
    assert.ok(a.description.length <= 2000);
    assert.ok(a.description.endsWith("Read imported/SOUL.md before your first task."));
    assert.equal(a.files, `agents/${a.key}/files`);
    assert.equal(files.get(`agents/${a.key}/files/SOUL.md`).toString("utf8"), longPersona);
    assert.equal(a.memories.length, 2);
    assert.ok(a.memories.every((m) => m.length <= 500));
  });

  it("rejeita rotinas abaixo de 3 minutos e possiveis segredos embutidos", () => {
    const dir = makeTempDir();
    assert.throws(() =>
      createCustomBotSpec({
        name: "Bot Rapido Demais",
        persona: "Teste",
        routines: [
          {
            name: "Spam",
            instruction: "Rodar",
            schedule: { kind: "interval", amount: 1, unit: "minutes" },
          },
        ],
      }),
    );

    const secretBot = createCustomBotSpec({
      name: "Bot Com Segredo",
      persona: "Persona segura",
      extraFiles: [{ relPath: ".env.local", content: "SECRET=123" }],
    });

    assert.throws(() =>
      buildOpenBotImportZip({
        agents: [secretBot],
        outputPath: join(dir, "bad.zip"),
      }),
    );
  });
});
