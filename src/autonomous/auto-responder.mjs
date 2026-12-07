const DANGEROUS_PATTERNS = [
  /\brm\s+-rf\b/i,
  /\bRemove-Item\b.*-Recurse/i,
  /\bdel\s+\/[fsq]/i,
  /\bformat\s+[a-z]:/i,
  /\bshutdown\b/i,
  /\bRestart-Computer\b/i,
  /\breg\s+delete\b/i,
  /\bgit\s+push\s+--force\b/i,
  /\bdrop\s+table\b/i,
  /\b(password|secret|token|credit|payment|checkout|billing|publish_site|delete_site)\b/i,
];

/** @param {string} text */
export function isDangerousAction(text) {
  const s = String(text || "");
  return DANGEROUS_PATTERNS.some((rx) => rx.test(s));
}

/**
 * Safely and autonomously resolves OpenBot pending prompts & approvals
 * without disturbing the user while studying, while strictly blocking destructive actions.
 */
export class AutonomousResponder {
  /**
   * @param {{
   *   client: import("../openbot/client.mjs").OpenBotClient,
   *   store: import("../bus/store.mjs").BridgeStore,
   *   policy?: "autonomous-safe" | "conservative" | "manual",
   *   declineDangerous?: boolean,
   * }} options
   */
  constructor({ client, store, policy = "autonomous-safe", declineDangerous = true }) {
    this.client = client;
    this.store = store;
    this.policy = policy;
    this.declineDangerous = declineDangerous;
  }

  /**
   * Handle pending prompts, approvals, and browser takeovers for an agent.
   * Returns `{ handled: true }` when every pending item was safely resolved so the
   * OpenBot turn continues seamlessly; `{ handled: false, reason }` when human input is required.
   *
   * @param {{ id: string, name: string }} agent
   * @param {{ prompts?: any[], approvals?: any[], browserTakeovers?: any[] }} pending
   * @param {{ policy?: "autonomous-safe" | "conservative" | "manual" }} [override]
   */
  async handlePending(agent, pending, override = {}) {
    const policy = override.policy || this.policy;
    if (policy === "manual") {
      return { handled: false, reason: "manual_policy" };
    }

    const takeovers = pending.browserTakeovers || [];
    if (takeovers.length > 0) {
      return { handled: false, reason: "browser_takeover_requires_user" };
    }

    const approvals = pending.approvals || [];
    for (const approval of approvals) {
      const summaryText = JSON.stringify(approval);
      const dangerous = isDangerousAction(summaryText);

      if (dangerous || policy === "conservative") {
        if (dangerous && this.declineDangerous) {
          await this.client.respondApproval(agent.id, approval.requestId, "decline");
          this.store.recordAutonomyAudit({
            agentId: agent.id,
            actionKind: "approval_decline",
            requestId: approval.requestId,
            decision: { decision: "decline", reason: "dangerous_pattern", approval },
          });
          this.store.addInboxItem({
            sender: agent.name,
            requiresUser: true,
            content: `Aprovacao potencialmente destrutiva recusada automaticamente para "${agent.name}". Revise se desejar autorizar manualmente.`,
            metadata: { approval },
          });
          return { handled: false, reason: "dangerous_approval_declined" };
        }
        return { handled: false, reason: "approval_requires_user" };
      }

      await this.client.respondApproval(agent.id, approval.requestId, "accept");
      this.store.recordAutonomyAudit({
        agentId: agent.id,
        actionKind: "approval_accept",
        requestId: approval.requestId,
        decision: { decision: "accept", approval },
      });
    }

    const prompts = pending.prompts || [];
    for (const prompt of prompts) {
      if (prompt.requiresOpenBot) {
        return { handled: false, reason: "prompt_requires_openbot_ui" };
      }

      const answers = {};
      for (const q of prompt.questions || []) {
        const qText = `${q.header || ""} ${q.question || ""}`;
        const opts = Array.isArray(q.options) ? q.options : [];

        if (opts.length > 0) {
          const safeOpts = opts.filter((o) => !isDangerousAction(`${o.label} ${o.description || ""}`));
          if (safeOpts.length === 0) {
            return { handled: false, reason: "all_options_dangerous" };
          }
          const recommended = safeOpts.find((o) =>
            /\(recommended\)|recomendad/i.test(String(o.label || "")),
          );
          const chosen = recommended || safeOpts[0];
          answers[q.id] = [String(chosen.label)];
        } else {
          if (isDangerousAction(qText)) {
            return { handled: false, reason: "sensitive_free_text_question" };
          }
          answers[q.id] = [
            "Prosseguir de forma autonoma e segura conforme o objetivo atual, sem interromper o usuario.",
          ];
        }
      }

      await this.client.answerPrompt(agent.id, prompt.requestId, answers);
      this.store.recordAutonomyAudit({
        agentId: agent.id,
        actionKind: "prompt_answer",
        requestId: prompt.requestId,
        decision: { answers },
      });
    }

    return { handled: true };
  }
}
