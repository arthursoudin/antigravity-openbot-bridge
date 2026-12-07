import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveBridgeConfig } from "../config.mjs";

export class AntigravityError extends Error {
  /** @param {string} message @param {string} [code] */
  constructor(message, code = "ANTIGRAVITY_ERROR") {
    super(message);
    this.name = "AntigravityError";
    this.code = code;
  }
}

/** Path of the local (gitignored) link file holding the Antigravity server address. */
export function antigravityLinkPath(runtimeDir = resolveBridgeConfig().runtimeDir) {
  return join(runtimeDir, "antigravity.json");
}

/**
 * Save the Antigravity ConversationService address + CSRF token (taken from the documented
 * ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN env vars) so the daemon can open conversations.
 * @param {{ runtimeDir?: string, env?: NodeJS.ProcessEnv, model?: string, projectId?: string }} [options]
 */
export function linkAntigravityFromEnv(options = {}) {
  const env = options.env || process.env;
  const address = env.ANTIGRAVITY_LS_ADDRESS;
  const csrfToken = env.ANTIGRAVITY_CSRF_TOKEN;
  if (!address || !csrfToken) {
    throw new AntigravityError(
      "ANTIGRAVITY_LS_ADDRESS/ANTIGRAVITY_CSRF_TOKEN nao encontrados. Rode este comando a partir de um terminal do Antigravity.",
      "NOT_IN_ANTIGRAVITY",
    );
  }
  const projectId =
    options.projectId ??
    (env.ANTIGRAVITY_PROJECT_ID && env.ANTIGRAVITY_PROJECT_ID !== "outside-of-project"
      ? env.ANTIGRAVITY_PROJECT_ID
      : undefined);
  const link = {
    address,
    csrfToken,
    ...(projectId ? { projectId } : {}),
    ...(options.model ? { model: options.model } : {}),
    linkedFromConversation: env.ANTIGRAVITY_CONVERSATION_ID || null,
    linkedAt: new Date().toISOString(),
  };
  const path = antigravityLinkPath(options.runtimeDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(link, null, 2), "utf8");
  return { path, address, projectId: projectId || null, model: options.model || null };
}

/**
 * Minimal client for Antigravity's local ConversationService (Connect HTTP+JSON).
 */
export class AntigravityClient {
  /** @param {{ runtimeDir?: string, link?: { address: string, csrfToken: string, projectId?: string, model?: string } }} [options] */
  constructor(options = {}) {
    this.runtimeDir = options.runtimeDir || resolveBridgeConfig().runtimeDir;
    this.staticLink = options.link || null;
  }

  readLink() {
    if (this.staticLink) return this.staticLink;
    const path = antigravityLinkPath(this.runtimeDir);
    if (!existsSync(path)) {
      throw new AntigravityError(
        "Antigravity nao esta vinculado. Rode 'ag-openbot antigravity link' em um terminal do Antigravity.",
        "NOT_LINKED",
      );
    }
    try {
      return JSON.parse(readFileSync(path, "utf8"));
    } catch {
      throw new AntigravityError("Arquivo de vinculo do Antigravity invalido.", "NOT_LINKED");
    }
  }

  isLinked() {
    try {
      this.readLink();
      return true;
    } catch {
      return false;
    }
  }

  /** @param {string} method @param {unknown} body */
  async call(method, body) {
    const link = this.readLink();
    const base = link.address.startsWith("http") ? link.address : `http://${link.address}`;
    let res;
    try {
      res = await fetch(`${base}/product.v1.ConversationService/${method}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "connect-protocol-version": "1",
          "x-antigravity-csrf-token": link.csrfToken,
        },
        body: JSON.stringify(body ?? {}),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new AntigravityError(
        `Antigravity nao respondeu em ${base}: ${err instanceof Error ? err.message : String(err)}`,
        "UNREACHABLE",
      );
    }
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {}
    if (!res.ok) {
      const code = res.status === 401 || res.status === 403 ? "UNAUTHORIZED" : "API_ERROR";
      throw new AntigravityError(
        `Antigravity ${method} falhou (HTTP ${res.status}): ${data?.message || text.slice(0, 200)}`,
        code,
      );
    }
    return data;
  }

  /**
   * Open a new Antigravity conversation with an initial prompt.
   * @param {{ title: string, prompt: string, tags?: string[] }} input
   */
  async createConversation(input) {
    const link = this.readLink();
    const res = await this.call("CreateConversation", {
      title: input.title,
      tags: input.tags || ["openbot-bridge"],
      ...(link.model ? { model: link.model } : {}),
      ...(link.projectId ? { projectId: link.projectId } : {}),
      prompt: [{ text: input.prompt }],
    });
    return res?.conversation || null;
  }

  /** @param {string} conversationId */
  async getConversation(conversationId) {
    return await this.call("GetConversation", { conversationId });
  }

  async ping() {
    await this.call("ListConversations", { pageSize: 1 });
    return true;
  }
}
