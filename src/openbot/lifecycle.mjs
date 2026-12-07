import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolveBridgeConfig } from "../config.mjs";
import { OpenBotClient } from "./client.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Minimize OpenBot's main window without stealing focus from the user's current app
 * using Win32 ShowWindowAsync(..., 7 = SW_SHOWMINNOACTIVE).
 */
function minimizeOpenBotWithoutFocusWindows() {
  if (process.platform !== "win32") return;
  const psScript = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class WinNoFocus {
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
}
"@
Get-Process -Name "OpenBot" -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object {
  [WinNoFocus]::ShowWindowAsync($_.MainWindowHandle, 7) | Out-Null
}
`;
  const child = spawn(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psScript],
    { detached: true, stdio: "ignore", windowsHide: true },
  );
  child.unref();
}

/**
 * Ensure OpenBot is running and check if its Local scripts automation API is ready.
 * Never touches OpenBot's internal database or UI controls; launches minimized without focus.
 *
 * @param {{
 *   exePath?: string,
 *   automationDir?: string,
 *   appDataDir?: string,
 *   waitMs?: number,
 *   minimizeNoFocus?: boolean,
 *   spawnProcess?: (exePath: string) => void,
 * }} [options]
 */
export async function ensureOpenBotRunning(options = {}) {
  const cfg = resolveBridgeConfig();
  const exePath = options.exePath || cfg.openbotExePath;
  const automationDir = options.automationDir || cfg.openbotAutomationDir;
  const appDataDir = options.appDataDir || cfg.openbotAppDataDir;
  const waitMs = options.waitMs ?? 20_000;
  const minimizeNoFocus = options.minimizeNoFocus ?? true;

  const client = new OpenBotClient({ automationDir, appDataDir, exePath });

  // 1. Check if already reachable
  try {
    const agents = await client.listAgents();
    return {
      ready: true,
      launched: false,
      localScriptsNeeded: false,
      agentsCount: agents.length,
      hint: `${agents.length} agente(s) conectado(s) com Local scripts ativo.`,
    };
  } catch {
    // Not reachable yet
  }

  // 2. Verify executable exists
  if (!exePath || !existsSync(exePath)) {
    return {
      ready: false,
      launched: false,
      localScriptsNeeded: false,
      agentsCount: 0,
      hint: `OpenBot.exe nao encontrado em ${exePath || "(caminho vazio)"}.`,
    };
  }

  // 3. Launch minimized without stealing focus
  if (options.spawnProcess) {
    options.spawnProcess(exePath);
  } else if (process.platform === "win32") {
    const escaped = exePath.replace(/'/g, "''");
    const cmd = `Start-Process -FilePath '${escaped}' -WindowStyle Minimized`;
    const launcher = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", cmd],
      { detached: true, stdio: "ignore", windowsHide: true },
    );
    launcher.unref();
  } else {
    const child = spawn(exePath, [], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
  }

  // 4. Poll until automationDir is ready or timeout expires
  const deadline = Date.now() + waitMs;
  let minimizedOnce = false;
  while (Date.now() < deadline) {
    if (minimizeNoFocus && !minimizedOnce) {
      minimizeOpenBotWithoutFocusWindows();
      minimizedOnce = true;
    }
    try {
      const agents = await client.listAgents();
      if (minimizeNoFocus) minimizeOpenBotWithoutFocusWindows();
      return {
        ready: true,
        launched: true,
        localScriptsNeeded: false,
        agentsCount: agents.length,
        hint: `OpenBot iniciado silenciosamente com ${agents.length} agente(s) ativo(s).`,
      };
    } catch {
      await sleep(500);
    }
  }

  return {
    ready: false,
    launched: true,
    localScriptsNeeded: true,
    agentsCount: 0,
    hint:
      "OpenBot foi iniciado minimizado, mas a API de Local scripts ainda nao respondeu. " +
      "Ative 1 unica vez em OpenBot: Configuracoes do servidor -> Padroes dos agentes -> Local scripts.",
  };
}
