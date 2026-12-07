import { buildOpenBotImportZip, createCustomBotSpec, slugifyBotKey } from "./creator.mjs";
import { buildStudyTeamPresets } from "./presets.mjs";

/**
 * Manages zero-click Virtual Bots stored in SQLite and dynamically multiplexed
 * onto any active OpenBot host agent (no manual .zip import needed).
 */
export class VirtualBotManager {
  /** @param {import("../bus/store.mjs").BridgeStore} store */
  constructor(store) {
    this.store = store;
    this.activePersonaByHostAgent = new Map();
  }

  /** Seed the 3 default Study Team personas if they don't exist yet. */
  seedDefaultVirtualBots() {
    const presets = buildStudyTeamPresets();
    const seeded = [];
    for (const preset of presets) {
      if (!this.store.getVirtualBot(preset.key)) {
        seeded.push(
          this.store.upsertVirtualBot({
            key: preset.key,
            name: preset.name,
            title: preset.title,
            persona: preset.persona,
            memories: preset.memories,
          }),
        );
      }
    }
    return seeded;
  }

  /**
   * Create or update a live virtual bot immediately without needing a UI import.
   * @param {{
   *   key?: string,
   *   name: string,
   *   title?: string,
   *   persona: string,
   *   memories?: string[],
   *   preferredModel?: string,
   *   preferredEffort?: "low" | "medium" | "high",
   *   hostAgentRef?: string,
   * }} input
   */
  spawnVirtualBot(input) {
    const spec = createCustomBotSpec({
      key: input.key,
      name: input.name,
      title: input.title,
      persona: input.persona,
      memories: input.memories || [],
    });
    return this.store.upsertVirtualBot({
      key: spec.key,
      name: spec.name,
      title: spec.title,
      persona: spec.persona,
      memories: spec.memories,
      preferredModel: input.preferredModel || null,
      preferredEffort: input.preferredEffort || null,
      hostAgentRef: input.hostAgentRef || null,
    });
  }

  /** @param {string} keyOrName */
  getVirtualBot(keyOrName) {
    return (
      this.store.getVirtualBot(keyOrName) ||
      this.store.getVirtualBot(slugifyBotKey(keyOrName))
    );
  }

  listVirtualBots() {
    return this.store.listVirtualBots();
  }

  /**
   * Bind a virtual bot onto an available OpenBot host agent, clearing context
   * and applying model/effort settings if the persona on that host changed.
   *
   * @param {ReturnType<VirtualBotManager["getVirtualBot"]>} vbot
   * @param {import("../openbot/client.mjs").OpenBotClient} client
   */
  async bindToHostAgent(vbot, client) {
    const agents = await client.listAgents();
    if (!agents || agents.length === 0) {
      throw new Error(
        "Nenhum agente no OpenBot com 'Local scripts' ativado para hospedar o bot virtual.",
      );
    }

    let hostAgent = agents[0];
    if (vbot.hostAgentRef) {
      const wanted = String(vbot.hostAgentRef).trim().toLowerCase();
      const matched = agents.find(
        (a) => a.id === vbot.hostAgentRef || a.name.trim().toLowerCase() === wanted,
      );
      if (matched) hostAgent = matched;
    }

    const previousKey = this.activePersonaByHostAgent.get(hostAgent.id);
    const switched = previousKey !== vbot.key;
    if (switched) {
      if (previousKey !== undefined) {
        try {
          await client.clearContext(hostAgent.id);
        } catch {
          // Non-fatal if context clear fails
        }
      }
      this.activePersonaByHostAgent.set(hostAgent.id, vbot.key);
      this.store.recordAutonomyAudit({
        agentId: hostAgent.id,
        actionKind: "virtual_bot_switch",
        decision: { virtualBot: vbot.key, name: vbot.name, previousKey: previousKey || null },
      });
    }

    if (vbot.preferredModel || vbot.preferredEffort) {
      try {
        await client.updateSettings(hostAgent.id, {
          ...(vbot.preferredModel ? { model: vbot.preferredModel } : {}),
          ...(vbot.preferredEffort ? { reasoningEffort: vbot.preferredEffort } : {}),
        });
      } catch {
        // Non-fatal if model/effort locked
      }
    }

    return { hostAgent, switched };
  }

  /**
   * Wrap an outgoing prompt with the virtual bot's active persona & memories.
   * @param {NonNullable<ReturnType<VirtualBotManager["getVirtualBot"]>>} vbot
   * @param {string} text
   */
  wrapPrompt(vbot, text) {
    const memLines =
      vbot.memories && vbot.memories.length > 0
        ? `\n[MEMORIAS]: ${vbot.memories.slice(0, 6).join(" | ")}`
        : "";
    return (
      `[PERSONA ATIVA: ${vbot.name}]\n` +
      `${vbot.persona}${memLines}\n\n` +
      `[TAREFA]:\n${text}`
    );
  }

  /**
   * Export one or all virtual bots to an official `openbot-agent-import` .zip file.
   * @param {string | "all"} keyOrAll
   * @param {string} outputPath
   */
  exportVirtualBotToZip(keyOrAll, outputPath) {
    const bots =
      keyOrAll === "all"
        ? this.listVirtualBots()
        : [this.getVirtualBot(keyOrAll)].filter(Boolean);
    if (bots.length === 0) {
      throw new Error(`Bot virtual "${keyOrAll}" nao encontrado.`);
    }
    return buildOpenBotImportZip({
      agents: bots.map((b) =>
        createCustomBotSpec({
          key: b.key,
          name: b.name,
          title: b.title,
          persona: b.persona,
          memories: b.memories,
        }),
      ),
      outputPath,
    });
  }
}
