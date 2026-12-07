import { resolve } from "node:path";
import { buildBridgeSkillFiles } from "./bridge-skill-template.mjs";
import { writeZipAtomically } from "./zip-writer.mjs";

const KEY_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const FORBIDDEN_FILENAME_PATTERNS = [
  /(^|\/)\.env(\.|$)/i,
  /private.*key/i,
  /\.(zip|tar|gz|7z|rar)$/i,
];
const SECRET_CONTENT_PATTERNS = [
  /\bghp_[A-Za-z0-9]{20,}\b/,
  /\bsk-[A-Za-z0-9]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
];

/**
 * Derive a valid OpenBot import key from an arbitrary name or key string.
 * @param {string} raw
 */
export function slugifyBotKey(raw) {
  const cleaned = String(raw || "bot")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
  return cleaned || "custom-bot";
}

/**
 * Split long memory strings into chunks <= 500 chars and cap at 64 entries.
 * @param {string[]} memories
 * @returns {string[]}
 */
export function normalizeMemories(memories = []) {
  const out = [];
  for (const raw of memories) {
    const text = String(raw || "").trim();
    if (!text) continue;
    if (text.length <= 500) {
      out.push(text);
    } else {
      for (let i = 0; i < text.length; i += 490) {
        out.push(text.slice(i, i + 490));
        if (out.length >= 64) break;
      }
    }
    if (out.length >= 64) break;
  }
  return out.slice(0, 64);
}

/**
 * Validate routine schedule according to OpenBot import rules (>= 3 minutes minimum).
 * @param {{ name: string, instruction: string, active?: boolean, timezone?: string, schedule: any }} routine
 */
function normalizeRoutine(routine, defaultTimezone = "America/Sao_Paulo") {
  if (!routine || !routine.name || !routine.instruction || !routine.schedule) {
    throw new Error("Rotina inválida: name, instruction e schedule são obrigatórios.");
  }
  const schedule = routine.schedule;
  if (schedule.kind === "interval") {
    const amount = Number(schedule.amount);
    const unit = schedule.unit;
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error(`Intervalo inválido na rotina "${routine.name}".`);
    }
    const mins =
      unit === "minutes"
        ? amount
        : unit === "hours"
          ? amount * 60
          : unit === "days"
            ? amount * 1440
            : 0;
    if (mins < 3) {
      throw new Error(
        `Rotina "${routine.name}" viola o mínimo de 3 minutos do OpenBot.`,
      );
    }
  } else if (schedule.kind === "custom") {
    if (!schedule.expression || typeof schedule.expression !== "string") {
      throw new Error(`Expressão cron ausente na rotina "${routine.name}".`);
    }
  } else {
    throw new Error(`Tipo de agendamento inválido em "${routine.name}".`);
  }

  return {
    name: String(routine.name).slice(0, 80),
    instruction: String(routine.instruction),
    active: routine.active !== false,
    timezone: routine.timezone || defaultTimezone,
    schedule,
  };
}

/**
 * Scan any generated path/content for secrets or disallowed files before packing.
 * @param {string} path
 * @param {string} content
 */
function assertSafeBundleEntry(path, content) {
  for (const rx of FORBIDDEN_FILENAME_PATTERNS) {
    if (rx.test(path)) {
      throw new Error(`Arquivo proibido no pacote OpenBot: ${path}`);
    }
  }
  for (const rx of SECRET_CONTENT_PATTERNS) {
    if (rx.test(content)) {
      throw new Error(`Possível segredo detectado em ${path}; remova antes de empacotar.`);
    }
  }
}

/**
 * Create a validated bot specification ready for `buildOpenBotImportZip`.
 * @param {{
 *   key?: string,
 *   name: string,
 *   title?: string,
 *   persona: string,
 *   memories?: string[],
 *   routines?: Array<any>,
 *   extraSkills?: Array<{ name: string, files: Array<{ relPath: string, content: string }> }>,
 *   extraFiles?: Array<{ relPath: string, content: string }>,
 * }} input
 */
export function createCustomBotSpec(input) {
  if (!input?.name || !String(input.name).trim()) {
    throw new Error("Nome do bot é obrigatório.");
  }
  if (!input?.persona || !String(input.persona).trim()) {
    throw new Error("Persona/descrição do bot é obrigatória.");
  }

  const key = slugifyBotKey(input.key || input.name);
  if (!KEY_PATTERN.test(key)) {
    throw new Error(`Chave inválida para bot: "${key}"`);
  }

  return {
    key,
    name: String(input.name).trim().slice(0, 80),
    title: String(input.title || "").trim().slice(0, 120),
    persona: String(input.persona).trim(),
    memories: normalizeMemories(input.memories || []),
    routines: (input.routines || [])
      .slice(0, 64)
      .map((r) => normalizeRoutine(r)),
    extraSkills: input.extraSkills || [],
    extraFiles: input.extraFiles || [],
  };
}

/**
 * Build a strict `openbot-agent-import` v1 `.zip` bundle importable at:
 * OpenBot -> Server settings -> Import -> Hermes Agent.
 *
 * @param {{
 *   agents: Array<ReturnType<typeof createCustomBotSpec>>,
 *   outputPath: string,
 *   bridgePort?: number,
 * }} options
 */
export function buildOpenBotImportZip(options) {
  const { agents, outputPath, bridgePort } = options;
  if (!Array.isArray(agents) || agents.length === 0) {
    throw new Error("Informe pelo menos 1 agente para criar o pacote OpenBot.");
  }

  const seenKeys = new Set();
  const entries = [];
  const manifestAgents = [];

  for (const rawSpec of agents) {
    const spec = createCustomBotSpec(rawSpec);
    if (seenKeys.has(spec.key)) {
      throw new Error(`Chave duplicada no pacote: "${spec.key}".`);
    }
    seenKeys.add(spec.key);

    const agentPrefix = `agents/${spec.key}`;
    let description = spec.persona;
    let filesField = null;

    const filesList = [...spec.extraFiles];
    if (spec.persona.length > 2000) {
      filesList.unshift({ relPath: "SOUL.md", content: spec.persona });
      const suffix = " Read imported/SOUL.md before your first task.";
      const head = spec.persona.slice(0, 2000 - suffix.length).trimEnd();
      description = `${head}${suffix}`;
    }

    if (filesList.length > 0) {
      filesField = `${agentPrefix}/files`;
      for (const f of filesList) {
        const cleanRel = String(f.relPath).replace(/\\/g, "/").replace(/^\/+/, "");
        const fullPath = `${filesField}/${cleanRel}`;
        assertSafeBundleEntry(fullPath, f.content);
        entries.push({ name: fullPath, content: f.content });
      }
    }

    // Always bundle the antigravity-bridge skill so the bot can talk back asynchronously
    const skillDirs = [];
    const bridgeSkillPath = `${agentPrefix}/skills/antigravity-bridge`;
    skillDirs.push(bridgeSkillPath);
    for (const file of buildBridgeSkillFiles({ defaultPort: bridgePort })) {
      const fullPath = `${bridgeSkillPath}/${file.relPath}`;
      assertSafeBundleEntry(fullPath, file.content);
      entries.push({ name: fullPath, content: file.content });
    }

    for (const extra of spec.extraSkills) {
      const skillSlug = slugifyBotKey(extra.name);
      const skillPath = `${agentPrefix}/skills/${skillSlug}`;
      if (skillDirs.length >= 32) break;
      skillDirs.push(skillPath);
      for (const file of extra.files) {
        const cleanRel = String(file.relPath).replace(/\\/g, "/").replace(/^\/+/, "");
        const fullPath = `${skillPath}/${cleanRel}`;
        assertSafeBundleEntry(fullPath, file.content);
        entries.push({ name: fullPath, content: file.content });
      }
    }

    manifestAgents.push({
      key: spec.key,
      name: spec.name,
      title: spec.title,
      description,
      avatar: null,
      skills: skillDirs,
      routines: spec.routines,
      memories: spec.memories,
      files: filesField,
    });
  }

  const manifest = {
    format: "openbot-agent-import",
    version: 1,
    source: {
      app: "hermes-agent",
      exportedAt: new Date().toISOString(),
    },
    agents: manifestAgents,
  };

  entries.push({
    name: "openbot-import.json",
    content: JSON.stringify(manifest, null, 2),
  });

  const resolvedOut = resolve(outputPath);
  const written = writeZipAtomically(resolvedOut, entries);
  return {
    ...written,
    manifest,
    agents: manifestAgents.map((a) => ({ key: a.key, name: a.name })),
  };
}
