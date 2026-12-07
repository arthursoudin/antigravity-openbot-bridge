import { createHash } from "node:crypto";
import os from "node:os";

const HOUR_MS = 3_600_000;

/**
 * Normalize prompt text for deterministic cache keys.
 * @param {string} text
 */
export function normalizePrompt(text) {
  return String(text || "")
    .trim()
    .replace(/\s+/g, " ");
}

/**
 * Estimate token count conservatively (1 token ~= 4 chars).
 * @param {string} text
 */
export function estimateTokens(text) {
  return Math.ceil(String(text || "").length / 4);
}

/**
 * Apply BelowNormal OS process priority so background work never starves study apps.
 * @param {number} [pid]
 * @returns {{ applied: boolean, priority: string }}
 */
export function applyEcoProcessPriority(pid = process.pid) {
  try {
    const belowNormal = os.constants?.priority?.PRIORITY_BELOW_NORMAL ?? 10;
    os.setPriority(pid, belowNormal);
    return { applied: true, priority: "BelowNormal" };
  } catch {
    return { applied: false, priority: "Normal" };
  }
}

/**
 * Read current lightweight CPU/RAM telemetry for this process.
 */
export function getResourceTelemetry() {
  const mem = process.memoryUsage();
  let priorityLabel = "Normal";
  try {
    const p = os.getPriority(process.pid);
    const below = os.constants?.priority?.PRIORITY_BELOW_NORMAL ?? 10;
    const low = os.constants?.priority?.PRIORITY_LOW ?? 19;
    if (p === low) priorityLabel = "Idle";
    else if (p === below) priorityLabel = "BelowNormal";
    else if (p > 0) priorityLabel = `Reduced(${p})`;
  } catch {
    priorityLabel = "Unknown";
  }

  return {
    pid: process.pid,
    priority: priorityLabel,
    rssMb: Number((mem.rss / (1024 * 1024)).toFixed(2)),
    heapUsedMb: Number((mem.heapUsed / (1024 * 1024)).toFixed(2)),
    uptimeSec: Math.floor(process.uptime()),
  };
}

/**
 * Optimization engine:
 * - Sliding-window rate-limit budgeter (30/hr OpenBot cap with interactive reserve)
 * - Background prompt batching / coalescing
 * - SHA-256 TTL response caching
 * - Automatic context compaction + OpenBot `context/clear`
 * - Task reasoning effort classification
 */
export class BridgeOptimizer {
  /**
   * @param {import("../bus/store.mjs").BridgeStore} store
   * @param {{
   *   maxRunsPerHour?: number,
   *   interactiveReserve?: number,
   *   maxContextTokens?: number,
   *   defaultCacheTtlMs?: number,
   * }} [options]
   */
  constructor(store, options = {}) {
    this.store = store;
    this.maxRunsPerHour = options.maxRunsPerHour ?? 30;
    this.interactiveReserve = options.interactiveReserve ?? 3;
    this.maxContextTokens = options.maxContextTokens ?? 12_000;
    this.defaultCacheTtlMs = options.defaultCacheTtlMs ?? 10 * 60 * 1000;
  }

  /**
   * Build deterministic cache key for an agent + prompt.
   * @param {string} agentId
   * @param {string} prompt
   */
  makeCacheKey(agentId, prompt) {
    return createHash("sha256")
      .update(`${agentId}::${normalizePrompt(prompt)}`)
      .digest("hex");
  }

  /** @param {string} agentId @param {string} prompt @param {number} [now] */
  lookupCache(agentId, prompt, now = Date.now()) {
    const key = this.makeCacheKey(agentId, prompt);
    const hit = this.store.getCachedResponse(key, now);
    return hit === null ? null : { cacheKey: key, answer: hit };
  }

  /** @param {string} agentId @param {string} prompt @param {string} answer @param {number} [ttlMs] @param {number} [now] */
  storeCache(agentId, prompt, answer, ttlMs = this.defaultCacheTtlMs, now = Date.now()) {
    const key = this.makeCacheKey(agentId, prompt);
    this.store.setCachedResponse(key, agentId, answer, ttlMs, now);
    return key;
  }

  /**
   * Check whether an agent has sliding-window rate budget available.
   * Background tasks respect `interactiveReserve` so live chats never hit 429.
   * @param {string} agentId
   * @param {{ isBackground?: boolean, now?: number }} [options]
   */
  checkRateBudget(agentId, options = {}) {
    const now = options.now ?? Date.now();
    const isBackground = Boolean(options.isBackground);
    const recent = this.store.listRecentRateSlots(agentId, HOUR_MS, now);
    const effectiveLimit = isBackground
      ? Math.max(1, this.maxRunsPerHour - this.interactiveReserve)
      : this.maxRunsPerHour;

    const used = recent.length;
    const remaining = Math.max(0, effectiveLimit - used);
    if (remaining > 0) {
      return {
        allowed: true,
        used,
        limit: effectiveLimit,
        remaining,
        nextAvailableAt: now,
      };
    }

    const oldest = recent[0] ?? now;
    const nextAvailableAt = oldest + HOUR_MS + 1000;
    return {
      allowed: false,
      used,
      limit: effectiveLimit,
      remaining: 0,
      nextAvailableAt,
    };
  }

  /** @param {string} agentId @param {number} [now] */
  consumeRateSlot(agentId, now = Date.now()) {
    this.store.recordRateSlot(agentId, now);
  }

  /**
   * Classify ideal reasoning effort ("low" | "medium" | "high") based on prompt complexity.
   * @param {string} text
   * @returns {"low" | "medium" | "high"}
   */
  classifyTaskEffort(text) {
    const normalized = String(text || "").toLowerCase();
    const len = normalized.length;

    const highKeywords = [
      "arquitetura",
      "refator",
      "otimiz",
      "seguran",
      "bug",
      "auditor",
      "revis",
      "projeto completo",
      "benchmark",
      "concorr",
    ];
    if (len > 900 || highKeywords.some((k) => normalized.includes(k))) {
      return "high";
    }

    const lowKeywords = [
      "oi",
      "ola",
      "status",
      "ping",
      "resuma",
      "resumo curto",
      "liste",
      "confirme",
      "ok",
    ];
    if (len < 120 && lowKeywords.some((k) => normalized.includes(k))) {
      return "low";
    }
    return "medium";
  }

  /**
   * Coalesce multiple queued `chat` tasks targeting the same agent into one compact batch prompt
   * to save rate-limit slots and overhead tokens.
   * @param {Array<{ id: string, kind: string, target_agent: string, payload: { text?: string, conversationId?: string } }>} tasks
   */
  coalesceQueuedTasks(tasks) {
    /** @type {Map<string, typeof tasks>} */
    const chatBuckets = new Map();
    const others = [];

    for (const task of tasks) {
      if (task.kind === "chat" && task.payload?.text && !task.payload?.noBatch) {
        const key = `${task.target_agent}::${task.payload.conversationId || "single"}`;
        const bucket = chatBuckets.get(key) || [];
        bucket.push(task);
        chatBuckets.set(key, bucket);
      } else {
        others.push({ type: "single", task });
      }
    }

    const batches = [];
    for (const bucket of chatBuckets.values()) {
      if (bucket.length === 1) {
        batches.push({ type: "single", task: bucket[0] });
      } else {
        const lines = bucket.map(
          (t, i) => `${i + 1}. ${String(t.payload.text).trim()}`,
        );
        const combinedText =
          `[Lote Otimizado - ${bucket.length} tarefas em segundo plano]\n` +
          `Responda cada item de forma objetiva e numerada:\n` +
          lines.join("\n");
        batches.push({
          type: "batch",
          targetAgent: bucket[0].target_agent,
          tasks: bucket,
          combinedText,
        });
      }
    }

    return [...batches, ...others];
  }

  /**
   * Compact conversation context if estimated tokens exceed `maxContextTokens`.
   * Calls `client.clearContext(agentId)` so the OpenBot agent stays fast and low-memory,
   * while preserving a concise checkpoint summary in SQLite.
   *
   * @param {string} conversationId
   * @param {string} agentId
   * @param {import("../openbot/client.mjs").OpenBotClient} client
   */
  async compactContextIfNeeded(conversationId, agentId, client) {
    const conv = this.store.getConversation(conversationId);
    if (!conv || conv.estimated_tokens <= this.maxContextTokens) {
      return { compacted: false, summary: conv?.summary || "" };
    }

    const messages = this.store.listMessages(conversationId, 100);
    const recent = messages.slice(-6);
    const digestParts = recent.map((m) => {
      const snippet = String(m.content || "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 180);
      return `- ${m.sender}: ${snippet}`;
    });
    const newSummary = [
      conv.summary ? `Anterior: ${conv.summary.slice(0, 350)}` : "",
      `Checkpoint (${messages.length} msgs):`,
      ...digestParts,
    ]
      .filter(Boolean)
      .join("\n")
      .slice(0, 1500);

    await client.clearContext(agentId);
    this.store.updateConversationSummary(
      conversationId,
      newSummary,
      estimateTokens(newSummary),
    );
    return { compacted: true, summary: newSummary };
  }
}
