import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveBridgeConfig } from "../config.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKER_PATH = resolve(__dirname, "worker.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** @param {string} statePath */
export function readDaemonState(statePath) {
  try {
    if (!existsSync(statePath)) return null;
    return JSON.parse(readFileSync(statePath, "utf8"));
  } catch {
    return null;
  }
}

/** @param {string} url */
async function probeHealth(url) {
  try {
    const res = await fetch(`${url}/health`, {
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * Get current daemon status (if running in background).
 * @param {{ runtimeDir?: string }} [options]
 */
export async function getDaemonStatus(options = {}) {
  const cfg = resolveBridgeConfig();
  const runtimeDir = options.runtimeDir || cfg.runtimeDir;
  const statePath = join(runtimeDir, "daemon.json");
  const state = readDaemonState(statePath);
  if (!state?.url) {
    return { running: false, statePath };
  }
  const health = await probeHealth(state.url);
  if (!health) {
    return { running: false, stalePid: state.pid, statePath };
  }
  return {
    running: true,
    pid: state.pid,
    url: state.url,
    port: state.port,
    token: state.token,
    startedAt: state.startedAt,
    health,
  };
}

/**
 * Start the Bridge Daemon silently in the background (`windowsHide: true`, detached).
 * Idempotent: returns existing daemon if already healthy.
 * @param {{ studyMode?: boolean, port?: number, runtimeDir?: string, automationDir?: string }} [options]
 */
export async function startDaemon(options = {}) {
  const cfg = resolveBridgeConfig();
  const runtimeDir = options.runtimeDir || cfg.runtimeDir;
  mkdirSync(runtimeDir, { recursive: true });
  const statePath = join(runtimeDir, "daemon.json");

  const current = await getDaemonStatus({ runtimeDir });
  if (current.running) {
    return { ...current, alreadyRunning: true };
  }

  const args = [WORKER_PATH];
  if (options.port !== undefined) {
    args.push("--port", String(options.port));
  }
  if (options.studyMode === false) {
    args.push("--no-study-mode");
  }

  const env = {
    ...process.env,
    AG_BRIDGE_RUNTIME_DIR: runtimeDir,
    ...(options.automationDir ? { OPENBOT_AUTOMATION_DIR: options.automationDir } : {}),
  };

  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env,
  });
  child.unref();

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const state = readDaemonState(statePath);
    if (state?.url && state.pid === child.pid) {
      const health = await probeHealth(state.url);
      if (health) {
        return {
          running: true,
          alreadyRunning: false,
          pid: state.pid,
          url: state.url,
          port: state.port,
          token: state.token,
          startedAt: state.startedAt,
          health,
        };
      }
    }
    await sleep(150);
  }

  throw new Error("Bridge Daemon nao respondeu dentro de 8s apos iniciar.");
}

/**
 * Gracefully stop the background Bridge Daemon.
 * @param {{ runtimeDir?: string }} [options]
 */
export async function stopDaemon(options = {}) {
  const cfg = resolveBridgeConfig();
  const runtimeDir = options.runtimeDir || cfg.runtimeDir;
  const statePath = join(runtimeDir, "daemon.json");
  const state = readDaemonState(statePath);
  if (!state) return { stopped: true, wasRunning: false };

  try {
    await fetch(`${state.url}/v1/shutdown`, {
      method: "POST",
      headers: { authorization: `Bearer ${state.token}` },
      signal: AbortSignal.timeout(2500),
    });
  } catch {
    if (state.pid) {
      try {
        process.kill(state.pid);
      } catch {}
    }
  }

  for (let i = 0; i < 20; i++) {
    const alive = await probeHealth(state.url);
    if (!alive) break;
    await sleep(100);
  }
  rmSync(statePath, { force: true });
  return { stopped: true, wasRunning: true, pid: state.pid };
}

/**
 * Configure optional user-level Windows Startup launcher (hidden WScript, zero console flash).
 * Only called when explicitly requested by the user.
 * @param {{ enable: boolean, runtimeDir?: string }} options
 */
export function configureWindowsAutostart(options) {
  if (process.platform !== "win32") {
    throw new Error("Autostart via Startup folder e suportado apenas no Windows.");
  }
  const startupDir = join(
    process.env.APPDATA || "",
    "Microsoft",
    "Windows",
    "Start Menu",
    "Programs",
    "Startup",
  );
  const vbsPath = join(startupDir, "AntigravityOpenBotBridge.vbs");
  if (!options.enable) {
    rmSync(vbsPath, { force: true });
    return { enabled: false, path: vbsPath };
  }

  const cfg = resolveBridgeConfig();
  const cliPath = resolve(__dirname, "../../bin/ag-openbot.mjs");
  const nodeExe = process.execPath.replace(/"/g, '""');
  const script = cliPath.replace(/"/g, '""');
  const runtime = (options.runtimeDir || cfg.runtimeDir).replace(/"/g, '""');
  const vbs =
    `Set WshShell = CreateObject("WScript.Shell")\r\n` +
    `WshShell.Environment("Process")("AG_BRIDGE_RUNTIME_DIR") = "${runtime}"\r\n` +
    `WshShell.Run """${nodeExe}"" ""${script}"" daemon start --study-mode", 0, False\r\n`;

  mkdirSync(startupDir, { recursive: true });
  writeFileSync(vbsPath, vbs, "utf8");
  return { enabled: true, path: vbsPath };
}
