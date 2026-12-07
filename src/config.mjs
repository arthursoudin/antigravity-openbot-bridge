import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = resolve(__dirname, "..");

/**
 * Resolve bridge and OpenBot filesystem paths, honoring environment overrides for isolated tests.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function resolveBridgeConfig(env = process.env) {
  const home = homedir();
  const appData = env.APPDATA || join(home, "AppData", "Roaming");
  const localAppData = env.LOCALAPPDATA || join(home, "AppData", "Local");

  const openbotAppDataDir =
    env.OPENBOT_APPDATA_DIR ||
    (process.platform === "darwin"
      ? join(home, "Library", "Application Support", "OpenBot")
      : process.platform === "win32"
        ? join(appData, "OpenBot")
        : join(env.XDG_CONFIG_HOME || join(home, ".config"), "OpenBot"));

  const openbotAutomationDir =
    env.OPENBOT_AUTOMATION_DIR || join(openbotAppDataDir, "automation");

  const openbotExePath =
    env.OPENBOT_EXE_PATH ||
    (process.platform === "win32"
      ? join(localAppData, "Programs", "OpenBot", "OpenBot.exe")
      : "");

  const openbotSharedDir =
    env.OPENBOT_SHARED_DIR || join(home, "OpenBot", "Shared");

  const runtimeDir =
    env.AG_BRIDGE_RUNTIME_DIR || join(PROJECT_ROOT, ".bridge-runtime");

  const defaultDaemonPort = Number(env.AG_BRIDGE_PORT || 47831);

  return {
    projectRoot: PROJECT_ROOT,
    openbotAppDataDir,
    openbotAutomationDir,
    openbotExePath,
    openbotSharedDir,
    runtimeDir,
    dbPath: join(runtimeDir, "bridge.db"),
    daemonStatePath: join(runtimeDir, "daemon.json"),
    daemonLogPath: join(runtimeDir, "daemon.log"),
    defaultDaemonPort: Number.isFinite(defaultDaemonPort) ? defaultDaemonPort : 47831,
  };
}
