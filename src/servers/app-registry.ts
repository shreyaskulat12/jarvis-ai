/**
 * Universal Windows Application Registry for JARVIS V6.0.
 * Maintains known/discovered apps, launch methods, executable hints, capabilities,
 * and live running status (PID / HWND / window title) so JARVIS detects already-open
 * instances instead of launching duplicates unnecessarily.
 */

export interface AppRegistryEntry {
  id: string;
  name: string;
  aliases: string[];
  executablePath: string | null;
  appId: string | null;
  launchMethod: 'appsfolder' | 'executable' | 'uri' | 'unknown';
  capabilities: string[];
  running: boolean;
  pid: number | null;
  hwnd: string | null;
  windowTitle: string | null;
  status: 'running' | 'closed';
}

export interface OpenWindowRow {
  hwnd: string;
  pid: number;
  processName: string;
  title: string;
}

export interface StartAppItem {
  Name: string;
  AppID: string;
}

const KNOWN_APP_DEFS: Array<{
  id: string;
  name: string;
  aliases: string[];
  executableHint: string;
  processNames: string[];
  launchMethod: AppRegistryEntry['launchMethod'];
  capabilities: string[];
}> = [
  {
    id: 'chrome',
    name: 'Google Chrome',
    aliases: ['chrome', 'google chrome', 'browser', 'क्रोम'],
    executableHint: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    processNames: ['chrome'],
    launchMethod: 'executable',
    capabilities: ['browse', 'playwright', 'tabs', 'search', 'download', 'window'],
  },
  {
    id: 'msedge',
    name: 'Microsoft Edge',
    aliases: ['msedge', 'edge', 'microsoft edge', 'एज'],
    executableHint: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    processNames: ['msedge'],
    launchMethod: 'executable',
    capabilities: ['browse', 'tabs', 'window'],
  },
  {
    id: 'vscode',
    name: 'Visual Studio Code',
    aliases: ['vscode', 'vs code', 'code', 'visual studio code', 'वीएस कोड'],
    executableHint: 'code',
    processNames: ['code'],
    launchMethod: 'appsfolder',
    capabilities: ['edit', 'terminal', 'debug', 'project', 'window'],
  },
  {
    id: 'antigravity',
    name: 'Antigravity IDE',
    aliases: ['antigravity', 'antigravity ide', 'एंटीग्रैविटी'],
    executableHint: 'Google.AntigravityIDE',
    processNames: ['antigravity', 'antigravity ide'],
    launchMethod: 'appsfolder',
    capabilities: ['edit', 'ai', 'terminal', 'window'],
  },
  {
    id: 'notepad',
    name: 'Notepad',
    aliases: ['notepad', 'नोटपैड'],
    executableHint: 'notepad.exe',
    processNames: ['notepad'],
    launchMethod: 'executable',
    capabilities: ['type_text', 'read_ui_text', 'save', 'window'],
  },
  {
    id: 'explorer',
    name: 'File Explorer',
    aliases: ['explorer', 'file explorer', 'files', 'फाइल एक्सप्लोरर'],
    executableHint: 'explorer.exe',
    processNames: ['explorer'],
    launchMethod: 'executable',
    capabilities: ['browse_files', 'window'],
  },
  {
    id: 'settings',
    name: 'Windows Settings',
    aliases: ['settings', 'windows settings', 'सेटिंग्स'],
    executableHint: 'ms-settings:',
    processNames: ['systemsettings', 'applicationframehost'],
    launchMethod: 'uri',
    capabilities: ['system_settings', 'window'],
  },
  {
    id: 'calculator',
    name: 'Calculator',
    aliases: ['calc', 'calculator', 'कैलकुलेटर'],
    executableHint: 'calc.exe',
    processNames: ['calculatorapp', 'calculator'],
    launchMethod: 'executable',
    capabilities: ['compute', 'uia', 'window'],
  },
  {
    id: 'terminal',
    name: 'Windows Terminal',
    aliases: ['wt', 'terminal', 'windows terminal', 'powershell', 'cmd', 'टर्मिनल'],
    executableHint: 'wt.exe',
    processNames: ['windowsterminal', 'powershell', 'pwsh', 'cmd'],
    launchMethod: 'executable',
    capabilities: ['shell', 'commands', 'window'],
  },
  {
    id: 'word',
    name: 'Microsoft Word',
    aliases: ['word', 'winword', 'microsoft word'],
    executableHint: 'WINWORD.EXE',
    processNames: ['winword'],
    launchMethod: 'appsfolder',
    capabilities: ['document', 'type_text', 'window'],
  },
  {
    id: 'excel',
    name: 'Microsoft Excel',
    aliases: ['excel', 'microsoft excel'],
    executableHint: 'EXCEL.EXE',
    processNames: ['excel'],
    launchMethod: 'appsfolder',
    capabilities: ['spreadsheet', 'window'],
  },
  {
    id: 'powerpoint',
    name: 'Microsoft PowerPoint',
    aliases: ['powerpoint', 'ppt', 'microsoft powerpoint'],
    executableHint: 'POWERPNT.EXE',
    processNames: ['powerpnt'],
    launchMethod: 'appsfolder',
    capabilities: ['presentation', 'window'],
  },
  {
    id: 'mspaint',
    name: 'Paint',
    aliases: ['paint', 'mspaint', 'पेंट'],
    executableHint: 'mspaint.exe',
    processNames: ['mspaint'],
    launchMethod: 'executable',
    capabilities: ['draw', 'window'],
  },
  {
    id: 'taskmgr',
    name: 'Task Manager',
    aliases: ['taskmgr', 'task manager', 'टास्क मैनेजर'],
    executableHint: 'taskmgr.exe',
    processNames: ['taskmgr'],
    launchMethod: 'executable',
    capabilities: ['monitor', 'window'],
  },
  {
    id: 'whatsapp',
    name: 'WhatsApp',
    aliases: ['whatsapp', 'व्हाट्सऐप', 'व्हाट्सएप'],
    executableHint: 'WhatsApp',
    processNames: ['whatsapp'],
    launchMethod: 'appsfolder',
    capabilities: ['window'],
  },
];

export function matchOpenWindow(
  windows: OpenWindowRow[],
  query: string
): OpenWindowRow | null {
  const q = query.trim().toLowerCase();
  if (!q) return null;
  const known = KNOWN_APP_DEFS.find(
    (d) => d.id === q || d.name.toLowerCase() === q || d.aliases.includes(q)
  );
  if (known) {
    // Prefer matching known process name AND (for ApplicationFrameHost/Settings) title
    for (const w of windows) {
      const pn = w.processName.toLowerCase();
      const wt = w.title.toLowerCase();
      if (known.id === 'settings') {
        if (pn === 'systemsettings' || wt === 'settings') return w;
        continue;
      }
      if (known.id === 'explorer') {
        // Skip invisible/shell desktop Program Manager entries
        if (pn === 'explorer' && wt && !wt.includes('program manager')) return w;
        continue;
      }
      if (known.processNames.some((p) => pn === p || pn.includes(p))) return w;
      if (wt.includes(known.name.toLowerCase())) return w;
    }
    return null;
  }
  return (
    windows.find((w) => w.processName.toLowerCase().includes(q) || w.title.toLowerCase().includes(q)) ??
    null
  );
}

export function buildAppRegistry(
  startApps: StartAppItem[],
  openWindows: OpenWindowRow[],
  extraFilter = ''
): AppRegistryEntry[] {
  const filter = extraFilter.trim().toLowerCase();
  const entries: AppRegistryEntry[] = [];
  const matchedAppIds = new Set<string>();

  for (const def of KNOWN_APP_DEFS) {
    const startHit =
      startApps.find((a) => a.Name.toLowerCase() === def.name.toLowerCase()) ??
      startApps.find((a) => def.aliases.some((al) => a.Name.toLowerCase() === al)) ??
      startApps.find((a) => a.Name.toLowerCase().includes(def.id));
    if (startHit) matchedAppIds.add(startHit.AppID);
    const win = matchOpenWindow(openWindows, def.id);
    const entry: AppRegistryEntry = {
      id: def.id,
      name: startHit?.Name ?? def.name,
      aliases: def.aliases,
      executablePath: def.launchMethod === 'executable' ? def.executableHint : startHit?.AppID ?? def.executableHint,
      appId: startHit?.AppID ?? null,
      launchMethod: startHit ? 'appsfolder' : def.launchMethod,
      capabilities: def.capabilities,
      running: Boolean(win),
      pid: win?.pid ?? null,
      hwnd: win?.hwnd ?? null,
      windowTitle: win?.title ?? null,
      status: win ? 'running' : 'closed',
    };
    if (!filter || entry.name.toLowerCase().includes(filter) || entry.id.includes(filter) || entry.aliases.some((a) => a.includes(filter))) {
      entries.push(entry);
    }
  }

  // Append matching Start Menu apps beyond the core 15
  if (filter) {
    for (const app of startApps) {
      if (matchedAppIds.has(app.AppID)) continue;
      if (app.Name.toLowerCase().includes(filter) || app.AppID.toLowerCase().includes(filter)) {
        const win = matchOpenWindow(openWindows, app.Name);
        entries.push({
          id: app.Name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40),
          name: app.Name,
          aliases: [app.Name.toLowerCase()],
          executablePath: app.AppID,
          appId: app.AppID,
          launchMethod: 'appsfolder',
          capabilities: ['window'],
          running: Boolean(win),
          pid: win?.pid ?? null,
          hwnd: win?.hwnd ?? null,
          windowTitle: win?.title ?? null,
          status: win ? 'running' : 'closed',
        });
      }
      if (entries.length >= 35) break;
    }
  }

  return entries;
}
