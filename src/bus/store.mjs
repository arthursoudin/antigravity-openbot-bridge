import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { resolveBridgeConfig } from "../config.mjs";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  participants_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  turn_count INTEGER NOT NULL DEFAULT 0,
  estimated_tokens INTEGER NOT NULL DEFAULT 0,
  summary TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  direction TEXT NOT NULL,
  sender TEXT NOT NULL,
  recipient TEXT NOT NULL,
  content TEXT NOT NULL,
  delivery_id TEXT,
  status TEXT NOT NULL DEFAULT 'completed',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, created_at);

CREATE TABLE IF NOT EXISTS inbox (
  id TEXT PRIMARY KEY,
  conversation_id TEXT,
  sender TEXT NOT NULL,
  content TEXT NOT NULL,
  requires_user INTEGER NOT NULL DEFAULT 0,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  read_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_inbox_unread ON inbox(read_at, created_at);

CREATE TABLE IF NOT EXISTS task_queue (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  target_agent TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 5,
  status TEXT NOT NULL DEFAULT 'queued',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  next_run_at INTEGER NOT NULL,
  result_json TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_queue_due ON task_queue(status, next_run_at, priority);

CREATE TABLE IF NOT EXISTS rate_slots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL,
  used_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rate_slots_agent ON rate_slots(agent_id, used_at);

CREATE TABLE IF NOT EXISTS response_cache (
  cache_key TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  answer TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_response_cache_exp ON response_cache(expires_at);

CREATE TABLE IF NOT EXISTS virtual_bots (
  key TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  persona TEXT NOT NULL,
  memories_json TEXT NOT NULL DEFAULT '[]',
  preferred_model TEXT,
  preferred_effort TEXT,
  host_agent_ref TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS autonomy_audit (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  action_kind TEXT NOT NULL,
  request_id TEXT,
  decision_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_autonomy_audit_created ON autonomy_audit(created_at DESC);

CREATE TABLE IF NOT EXISTS questions (
  id TEXT PRIMARY KEY,
  from_agent TEXT NOT NULL,
  question TEXT NOT NULL,
  context TEXT NOT NULL DEFAULT '',
  question_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  antigravity_conversation_id TEXT,
  answer TEXT,
  answered_by TEXT,
  delivered_via TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  answered_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_questions_status ON questions(status, created_at);
CREATE INDEX IF NOT EXISTS idx_questions_hash ON questions(question_hash, created_at);
`;

/**
 * Persistent SQLite WAL message bus, task queue, rate tracker, and response cache.
 */
export class BridgeStore {
  /** @param {string} [dbPath] */
  constructor(dbPath) {
    this.dbPath = dbPath || resolveBridgeConfig().dbPath;
    if (this.dbPath !== ":memory:") {
      mkdirSync(dirname(this.dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(this.dbPath);
    if (this.dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA synchronous = NORMAL;");
    }
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec(SCHEMA_SQL);
    try {
      this.db.exec("ALTER TABLE questions ADD COLUMN target_chat TEXT NOT NULL DEFAULT 'new';");
    } catch {
      // Column already exists
    }
  }

  close() {
    this.db.close();
  }

  /**
   * @param {{ id?: string, title: string, participants: string[], status?: string }} input
   */
  createConversation(input) {
    const now = Date.now();
    const id = input.id || `conv-${randomUUID()}`;
    this.db
      .prepare(
        `INSERT INTO conversations (id, title, participants_json, status, turn_count, estimated_tokens, summary, created_at, updated_at)
         VALUES (?, ?, ?, ?, 0, 0, '', ?, ?)`,
      )
      .run(
        id,
        input.title,
        JSON.stringify(input.participants),
        input.status || "active",
        now,
        now,
      );
    return this.getConversation(id);
  }

  /** @param {string} id */
  getConversation(id) {
    const row = this.db
      .prepare(`SELECT * FROM conversations WHERE id = ?`)
      .get(id);
    if (!row) return null;
    return {
      ...row,
      participants: JSON.parse(row.participants_json),
    };
  }

  /** @param {string} id @param {string} summary @param {number} [resetTokensTo] */
  updateConversationSummary(id, summary, resetTokensTo) {
    const now = Date.now();
    if (typeof resetTokensTo === "number") {
      this.db
        .prepare(
          `UPDATE conversations SET summary = ?, estimated_tokens = ?, updated_at = ? WHERE id = ?`,
        )
        .run(summary, resetTokensTo, now, id);
    } else {
      this.db
        .prepare(
          `UPDATE conversations SET summary = ?, updated_at = ? WHERE id = ?`,
        )
        .run(summary, now, id);
    }
  }

  /** @param {string} id @param {string} status */
  setConversationStatus(id, status) {
    this.db
      .prepare(`UPDATE conversations SET status = ?, updated_at = ? WHERE id = ?`)
      .run(status, Date.now(), id);
  }

  /**
   * @param {{
   *   id?: string,
   *   conversationId: string,
   *   direction: "ag_to_openbot" | "openbot_to_ag" | "bot_to_bot",
   *   sender: string,
   *   recipient: string,
   *   content: string,
   *   deliveryId?: string | null,
   *   status?: string,
   *   metadata?: Record<string, unknown>,
   * }} input
   */
  appendMessage(input) {
    const now = Date.now();
    const id = input.id || `msg-${randomUUID()}`;
    const tokens = Math.ceil(String(input.content || "").length / 4);
    this.db
      .prepare(
        `INSERT INTO messages (id, conversation_id, direction, sender, recipient, content, delivery_id, status, metadata_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.conversationId,
        input.direction,
        input.sender,
        input.recipient,
        input.content,
        input.deliveryId ?? null,
        input.status || "completed",
        JSON.stringify(input.metadata || {}),
        now,
        now,
      );

    this.db
      .prepare(
        `UPDATE conversations
         SET turn_count = turn_count + 1,
             estimated_tokens = estimated_tokens + ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(tokens, now, input.conversationId);

    return id;
  }

  /** @param {string} conversationId @param {number} [limit] */
  listMessages(conversationId, limit = 100) {
    const rows = this.db
      .prepare(
        `SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC LIMIT ?`,
      )
      .all(conversationId, limit);
    return rows.map((row) => ({
      ...row,
      metadata: JSON.parse(row.metadata_json || "{}"),
    }));
  }

  /** @param {number} [limit] */
  listConversations(limit = 20) {
    const rows = this.db
      .prepare(`SELECT * FROM conversations ORDER BY updated_at DESC LIMIT ?`)
      .all(limit);
    return rows.map((row) => ({
      ...row,
      participants: JSON.parse(row.participants_json),
    }));
  }

  /**
   * Post an incoming message from OpenBot to Antigravity's inbox.
   * @param {{ sender: string, content: string, conversationId?: string | null, requiresUser?: boolean, metadata?: Record<string, unknown> }} input
   */
  addInboxItem(input) {
    const now = Date.now();
    const id = `inbox-${randomUUID()}`;
    this.db
      .prepare(
        `INSERT INTO inbox (id, conversation_id, sender, content, requires_user, metadata_json, created_at, read_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        id,
        input.conversationId ?? null,
        input.sender,
        input.content,
        input.requiresUser ? 1 : 0,
        JSON.stringify(input.metadata || {}),
        now,
      );
    return this.getInboxItem(id);
  }

  /** @param {string} id */
  getInboxItem(id) {
    const row = this.db.prepare(`SELECT * FROM inbox WHERE id = ?`).get(id);
    if (!row) return null;
    return {
      ...row,
      requiresUser: Boolean(row.requires_user),
      metadata: JSON.parse(row.metadata_json || "{}"),
    };
  }

  /** @param {{ unreadOnly?: boolean, limit?: number }} [options] */
  listInbox(options = {}) {
    const limit = options.limit ?? 50;
    const sql = options.unreadOnly
      ? `SELECT * FROM inbox WHERE read_at IS NULL ORDER BY created_at DESC LIMIT ?`
      : `SELECT * FROM inbox ORDER BY created_at DESC LIMIT ?`;
    return this.db
      .prepare(sql)
      .all(limit)
      .map((row) => ({
        ...row,
        requiresUser: Boolean(row.requires_user),
        metadata: JSON.parse(row.metadata_json || "{}"),
      }));
  }

  /** @param {string} id */
  ackInboxItem(id) {
    const res = this.db
      .prepare(`UPDATE inbox SET read_at = ? WHERE id = ? AND read_at IS NULL`)
      .run(Date.now(), id);
    return res.changes > 0;
  }

  countUnreadInbox() {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE read_at IS NULL`)
      .get();
    return Number(row?.cnt || 0);
  }

  /**
   * Enqueue a background task.
   * @param {{
   *   kind: "chat" | "routine" | "dialogue" | "autopilot",
   *   targetAgent: string,
   *   payload: Record<string, unknown>,
   *   priority?: number,
   *   status?: string,
   *   maxAttempts?: number,
   *   nextRunAt?: number,
   * }} input
   */
  enqueueTask(input) {
    const now = Date.now();
    const id = `task-${randomUUID()}`;
    this.db
      .prepare(
        `INSERT INTO task_queue (id, kind, target_agent, payload_json, priority, status, attempts, max_attempts, next_run_at, result_json, error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, NULL, ?, ?)`,
      )
      .run(
        id,
        input.kind,
        input.targetAgent,
        JSON.stringify(input.payload),
        input.priority ?? 5,
        input.status || "queued",
        input.maxAttempts ?? 5,
        input.nextRunAt ?? now,
        now,
        now,
      );
    return this.getTask(id);
  }

  /** @param {string} id */
  getTask(id) {
    const row = this.db.prepare(`SELECT * FROM task_queue WHERE id = ?`).get(id);
    if (!row) return null;
    return {
      ...row,
      payload: JSON.parse(row.payload_json),
      result: row.result_json ? JSON.parse(row.result_json) : null,
    };
  }

  /** @param {{ statuses?: string[], limit?: number }} [options] */
  listTasks(options = {}) {
    const limit = options.limit ?? 50;
    const statuses = options.statuses;
    if (statuses && statuses.length > 0) {
      const placeholders = statuses.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT * FROM task_queue WHERE status IN (${placeholders}) ORDER BY priority ASC, created_at ASC LIMIT ?`,
        )
        .all(...statuses, limit);
      return rows.map((row) => ({
        ...row,
        payload: JSON.parse(row.payload_json),
        result: row.result_json ? JSON.parse(row.result_json) : null,
      }));
    }
    const rows = this.db
      .prepare(`SELECT * FROM task_queue ORDER BY created_at DESC LIMIT ?`)
      .all(limit);
    return rows.map((row) => ({
      ...row,
      payload: JSON.parse(row.payload_json),
      result: row.result_json ? JSON.parse(row.result_json) : null,
    }));
  }

  /** Fetch due tasks in queued or waiting_openbot state. @param {number} [now] @param {number} [limit] */
  listDueTasks(now = Date.now(), limit = 20) {
    const rows = this.db
      .prepare(
        `SELECT * FROM task_queue
         WHERE status IN ('queued', 'waiting_openbot') AND next_run_at <= ?
         ORDER BY priority ASC, created_at ASC
         LIMIT ?`,
      )
      .all(now, limit);
    return rows.map((row) => ({
      ...row,
      payload: JSON.parse(row.payload_json),
      result: row.result_json ? JSON.parse(row.result_json) : null,
    }));
  }

  /** @param {string} id @param {string} status @param {{ result?: unknown, error?: string | null, nextRunAt?: number, incrementAttempts?: boolean }} [patch] */
  updateTask(id, status, patch = {}) {
    const now = Date.now();
    const existing = this.getTask(id);
    if (!existing) return null;
    const attempts = patch.incrementAttempts
      ? existing.attempts + 1
      : existing.attempts;
    const resultJson =
      patch.result !== undefined
        ? JSON.stringify(patch.result)
        : existing.result_json;
    const error = patch.error !== undefined ? patch.error : existing.error;
    const nextRunAt =
      patch.nextRunAt !== undefined ? patch.nextRunAt : existing.next_run_at;

    this.db
      .prepare(
        `UPDATE task_queue
         SET status = ?, attempts = ?, next_run_at = ?, result_json = ?, error = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(status, attempts, nextRunAt, resultJson, error, now, id);
    return this.getTask(id);
  }

  /** Count pending/active queue tasks. */
  countActiveTasks() {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM task_queue WHERE status IN ('queued', 'running', 'waiting_openbot')`,
      )
      .get();
    return Number(row?.cnt || 0);
  }

  /** @param {string} agentId @param {number} [timestamp] */
  recordRateSlot(agentId, timestamp = Date.now()) {
    this.db
      .prepare(`INSERT INTO rate_slots (agent_id, used_at) VALUES (?, ?)`)
      .run(agentId, timestamp);
  }

  /** @param {string} agentId @param {number} [windowMs] @param {number} [now] */
  listRecentRateSlots(agentId, windowMs = 3_600_000, now = Date.now()) {
    const cutoff = now - windowMs;
    this.db.prepare(`DELETE FROM rate_slots WHERE used_at < ?`).run(cutoff);
    return this.db
      .prepare(
        `SELECT used_at FROM rate_slots WHERE agent_id = ? AND used_at >= ? ORDER BY used_at ASC`,
      )
      .all(agentId, cutoff)
      .map((r) => Number(r.used_at));
  }

  /** @param {string} cacheKey @param {number} [now] */
  getCachedResponse(cacheKey, now = Date.now()) {
    const row = this.db
      .prepare(
        `SELECT * FROM response_cache WHERE cache_key = ? AND expires_at > ?`,
      )
      .get(cacheKey, now);
    return row ? row.answer : null;
  }

  /** @param {string} cacheKey @param {string} agentId @param {string} answer @param {number} ttlMs @param {number} [now] */
  setCachedResponse(cacheKey, agentId, answer, ttlMs, now = Date.now()) {
    this.db
      .prepare(
        `INSERT INTO response_cache (cache_key, agent_id, answer, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET
           answer = excluded.answer,
           created_at = excluded.created_at,
           expires_at = excluded.expires_at`,
      )
      .run(cacheKey, agentId, answer, now, now + ttlMs);
    this.db.prepare(`DELETE FROM response_cache WHERE expires_at <= ?`).run(now);
  }

  /**
   * Create or update a virtual bot persona stored in SQLite.
   * @param {{
   *   key: string,
   *   name: string,
   *   title?: string,
   *   persona: string,
   *   memories?: string[],
   *   preferredModel?: string | null,
   *   preferredEffort?: string | null,
   *   hostAgentRef?: string | null,
   * }} spec
   */
  upsertVirtualBot(spec) {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO virtual_bots (key, name, title, persona, memories_json, preferred_model, preferred_effort, host_agent_ref, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           name = excluded.name,
           title = excluded.title,
           persona = excluded.persona,
           memories_json = excluded.memories_json,
           preferred_model = excluded.preferred_model,
           preferred_effort = excluded.preferred_effort,
           host_agent_ref = excluded.host_agent_ref,
           updated_at = excluded.updated_at`,
      )
      .run(
        spec.key,
        spec.name,
        spec.title || "",
        spec.persona,
        JSON.stringify(spec.memories || []),
        spec.preferredModel ?? null,
        spec.preferredEffort ?? null,
        spec.hostAgentRef ?? null,
        now,
        now,
      );
    return this.getVirtualBot(spec.key);
  }

  /** @param {string} keyOrName */
  getVirtualBot(keyOrName) {
    const needle = String(keyOrName || "").trim();
    if (!needle) return null;
    const row =
      this.db.prepare(`SELECT * FROM virtual_bots WHERE key = ?`).get(needle) ||
      this.db
        .prepare(`SELECT * FROM virtual_bots WHERE lower(name) = lower(?)`)
        .get(needle);
    if (!row) return null;
    return {
      ...row,
      memories: JSON.parse(row.memories_json || "[]"),
      preferredModel: row.preferred_model,
      preferredEffort: row.preferred_effort,
      hostAgentRef: row.host_agent_ref,
    };
  }

  listVirtualBots() {
    return this.db
      .prepare(`SELECT * FROM virtual_bots ORDER BY created_at ASC`)
      .all()
      .map((row) => ({
        ...row,
        memories: JSON.parse(row.memories_json || "[]"),
        preferredModel: row.preferred_model,
        preferredEffort: row.preferred_effort,
        hostAgentRef: row.host_agent_ref,
      }));
  }

  /** @param {string} key */
  deleteVirtualBot(key) {
    const res = this.db.prepare(`DELETE FROM virtual_bots WHERE key = ?`).run(key);
    return res.changes > 0;
  }

  /**
   * Record an autonomous decision (prompt answer, approval, virtual bot switch, auto-launch).
   * @param {{ agentId: string, actionKind: string, requestId?: string | null, decision: unknown }} entry
   */
  recordAutonomyAudit(entry) {
    const id = `audit-${randomUUID()}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO autonomy_audit (id, agent_id, action_kind, request_id, decision_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        entry.agentId,
        entry.actionKind,
        entry.requestId ?? null,
        JSON.stringify(entry.decision ?? {}),
        now,
      );
    return id;
  }

  /**
   * Store a question sent by an OpenBot agent to Antigravity.
   * @param {{ fromAgent: string, question: string, context?: string, questionHash: string, targetChat?: "new" | "current" }} input
   */
  createQuestion(input) {
    const id = `q-${randomUUID()}`;
    const now = Date.now();
    const targetChat = input.targetChat === "current" ? "current" : "new";
    this.db
      .prepare(
        `INSERT INTO questions (id, from_agent, question, context, question_hash, target_chat, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(id, input.fromAgent, input.question, input.context || "", input.questionHash, targetChat, now, now);
    return this.getQuestion(id);
  }

  /** @param {string} id */
  getQuestion(id) {
    return this.db.prepare(`SELECT * FROM questions WHERE id = ?`).get(id) || null;
  }

  /** @param {string} hash @param {number} sinceMs */
  findRecentQuestionByHash(hash, sinceMs) {
    return (
      this.db
        .prepare(
          `SELECT * FROM questions WHERE question_hash = ? AND created_at >= ? AND status != 'failed' ORDER BY created_at DESC LIMIT 1`,
        )
        .get(hash, sinceMs) || null
    );
  }

  /** @param {string} fromAgent @param {number} sinceMs */
  countQuestionsSince(fromAgent, sinceMs) {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM questions WHERE from_agent = ? AND created_at >= ?`)
      .get(fromAgent, sinceMs);
    return Number(row?.cnt || 0);
  }

  /** @param {string} id @param {Record<string, unknown>} patch */
  updateQuestion(id, patch) {
    const allowed = [
      "status",
      "antigravity_conversation_id",
      "answer",
      "answered_by",
      "delivered_via",
      "attempts",
      "error",
      "answered_at",
    ];
    const keys = Object.keys(patch).filter((k) => allowed.includes(k));
    if (keys.length === 0) return this.getQuestion(id);
    const sets = keys.map((k) => `${k} = ?`).join(", ");
    this.db
      .prepare(`UPDATE questions SET ${sets}, updated_at = ? WHERE id = ?`)
      .run(...keys.map((k) => patch[k] ?? null), Date.now(), id);
    return this.getQuestion(id);
  }

  /** @param {{ statuses?: string[], limit?: number }} [options] */
  listQuestions(options = {}) {
    const limit = options.limit ?? 50;
    if (options.statuses && options.statuses.length > 0) {
      const ph = options.statuses.map(() => "?").join(", ");
      return this.db
        .prepare(`SELECT * FROM questions WHERE status IN (${ph}) ORDER BY created_at ASC LIMIT ?`)
        .all(...options.statuses, limit);
    }
    return this.db
      .prepare(`SELECT * FROM questions ORDER BY created_at DESC LIMIT ?`)
      .all(limit);
  }

  /** @param {number} [limit] */
  listAutonomyAudit(limit = 50) {
    return this.db
      .prepare(`SELECT * FROM autonomy_audit ORDER BY created_at DESC LIMIT ?`)
      .all(limit)
      .map((row) => ({
        ...row,
        decision: JSON.parse(row.decision_json || "{}"),
      }));
  }
}
