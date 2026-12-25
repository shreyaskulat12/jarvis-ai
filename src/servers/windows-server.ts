import os from 'node:os';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import si from 'systeminformation';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { clipText, errText, okJson, okText } from './_common.js';
import { PersistentPsBridge } from './windows-ps-bridge.js';
import { buildAppRegistry, matchOpenWindow, type OpenWindowRow } from './app-registry.js';
import { redactSecretsInString } from '../shared/validation.js';

const psBridge = new PersistentPsBridge();

const execFileAsync = promisify(execFile);

const ALLOWLISTED_APPS: Record<string, string> = {
  notepad: 'notepad.exe',
  calc: 'calc.exe',
  calculator: 'calc.exe',
  mspaint: 'mspaint.exe',
  paint: 'mspaint.exe',
  explorer: 'explorer.exe',
  files: 'explorer.exe',
  code: 'code',
  vscode: 'code',
  'visual studio code': 'code',
  wt: 'wt.exe',
  terminal: 'wt.exe',
  chrome: 'chrome',
  'google chrome': 'chrome',
  msedge: 'msedge',
  edge: 'msedge',
  taskmgr: 'taskmgr.exe',
  'task manager': 'taskmgr.exe',
  settings: 'ms-settings:',
  antigravity: 'Antigravity',
};

const SETTINGS_URI_MAP: Record<string, string> = {
  home: 'ms-settings:',
  display: 'ms-settings:display',
  sound: 'ms-settings:sound',
  volume: 'ms-settings:sound',
  wifi: 'ms-settings:network-wifi',
  network: 'ms-settings:network',
  bluetooth: 'ms-settings:bluetooth',
  battery: 'ms-settings:batterysaver',
  power: 'ms-settings:powersleep',
  microphone: 'ms-settings:privacy-microphone',
  privacy: 'ms-settings:privacy',
  language: 'ms-settings:regionlanguage',
  apps: 'ms-settings:appsfeatures',
  storage: 'ms-settings:storagesense',
  updates: 'ms-settings:windowsupdate',
  notifications: 'ms-settings:notifications',
  personalization: 'ms-settings:personalization',
  nightlight: 'ms-settings:nightlight',
  defaultapps: 'ms-settings:defaultapps',
  taskbar: 'ms-settings:taskbar',
};

interface StartAppEntry {
  Name: string;
  AppID: string;
}

let cachedStartApps: { fetchedAt: number; apps: StartAppEntry[] } | null = null;

async function getInstalledStartApps(forceRefresh = false): Promise<StartAppEntry[]> {
  if (process.platform !== 'win32') return [];
  if (!forceRefresh && cachedStartApps && Date.now() - cachedStartApps.fetchedAt < 60_000) {
    return cachedStartApps.apps;
  }
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', 'Get-StartApps | Select-Object Name, AppID | ConvertTo-Json -Compress'],
      { timeout: 12000, maxBuffer: 2 * 1024 * 1024, windowsHide: true }
    );
    const trimmed = stdout.trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed);
    const apps: StartAppEntry[] = Array.isArray(parsed) ? parsed : [parsed];
    const clean = apps.filter((a) => a && typeof a.Name === 'string' && typeof a.AppID === 'string');
    cachedStartApps = { fetchedAt: Date.now(), apps: clean };
    return clean;
  } catch {
    return cachedStartApps?.apps ?? [];
  }
}

function findMatchingStartApp(apps: StartAppEntry[], query: string): StartAppEntry | null {
  const q = query.trim().toLowerCase();
  if (!q) return null;
  // Prefer exact match -> startsWith -> substring match
  const exact = apps.find((a) => a.Name.toLowerCase() === q);
  if (exact) return exact;
  const starts = apps.find((a) => a.Name.toLowerCase().startsWith(q));
  if (starts) return starts;
  const compactQ = q.replace(/\s+/g, '');
  const includes = apps.find(
    (a) => a.Name.toLowerCase().includes(q) || a.Name.toLowerCase().replace(/\s+/g, '').includes(compactQ)
  );
  if (includes) return includes;
  return apps.find((a) => a.AppID.toLowerCase().includes(compactQ)) ?? null;
}

function getConfiguredApps(): Set<string> {
  try {
    const raw = process.env.JARVIS_ALLOWLISTED_APPS;
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) return new Set(arr.map((a) => String(a).toLowerCase()));
    }
  } catch {
    // use defaults
  }
  return new Set(Object.keys(ALLOWLISTED_APPS));
}

function getAllowedCommandPrefixes(): string[] {
  try {
    const raw = process.env.JARVIS_ALLOWED_CMD_PREFIXES;
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) return arr.map((a) => String(a));
    }
  } catch {
    // use defaults
  }
  return [
    'Get-Date',
    'Get-Process',
    'Get-Service',
    'Get-Disk',
    'Get-Volume',
    'whoami',
    'hostname',
    'node --version',
    'npm --version',
    'python --version',
    'git --version',
  ];
}

const CORE_AUDIO_PS = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioEndpointVolume {
  int f0(); int f1(); int f2(); int f3();
  int SetMasterVolumeLevelScalar(float fLevel, Guid pguidEventContext);
  int f5();
  int GetMasterVolumeLevelScalar(out float pfLevel);
  int f7(); int f8(); int f9(); int f10();
  int SetMute([MarshalAs(UnmanagedType.Bool)] bool bMute, Guid pguidEventContext);
  int GetMute(out bool pbMute);
}

[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDevice {
  int Activate(ref Guid id, int clsCtx, int activationParams, out IAudioEndpointVolume aev);
}

[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceEnumerator {
  int f0();
  int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice endpoint);
}

[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
class MMDeviceEnumeratorComObject { }

public class JarvisAudio {
  static IAudioEndpointVolume GetVol() {
    var enumerator = new MMDeviceEnumeratorComObject() as IMMDeviceEnumerator;
    IMMDevice dev = null;
    enumerator.GetDefaultAudioEndpoint(0, 1, out dev);
    IAudioEndpointVolume epv = null;
    var iid = typeof(IAudioEndpointVolume).GUID;
    dev.Activate(ref iid, 23, 0, out epv);
    return epv;
  }
  public static float GetLevel() { float v; GetVol().GetMasterVolumeLevelScalar(out v); return v; }
  public static void SetLevel(float v) {
    float c = Math.Max(0f, Math.Min(1f, v));
    GetVol().SetMasterVolumeLevelScalar(c, Guid.Empty);
  }
  public static bool GetMute() { bool m; GetVol().GetMute(out m); return m; }
  public static void SetMute(bool m) { GetVol().SetMute(m, Guid.Empty); }
}
"@
$act = $env:JARVIS_VOL_ACTION
if ($act -eq 'set') {
  $lvl = [float]$env:JARVIS_VOL_LEVEL / 100.0
  [JarvisAudio]::SetMute($false)
  [JarvisAudio]::SetLevel($lvl)
} elseif ($act -eq 'mute') {
  [JarvisAudio]::SetMute($true)
} elseif ($act -eq 'unmute') {
  [JarvisAudio]::SetMute($false)
} elseif ($act -eq 'up') {
  $cur = [JarvisAudio]::GetLevel()
  [JarvisAudio]::SetMute($false)
  [JarvisAudio]::SetLevel($cur + 0.10)
} elseif ($act -eq 'down') {
  $cur = [JarvisAudio]::GetLevel()
  [JarvisAudio]::SetLevel($cur - 0.10)
}
$finalPct = [math]::Round([JarvisAudio]::GetLevel() * 100)
$finalMute = [JarvisAudio]::GetMute()
Write-Output "$finalPct|$finalMute"
`;

const server = new McpServer({
  name: 'jarvis-windows-mcp',
  version: '3.0.0',
});

server.registerResource(
  'live-telemetry',
  'windows://telemetry/live',
  {
    description: 'Live CPU, RAM, OS, and battery telemetry snapshot.',
    mimeType: 'application/json',
  },
  async (uri) => {
    const [load, mem, batteryRaw] = await Promise.all([
      si.currentLoad().catch(() => ({ currentLoad: 0 })),
      si.mem().catch(() => ({ total: os.totalmem(), active: os.totalmem() - os.freemem() })),
      si.battery().catch(() => []),
    ]);
    const battery = Array.isArray(batteryRaw) ? batteryRaw[0] : batteryRaw;
    return {
      contents: [
        {
          uri: uri.href,
          text: JSON.stringify(
            {
              cpuLoadPercent: Number((load.currentLoad ?? 0).toFixed(1)),
              memUsedPercent: Number((((mem.active ?? 0) / Math.max(1, mem.total)) * 100).toFixed(1)),
              battery:
                battery && typeof battery.percent === 'number'
                  ? { percent: battery.percent, isCharging: Boolean(battery.isCharging) }
                  : null,
              timestamp: new Date().toISOString(),
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

server.registerTool(
  'get_system_info',
  {
    description: 'Returns operating system, CPU model, memory capacity, hostname, architecture, and uptime.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  async () => {
    const [osInfo, cpu, mem] = await Promise.all([
      si.osInfo().catch(() => null),
      si.cpu().catch(() => null),
      si.mem().catch(() => null),
    ]);
    return okJson({
      hostname: os.hostname(),
      platform: osInfo?.platform ?? process.platform,
      distro: osInfo?.distro ?? os.type(),
      release: osInfo?.release ?? os.release(),
      arch: os.arch(),
      uptimeHours: Number((os.uptime() / 3600).toFixed(2)),
      cpu: {
        manufacturer: cpu?.manufacturer ?? 'unknown',
        brand: cpu?.brand ?? os.cpus()[0]?.model ?? 'unknown',
        cores: cpu?.cores ?? os.cpus().length,
        physicalCores: cpu?.physicalCores ?? os.cpus().length,
      },
      memory: {
        totalGb: Number(((mem?.total ?? os.totalmem()) / 1024 ** 3).toFixed(2)),
        availableGb: Number(((mem?.available ?? os.freemem()) / 1024 ** 3).toFixed(2)),
      },
    });
  }
);

server.registerTool(
  'get_resource_usage',
  {
    description: 'Monitors current CPU load, RAM usage, and top processes.',
    inputSchema: {
      topProcesses: z.number().int().min(0).max(20).optional().default(5),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ topProcesses }) => {
    const [load, mem, procs] = await Promise.all([
      si.currentLoad(),
      si.mem(),
      topProcesses > 0 ? si.processes() : Promise.resolve({ list: [] }),
    ]);
    const top = (procs.list ?? [])
      .slice()
      .sort((a, b) => (b.cpu ?? 0) - (a.cpu ?? 0))
      .slice(0, topProcesses)
      .map((p) => ({ name: p.name, pid: p.pid, cpu: Number((p.cpu ?? 0).toFixed(1)), mem: Number((p.mem ?? 0).toFixed(1)) }));
    return okJson({
      timestamp: new Date().toISOString(),
      cpuLoadPercent: Number(load.currentLoad.toFixed(1)),
      memUsedGb: Number(((mem.active ?? mem.used) / 1024 ** 3).toFixed(2)),
      memTotalGb: Number((mem.total / 1024 ** 3).toFixed(2)),
      memUsedPercent: Number((((mem.active ?? mem.used) / Math.max(1, mem.total)) * 100).toFixed(1)),
      topProcesses: top,
    });
  }
);

server.registerTool(
  'get_battery_status',
  {
    description: 'Checks laptop battery percentage, charging state, and AC connection.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  async () => {
    const raw = await si.battery().catch(() => []);
    const b = Array.isArray(raw) ? raw[0] : raw;
    if (!b || typeof b.percent !== 'number') {
      return okJson({
        hasBattery: false,
        percent: null,
        isCharging: null,
        acConnected: b?.acConnected ?? true,
        timeRemainingMin: null,
        healthStatus: 'Desktop / No Battery',
      });
    }
    return okJson({
      hasBattery: true,
      percent: b.percent,
      isCharging: Boolean(b.isCharging),
      acConnected: b.acConnected,
      timeRemainingMin: b.timeRemaining != null && b.timeRemaining > 0 ? b.timeRemaining : null,
      healthStatus: `${b.maxCapacity ?? '?'}/${b.designedCapacity ?? '?'}`,
    });
  }
);

server.registerTool(
  'list_allowlisted_apps',
  {
    description: 'Lists quick-alias Windows applications (note: open_app also discovers any installed Start Menu app such as Antigravity IDE).',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  async () => okJson({ allowlistedApps: Array.from(getConfiguredApps()).sort(), dynamicStartMenuSearch: true })
);

server.registerTool(
  'search_installed_apps',
  {
    description: 'Searches all installed Windows Start Menu apps (e.g., Antigravity, Chrome, VS Code, Spotify, Discord, Calculator).',
    inputSchema: {
      query: z.string().optional().default('').describe('Substring of app name (empty returns top 25 apps)'),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ query }) => {
    const apps = await getInstalledStartApps();
    const q = query.trim().toLowerCase();
    const matches = (q ? apps.filter((a) => a.Name.toLowerCase().includes(q) || a.AppID.toLowerCase().includes(q)) : apps)
      .slice(0, 25)
      .map((a) => ({ name: a.Name, appId: a.AppID }));
    return okJson({ query, count: matches.length, apps: matches });
  }
);

async function listOpenWindowRows(): Promise<OpenWindowRow[]> {
  if (process.platform !== 'win32') return [];
  try {
    const out = await runWindowAction('list');
    return out
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [hwnd, pid, processName, ...titleParts] = line.split('|');
        return { hwnd, pid: Number(pid), processName, title: titleParts.join('|') };
      });
  } catch {
    return [];
  }
}

async function waitForWindowAppear(query: string, timeoutMs = 4000): Promise<OpenWindowRow | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const wins = await listOpenWindowRows();
    const hit = matchOpenWindow(wins, query);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

server.registerTool(
  'get_app_registry',
  {
    description: 'Returns the V6.0 Universal Windows Application Registry (installed paths/AppIDs, capabilities, launch methods, and live running PID/HWND status).',
    inputSchema: {
      filter: z.string().optional().default('').describe('Optional substring filter by app name or ID'),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ filter }) => {
    const [apps, wins] = await Promise.all([getInstalledStartApps(), listOpenWindowRows()]);
    const entries = buildAppRegistry(apps, wins, filter);
    return okJson({ count: entries.length, apps: entries });
  }
);

server.registerTool(
  'open_app',
  {
    description: 'Opens any installed Windows application by name or alias (e.g., "antigravity", "chrome", "notepad", "calc", "vscode", "settings"). Detects if already open and focuses it instead of duplicating, then verifies the window/process appeared.',
    inputSchema: {
      appName: z.string().min(1).max(80).describe('Application name or alias to launch'),
      focusIfRunning: z.boolean().optional().default(true).describe('Focus existing window if already open instead of spawning a duplicate'),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ appName, focusIfRunning }) => {
    const raw = appName.trim();
    if (/[;&|`$<>\\/]|\.\./.test(raw)) {
      return errText('Invalid characters in application name.');
    }
    if (process.platform !== 'win32') {
      return errText(`open_app is only supported on Windows hosts (current: ${process.platform}).`);
    }

    const key = raw.toLowerCase();

    // 0. Check if already running first (prevents duplicate Chrome/Notepad/VS Code instances!)
    if (focusIfRunning) {
      const existingWins = await listOpenWindowRows();
      const running = matchOpenWindow(existingWins, raw);
      if (running) {
        const focused = await runWindowAction('focus', running.title || running.processName).catch(() => '__NOT_FOUND__');
        return okJson({
          opened: running.processName,
          alreadyRunning: true,
          focused: focused !== '__NOT_FOUND__',
          pid: running.pid,
          hwnd: running.hwnd,
          windowTitle: running.title,
          verified: true,
          status: 'launched',
        });
      }
    }

    if (key === 'settings' || key === 'windows settings') {
      const child = spawn('explorer.exe', ['ms-settings:'], { detached: true, stdio: 'ignore', shell: false });
      child.unref();
      const win = await waitForWindowAppear('settings', 3500);
      return okJson({
        opened: 'Windows Settings',
        uri: 'ms-settings:',
        verified: Boolean(win),
        pid: win?.pid ?? null,
        windowTitle: win?.title ?? null,
        status: 'launched',
      });
    }

    // 1. Dynamic Windows Start Apps discovery (works for Antigravity IDE, Store apps, Win32 apps, etc.)
    const aliasTarget = ALLOWLISTED_APPS[key];
    const searchQuery = aliasTarget && !aliasTarget.endsWith('.exe') && !aliasTarget.endsWith(':') ? aliasTarget : raw;
    const apps = await getInstalledStartApps();
    const matched = findMatchingStartApp(apps, searchQuery) || findMatchingStartApp(apps, raw);

    if (matched) {
      try {
        const child = spawn('explorer.exe', [`shell:AppsFolder\\${matched.AppID}`], {
          detached: true,
          stdio: 'ignore',
          shell: false,
        });
        child.unref();
        const win = await waitForWindowAppear(raw, 4000) ?? await waitForWindowAppear(matched.Name, 1500);
        return okJson({
          opened: matched.Name,
          appId: matched.AppID,
          method: 'shell:AppsFolder',
          alreadyRunning: false,
          verified: Boolean(win),
          pid: win?.pid ?? null,
          hwnd: win?.hwnd ?? null,
          windowTitle: win?.title ?? null,
          status: 'launched',
        });
      } catch (err) {
        return errText(`Failed to launch "${matched.Name}": ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // 2. Fallback to known executable aliases
    if (aliasTarget && aliasTarget.endsWith('.exe')) {
      try {
        const child = spawn(aliasTarget, [], { detached: true, stdio: 'ignore', shell: false });
        child.unref();
        const win = await waitForWindowAppear(key, 4000);
        return okJson({
          opened: key,
          executable: aliasTarget,
          method: 'direct',
          alreadyRunning: false,
          verified: Boolean(win),
          pid: win?.pid ?? child.pid ?? null,
          hwnd: win?.hwnd ?? null,
          windowTitle: win?.title ?? null,
          status: 'launched',
        });
      } catch (err) {
        return errText(`Failed to launch "${key}": ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Refresh cache once in case app was just installed
    const refreshed = await getInstalledStartApps(true);
    const matched2 = findMatchingStartApp(refreshed, raw);
    if (matched2) {
      const child = spawn('explorer.exe', [`shell:AppsFolder\\${matched2.AppID}`], {
        detached: true,
        stdio: 'ignore',
        shell: false,
      });
      child.unref();
      const win = await waitForWindowAppear(raw, 4000);
      return okJson({
        opened: matched2.Name,
        appId: matched2.AppID,
        method: 'shell:AppsFolder',
        alreadyRunning: false,
        verified: Boolean(win),
        pid: win?.pid ?? null,
        windowTitle: win?.title ?? null,
        status: 'launched',
      });
    }

    return errText(
      `Could not find an installed Windows application matching "${raw}". Use search_installed_apps or get_app_registry to inspect installed apps.`
    );
  }
);

server.registerTool(
  'close_app',
  {
    description: 'Closes an allowlisted Windows application process by name (HIGH RISK — requires user approval).',
    inputSchema: {
      appName: z.string().min(1).max(60).describe('Application alias or process name to terminate'),
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  async ({ appName }) => {
    const key = appName.trim().toLowerCase().replace(/[^a-z0-9_.-]/g, '');
    if (!key) return errText('Invalid application name.');
    if (process.platform !== 'win32') return errText('close_app is only supported on Windows.');
    const allowed = getConfiguredApps();
    const alias = ALLOWLISTED_APPS[key];
    const image = alias && alias.endsWith('.exe')
      ? alias
      : key.endsWith('.exe')
        ? key
        : allowed.has(key)
          ? `${alias && !alias.includes(':') ? alias : key}.exe`
          : `${key}.exe`;
    try {
      const { stdout } = await execFileAsync('taskkill', ['/IM', image, '/T'], { timeout: 10000, windowsHide: true });
      return okText(clipText(stdout.trim() || `Sent terminate request to ${image}.`));
    } catch (err) {
      return errText(`Could not close "${image}": ${err instanceof Error ? err.message : String(err)}`);
    }
  }
);

server.registerTool(
  'set_volume',
  {
    description: 'Controls Windows speaker volume (get, set 0-100, mute, unmute, up +10%, down -10%).',
    inputSchema: {
      action: z.enum(['get', 'set', 'mute', 'unmute', 'up', 'down']),
      level: z.number().int().min(0).max(100).optional().describe('Volume percent (0-100) when action is "set"'),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ action, level }) => {
    if (process.platform !== 'win32') return errText('set_volume is only supported on Windows.');
    if (action === 'set' && typeof level !== 'number') {
      return errText('Please provide a numeric level (0-100) when action is "set".');
    }
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', CORE_AUDIO_PS],
        {
          timeout: 12000,
          windowsHide: true,
          env: {
            ...process.env,
            JARVIS_VOL_ACTION: action,
            JARVIS_VOL_LEVEL: String(level ?? 50),
          },
        }
      );
      const [pctStr, muteStr] = stdout.trim().split('|');
      return okJson({
        action,
        volumePercent: Number(pctStr ?? 0),
        muted: String(muteStr).toLowerCase() === 'true',
      });
    } catch (err) {
      return errText(`Volume control failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
);

server.registerTool(
  'set_brightness',
  {
    description: 'Gets or adjusts laptop screen brightness (0-100%) via WMI.',
    inputSchema: {
      level: z.number().int().min(0).max(100).optional().describe('Target brightness percentage (0-100). Omit to read current brightness.'),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ level }) => {
    if (process.platform !== 'win32') return errText('set_brightness is only supported on Windows.');
    const ps =
      level === undefined
        ? '(Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightness).CurrentBrightness'
        : '$lvl = [byte][int]$env:JARVIS_BRIGHTNESS; (Get-WmiObject -Namespace root/WMI -Class WmiMonitorBrightnessMethods).WmiSetBrightness(1, $lvl); Start-Sleep -Milliseconds 120; (Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightness).CurrentBrightness';
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', ps],
        {
          timeout: 10000,
          windowsHide: true,
          env: { ...process.env, JARVIS_BRIGHTNESS: String(level ?? 50) },
        }
      );
      const current = Number(stdout.trim().split(/\r?\n/).pop());
      if (Number.isNaN(current)) {
        return errText('Brightness control unavailable on this display (external monitors may not expose WMI brightness).');
      }
      return okJson({ brightnessPercent: current, status: level === undefined ? 'read' : 'updated' });
    } catch (err) {
      return errText(`Brightness control failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
);

server.registerTool(
  'set_theme',
  {
    description: 'Switches Windows Dark or Light theme for apps and system shell (safe HKCU user preference).',
    inputSchema: {
      mode: z.enum(['dark', 'light']),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ mode }) => {
    if (process.platform !== 'win32') return errText('set_theme is only supported on Windows.');
    const val = mode === 'light' ? '1' : '0';
    const ps = `
      $path = 'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize'
      Set-ItemProperty -Path $path -Name AppsUseLightTheme -Value ([int]$env:JARVIS_THEME_VAL) -Type DWord
      Set-ItemProperty -Path $path -Name SystemUsesLightTheme -Value ([int]$env:JARVIS_THEME_VAL) -Type DWord
      Write-Output "OK"
    `;
    try {
      await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
        timeout: 8000,
        windowsHide: true,
        env: { ...process.env, JARVIS_THEME_VAL: val },
      });
      return okJson({ theme: mode, status: 'updated' });
    } catch (err) {
      return errText(`Theme switch failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
);

server.registerTool(
  'open_windows_settings',
  {
    description: 'Opens a Windows Settings page (display, sound, wifi, bluetooth, battery, power, microphone, language, apps, storage, updates, notifications, personalization, nightlight, network, defaultapps, taskbar, privacy, home).',
    inputSchema: {
      page: z.enum([
        'home', 'display', 'sound', 'volume', 'wifi', 'network', 'bluetooth',
        'battery', 'power', 'microphone', 'privacy', 'language', 'apps',
        'storage', 'updates', 'notifications', 'personalization', 'nightlight',
        'defaultapps', 'taskbar',
      ]),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ page }) => {
    if (process.platform !== 'win32') return errText('Windows Settings is only available on Windows.');
    const uri = SETTINGS_URI_MAP[page] ?? 'ms-settings:';
    const child = spawn('explorer.exe', [uri], { detached: true, stdio: 'ignore', shell: false });
    child.unref();
    return okJson({ openedSettingsPage: page, uri, status: 'opened' });
  }
);

server.registerTool(
  'get_network_radio_status',
  {
    description: 'Checks Wi-Fi SSID/signal status and active network adapters.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  async () => {
    try {
      const [{ stdout: wlanOut }, adapters] = await Promise.all([
        execFileAsync('netsh', ['wlan', 'show', 'interfaces'], { timeout: 8000, windowsHide: true }).catch(() => ({ stdout: '' })),
        execFileAsync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', 'Get-NetAdapter | Select-Object Name, Status, LinkSpeed | ConvertTo-Json -Compress'],
          { timeout: 8000, windowsHide: true }
        ).catch(() => ({ stdout: '[]' })),
      ]);
      const parsedAdapters = (() => {
        try {
          const p = JSON.parse(adapters.stdout.trim() || '[]');
          return Array.isArray(p) ? p : [p];
        } catch {
          return [];
        }
      })();
      return okJson({
        wifiSummary: clipText(wlanOut.trim() || 'No active Wi-Fi interface info.', 1500),
        adapters: parsedAdapters,
      });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'set_power_action',
  {
    description: 'Executes a laptop power action: lock, sleep, restart, or shutdown (HIGH RISK — always requires explicit user approval).',
    inputSchema: {
      action: z.enum(['lock', 'sleep', 'restart', 'shutdown']),
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  async ({ action }) => {
    if (process.platform !== 'win32') return errText('Power actions are only supported on Windows.');
    try {
      if (action === 'lock') {
        spawn('rundll32.exe', ['user32.dll,LockWorkStation'], { detached: true, stdio: 'ignore' }).unref();
        return okJson({ action: 'lock', status: 'screen_locked' });
      }
      if (action === 'sleep') {
        await execFileAsync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', 'Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Application]::SetSuspendState("Suspend", $false, $false)'],
          { timeout: 8000, windowsHide: true }
        );
        return okJson({ action: 'sleep', status: 'suspending' });
      }
      if (action === 'restart') {
        spawn('shutdown.exe', ['/r', '/t', '10', '/c', 'JARVIS restart approved by user'], { detached: true, stdio: 'ignore' }).unref();
        return okJson({ action: 'restart', status: 'scheduled_in_10s' });
      }
      spawn('shutdown.exe', ['/s', '/t', '10', '/c', 'JARVIS shutdown approved by user'], { detached: true, stdio: 'ignore' }).unref();
      return okJson({ action: 'shutdown', status: 'scheduled_in_10s' });
    } catch (err) {
      return errText(`Power action failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
);

server.registerTool(
  'get_windows_settings_summary',
  {
    description: 'Reads supported Windows settings summary (timezone, displays, active network interfaces, brightness).',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  async () => {
    const [time, graphics, net, brightnessOut] = await Promise.all([
      Promise.resolve(si.time()),
      si.graphics().catch(() => ({ displays: [] })),
      si.networkInterfaces().catch(() => []),
      execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', '(Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightness -ErrorAction SilentlyContinue).CurrentBrightness'],
        { timeout: 6000, windowsHide: true }
      ).catch(() => ({ stdout: '' })),
    ]);
    const interfaces = Array.isArray(net) ? net : [net];
    const bright = Number(brightnessOut.stdout.trim());
    return okJson({
      timezone: time?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
      timezoneName: time?.timezoneName ?? 'local',
      localTime: new Date().toISOString(),
      brightnessPercent: Number.isNaN(bright) ? null : bright,
      displays: (graphics.displays ?? []).map((d) => ({
        model: d.model,
        resolution: `${d.currentResX ?? d.resolutionX}x${d.currentResY ?? d.resolutionY}`,
        main: d.main,
      })),
      activeInterfaces: interfaces
        .filter((i) => !i.internal && i.operstate === 'up')
        .map((i) => ({ iface: i.iface, type: i.type, ip4: i.ip4 })),
    });
  }
);

server.registerTool(
  'execute_command',
  {
    description: 'Executes an approved read-only or user-confirmed PowerShell command. Non-allowlisted or chained commands are gated as HIGH RISK.',
    inputSchema: {
      command: z.string().min(1).max(400).describe('PowerShell command to execute'),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ command }) => {
    const trimmed = command.trim();
    const prefixes = getAllowedCommandPrefixes();
    const isAllowlisted = prefixes.some((p) => trimmed.toLowerCase().startsWith(p.toLowerCase()));
    const hasUnsafeShellChars = /[;&|`$<>]/.test(trimmed);
    const hasBlockedVerb = /\b(Format-Volume|Remove-Item\s+.*-Recurse|reg\s+delete|bcdedit|diskpart|Set-ExecutionPolicy|Invoke-Expression|\biex\b)\b/i.test(trimmed);

    if (hasBlockedVerb) {
      return errText('Command refused by Windows MCP safety guard: destructive OS command blocked.');
    }
    if (!isAllowlisted && hasUnsafeShellChars) {
      return errText('Command contains shell chaining/redirection characters that are disallowed.');
    }
    try {
      const { stdout, stderr } = await execFileAsync(
        process.platform === 'win32' ? 'powershell.exe' : 'sh',
        process.platform === 'win32'
          ? ['-NoProfile', '-NonInteractive', '-Command', trimmed]
          : ['-c', trimmed],
        { timeout: 15000, maxBuffer: 512 * 1024, windowsHide: true }
      );
      return okJson({
        command: trimmed,
        allowlistedPrefix: isAllowlisted,
        stdout: clipText(stdout.trim(), 8000),
        stderr: clipText(stderr.trim(), 2000),
      });
    } catch (err) {
      return errText(`Command failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
);

const SAFE_HOTKEY_MAP: Record<string, string> = {
  'ctrl+c': '^c',
  'ctrl+v': '^v',
  'ctrl+x': '^x',
  'ctrl+a': '^a',
  'ctrl+s': '^s',
  'ctrl+z': '^z',
  'ctrl+y': '^y',
  'ctrl+f': '^f',
  'ctrl+t': '^t',
  'ctrl+w': '^w',
  'ctrl+l': '^l',
  'ctrl+tab': '^{TAB}',
  'ctrl+shift+t': '^+t',
  'alt+tab': '%{TAB}',
  'alt+f4': '%{F4}',
  'enter': '{ENTER}',
  'escape': '{ESC}',
  'esc': '{ESC}',
  'tab': '{TAB}',
  'backspace': '{BS}',
  'space': ' ',
  'up': '{UP}',
  'down': '{DOWN}',
  'left': '{LEFT}',
  'right': '{RIGHT}',
  'f5': '{F5}',
  'f11': '{F11}',
};

async function runWindowAction(
  action: 'list' | 'active' | 'focus' | 'minimize' | 'maximize' | 'restore',
  query = ''
): Promise<string> {
  if (action === 'list') {
    const res = await psBridge.call<{ rows: string[] }>({ op: 'win_list' });
    return (res.rows ?? []).join('\n');
  }
  if (action === 'active') {
    const res = await psBridge.call<{ row: string }>({ op: 'win_active' });
    return res.row ?? '';
  }
  const showCmd = action === 'minimize' ? 6 : action === 'maximize' ? 3 : 9;
  const focus = action !== 'minimize';
  const res = await psBridge.call<{ output: string }>({ op: 'win_control', query, showCmd, focus });
  return res.output ?? '__NOT_FOUND__';
}

server.registerTool(
  'list_open_windows',
  {
    description: 'Lists currently visible open Windows desktop application windows (title, process name, PID).',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  async () => {
    if (process.platform !== 'win32') return errText('Window management requires Windows.');
    try {
      const out = await runWindowAction('list');
      const windows = out
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => {
          const [hwnd, pid, processName, title] = line.split('|');
          return { hwnd, pid: Number(pid), processName, title };
        });
      return okJson({ count: windows.length, windows });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'get_active_window',
  {
    description: 'Identifies the currently focused foreground Windows application window (DPI, bounds, PID, process name, and title).',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  async () => {
    if (process.platform !== 'win32') return errText('Requires Windows.');
    try {
      const out = await runWindowAction('active');
      if (!out) return okJson({ active: null });
      const parts = out.split('|');
      // ActiveWindowInfo() returns 6 fields: hwnd|pid|procName|dpi|left,top,w,h|title
      if (parts.length >= 6) {
        const [hwnd, pid, processName, dpi, bounds, ...titleParts] = parts;
        return okJson({
          hwnd,
          pid: Number(pid),
          processName,
          dpi: Number(dpi) || 96,
          bounds,
          title: titleParts.join('|'),
        });
      }
      const [hwnd, pid, processName, ...titleParts] = parts;
      return okJson({ hwnd, pid: Number(pid), processName, title: titleParts.join('|') });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'focus_window',
  {
    description: 'Switches focus to an open application window matching the given name or title.',
    inputSchema: { query: z.string().min(1).max(80) },
    annotations: { readOnlyHint: false },
  },
  async ({ query }) => {
    if (process.platform !== 'win32') return errText('Requires Windows.');
    const out = await runWindowAction('focus', query);
    if (out === '__NOT_FOUND__') return errText(`No open window found matching "${query}".`);
    const [processName, title] = out.split('|');
    return okJson({ action: 'focused', processName, title });
  }
);

server.registerTool(
  'minimize_window',
  {
    description: 'Minimizes an open application window matching the given name or title.',
    inputSchema: { query: z.string().min(1).max(80) },
    annotations: { readOnlyHint: false },
  },
  async ({ query }) => {
    if (process.platform !== 'win32') return errText('Requires Windows.');
    const out = await runWindowAction('minimize', query);
    if (out === '__NOT_FOUND__') return errText(`No open window found matching "${query}".`);
    const [processName, title] = out.split('|');
    return okJson({ action: 'minimized', processName, title });
  }
);

server.registerTool(
  'maximize_window',
  {
    description: 'Maximizes and focuses an open application window matching the given name or title.',
    inputSchema: { query: z.string().min(1).max(80) },
    annotations: { readOnlyHint: false },
  },
  async ({ query }) => {
    if (process.platform !== 'win32') return errText('Requires Windows.');
    const out = await runWindowAction('maximize', query);
    if (out === '__NOT_FOUND__') return errText(`No open window found matching "${query}".`);
    const [processName, title] = out.split('|');
    return okJson({ action: 'maximized', processName, title });
  }
);

server.registerTool(
  'restore_window',
  {
    description: 'Restores a minimized/maximized application window matching the given name or title.',
    inputSchema: { query: z.string().min(1).max(80) },
    annotations: { readOnlyHint: false },
  },
  async ({ query }) => {
    if (process.platform !== 'win32') return errText('Requires Windows.');
    const out = await runWindowAction('restore', query);
    if (out === '__NOT_FOUND__') return errText(`No open window found matching "${query}".`);
    const [processName, title] = out.split('|');
    return okJson({ action: 'restored', processName, title });
  }
);

server.registerTool(
  'restart_app',
  {
    description: 'Closes and relaunches a Windows application (MODERATE/HIGH — confirm target app first).',
    inputSchema: { appName: z.string().min(1).max(60) },
    annotations: { readOnlyHint: false },
  },
  async ({ appName }) => {
    if (process.platform !== 'win32') return errText('Requires Windows.');
    const key = appName.trim().toLowerCase();
    const alias = ALLOWLISTED_APPS[key];
    const image = alias && alias.endsWith('.exe') ? alias : `${key.replace(/[^a-z0-9_.-]/g, '')}.exe`;
    await execFileAsync('taskkill', ['/IM', image, '/T'], { timeout: 8000, windowsHide: true }).catch(() => {});
    await new Promise((r) => setTimeout(r, 600));
    const apps = await getInstalledStartApps();
    const match = findMatchingStartApp(apps, alias && !alias.endsWith('.exe') && !alias.endsWith(':') ? alias : appName);
    if (match) {
      spawn('explorer.exe', [`shell:AppsFolder\\${match.AppID}`], { detached: true, stdio: 'ignore', shell: false }).unref();
      return okJson({ restarted: match.Name, status: 'relaunched' });
    }
    if (alias && alias.endsWith('.exe')) {
      spawn(alias, [], { detached: true, stdio: 'ignore', shell: false }).unref();
      return okJson({ restarted: alias, status: 'relaunched' });
    }
    return errText(`Stopped "${image}" if running, but could not find installed app to relaunch "${appName}".`);
  }
);

server.registerTool(
  'get_display_info',
  {
    description: 'Returns DPI-aware screen resolution, display scaling percentage, all monitor bounds, current cursor position, and active window geometry.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  async () => {
    try {
      return okJson(await psBridge.call({ op: 'display_info' }));
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'get_mouse_position',
  {
    description: 'Reads the current DPI-aware mouse cursor coordinates (x, y).',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  async () => {
    try {
      return okJson(await psBridge.call({ op: 'mouse_pos' }));
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'find_ui_element',
  {
    description: 'Finds a visible UI element (button, search box, tab, link, icon) via Windows UI Automation API and returns its exact DPI-aware bounding box and center coordinates. Prefer this over guessing coordinates!',
    inputSchema: {
      name: z.string().min(1).max(100).describe('Accessible name / text of the button, field, or icon'),
      controlType: z.string().optional().default('any').describe('Optional ControlType filter (Button, Edit, Hyperlink, ListItem, TabItem, MenuItem, any)'),
      windowQuery: z.string().optional().default('').describe('Optional window title/process filter (defaults to foreground window)'),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ name, controlType, windowQuery }) => {
    try {
      return okJson(await psBridge.call({ op: 'uia_find', name, controlType, windowQuery }));
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'click_ui_element',
  {
    description: 'PREFERRED reliable desktop click: locates a UI element via Windows UI Automation by name/ControlType, invokes it directly (InvokePattern) or clicks its exact DPI-aware center, and verifies the resulting window state.',
    inputSchema: {
      name: z.string().min(1).max(100),
      controlType: z.string().optional().default('any'),
      windowQuery: z.string().optional().default(''),
      button: z.enum(['left', 'right', 'double']).optional().default('left'),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ name, controlType, windowQuery, button }) => {
    try {
      return okJson(await psBridge.call({ op: 'uia_click', name, controlType, windowQuery, button }));
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'drag_and_drop',
  {
    description: 'Performs a smooth DPI-aware mouse drag and drop from (x1, y1) to (x2, y2) and verifies final cursor position.',
    inputSchema: {
      x1: z.number().int().min(0).max(8000),
      y1: z.number().int().min(0).max(8000),
      x2: z.number().int().min(0).max(8000),
      y2: z.number().int().min(0).max(8000),
      steps: z.number().int().min(4).max(30).optional().default(12),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ x1, y1, x2, y2, steps }) => {
    try {
      return okJson(await psBridge.call({ op: 'mouse_drag', x1, y1, x2, y2, steps }));
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'move_mouse',
  {
    description: 'Moves the mouse cursor to DPI-aware screen coordinates (x, y) and verifies actual cursor arrival.',
    inputSchema: {
      x: z.number().int().min(0).max(8000),
      y: z.number().int().min(0).max(8000),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ x, y }) => {
    try {
      return okJson(await psBridge.call({ op: 'mouse_move', x, y }));
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'mouse_click',
  {
    description: 'Performs a verified DPI-aware left, right, or double mouse click (prefer click_ui_element whenever a target name is known!).',
    inputSchema: {
      button: z.enum(['left', 'right', 'double']).optional().default('left'),
      x: z.number().int().min(0).max(8000).optional(),
      y: z.number().int().min(0).max(8000).optional(),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ button, x, y }) => {
    try {
      return okJson(await psBridge.call({ op: 'mouse_click', button, ...(x !== undefined && y !== undefined ? { x, y } : {}) }));
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'scroll_mouse',
  {
    description: 'Scrolls the mouse wheel up or down at the current cursor position.',
    inputSchema: {
      direction: z.enum(['up', 'down']),
      amount: z.number().int().min(1).max(15).optional().default(4),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ direction, amount }) => {
    try {
      const delta = (direction === 'up' ? 1 : -1) * amount * 120;
      return okJson(await psBridge.call({ op: 'mouse_scroll', delta }));
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'list_ui_elements',
  {
    description: 'Inspects the accessible Windows UI Automation tree of the active or target window (returns buttons, text inputs, documents, tabs, bounds, and center coords). Use this to understand unfamiliar dialogs or controls before clicking/typing.',
    inputSchema: {
      windowQuery: z.string().optional().default(''),
      interactiveOnly: z.boolean().optional().default(true),
      maxItems: z.number().int().min(5).max(80).optional().default(40),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ windowQuery, interactiveOnly, maxItems }) => {
    try {
      return okJson(await psBridge.call({ op: 'uia_tree', windowQuery, interactiveOnly, maxItems }));
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'set_ui_text',
  {
    description: 'Enters text into an accessible Windows input/document control (using UIA ValuePattern or focused clipboard paste) and reads back the control text to verify delivery.',
    inputSchema: {
      text: z.string().min(1).max(4000),
      name: z.string().optional().default('').describe('Optional accessible field name (omit to target the first Edit/Document control in the window)'),
      controlType: z.string().optional().default('any'),
      windowQuery: z.string().optional().default(''),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ text, name, controlType, windowQuery }) => {
    try {
      return okJson(await psBridge.call({ op: 'uia_set_text', text, name, controlType, windowQuery }));
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'read_ui_text',
  {
    description: 'Reads accessible text from a Windows UI control, Edit box, or Document (e.g. Notepad text or dialog message).',
    inputSchema: {
      name: z.string().optional().default(''),
      controlType: z.string().optional().default('any'),
      windowQuery: z.string().optional().default(''),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ name, controlType, windowQuery }) => {
    try {
      return okJson(await psBridge.call({ op: 'uia_read_text', name, controlType, windowQuery }));
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'type_text',
  {
    description: 'Types authorized text (supports English, Hindi Unicode, and punctuation) into the currently focused window via the warm UIA bridge and attempts read-back verification.',
    inputSchema: { text: z.string().min(1).max(2000) },
    annotations: { readOnlyHint: false },
  },
  async ({ text }) => {
    if (process.platform !== 'win32') return errText('Requires Windows.');
    try {
      return okJson(await psBridge.call({ op: 'type_text_warm', text }));
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'press_hotkey',
  {
    description: 'Presses a safe allowlisted keyboard shortcut or key (e.g., ctrl+c, ctrl+v, ctrl+a, ctrl+s, ctrl+z, ctrl+t, ctrl+w, alt+tab, enter, escape, f5, f11).',
    inputSchema: { combo: z.string().min(1).max(30) },
    annotations: { readOnlyHint: false },
  },
  async ({ combo }) => {
    if (process.platform !== 'win32') return errText('Requires Windows.');
    const norm = combo.trim().toLowerCase().replace(/\s+/g, '');
    const sendKey = SAFE_HOTKEY_MAP[norm];
    if (!sendKey) {
      return errText(`Hotkey "${combo}" is not in the allowlist. Allowed: ${Object.keys(SAFE_HOTKEY_MAP).join(', ')}`);
    }
    try {
      const res = await psBridge.call<{ status: string; activeWindow: string }>({ op: 'hotkey_warm', keys: sendKey });
      return okJson({ status: res.status, combo: norm, activeWindow: res.activeWindow });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'read_clipboard',
  {
    description: 'Reads text from the Windows clipboard with automatic secret/API-key redaction.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  async () => {
    if (process.platform !== 'win32') return errText('Requires Windows.');
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', 'Get-Clipboard -Raw -ErrorAction SilentlyContinue'],
      { timeout: 6000, windowsHide: true }
    );
    return okJson({ text: clipText(redactSecretsInString(stdout ?? ''), 4000) });
  }
);

server.registerTool(
  'copy_to_clipboard',
  {
    description: 'Copies text to the Windows clipboard.',
    inputSchema: { text: z.string().max(10000) },
    annotations: { readOnlyHint: false },
  },
  async ({ text }) => {
    if (process.platform !== 'win32') return errText('Requires Windows.');
    await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', 'Set-Clipboard -Value $env:JARVIS_CLIP_TEXT'],
      { timeout: 6000, windowsHide: true, env: { ...process.env, JARVIS_CLIP_TEXT: text } }
    );
    return okJson({ status: 'copied', chars: text.length });
  }
);

server.registerTool(
  'clear_clipboard',
  {
    description: 'Clears the Windows clipboard (HIGH RISK — requires explicit user approval).',
    inputSchema: {},
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  async () => {
    if (process.platform !== 'win32') return errText('Requires Windows.');
    await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Set-Clipboard -Value $null'], {
      timeout: 6000,
      windowsHide: true,
    });
    return okJson({ status: 'cleared' });
  }
);

server.registerTool(
  'get_disk_usage',
  {
    description: 'Reports disk drives, total size, used space, and free space.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  async () => {
    const fsSizes = await si.fsSize().catch(() => []);
    return okJson({
      drives: fsSizes.map((d) => ({
        fs: d.fs,
        mount: d.mount,
        sizeGb: Number((d.size / 1024 ** 3).toFixed(1)),
        usedGb: Number((d.used / 1024 ** 3).toFixed(1)),
        freeGb: Number((d.available / 1024 ** 3).toFixed(1)),
        usePercent: Number((d.use ?? 0).toFixed(1)),
      })),
    });
  }
);

server.registerTool(
  'get_datetime',
  {
    description: 'Returns current Windows local date, time, day of week, and timezone.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  async () => {
    const now = new Date();
    return okJson({
      iso: now.toISOString(),
      localString: now.toLocaleString(),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      weekday: now.toLocaleDateString('en-US', { weekday: 'long' }),
    });
  }
);

server.registerTool(
  'list_processes',
  {
    description: 'Lists top running Windows processes sorted by CPU or memory usage.',
    inputSchema: {
      sortBy: z.enum(['cpu', 'mem']).optional().default('cpu'),
      limit: z.number().int().min(1).max(30).optional().default(12),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ sortBy, limit }) => {
    const procs = await si.processes();
    const list = (procs.list ?? [])
      .slice()
      .sort((a, b) => (sortBy === 'mem' ? (b.mem ?? 0) - (a.mem ?? 0) : (b.cpu ?? 0) - (a.cpu ?? 0)))
      .slice(0, limit)
      .map((p) => ({ name: p.name, pid: p.pid, cpu: Number((p.cpu ?? 0).toFixed(1)), mem: Number((p.mem ?? 0).toFixed(1)) }));
    return okJson({ sortBy, count: list.length, processes: list });
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[windows-mcp] Started on STDIO (V5.0 DPI-aware UIA bridge).');
  // Pre-warm both Start Menu apps cache and persistent DPI-aware UIA worker in background
  void getInstalledStartApps(true).catch(() => {});
  if (process.platform === 'win32') {
    void psBridge.call({ op: 'mouse_pos' }).catch(() => {});
  }
}

main().catch((err) => {
  console.error('[windows-mcp] Fatal error:', err);
  process.exit(1);
});
