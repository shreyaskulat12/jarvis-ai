import os from 'node:os';
import path from 'node:path';
import type { JarvisConfig } from '../shared/types.js';

export interface FastRouteMatch {
  taskType: string;
  calls: Array<{
    serverId: string;
    toolName: string;
    args: Record<string, unknown>;
  }>;
  formatReply: (
    results: Array<{ rawText: string; isError: boolean }>,
    isHindi: boolean
  ) => string;
}

const HINDI_APP_MAP: Array<[RegExp, string, string]> = [
  [/एंटी\s*ग्रैविटी|एंटिग्रैविटी|antigravity/i, 'antigravity', 'Antigravity'],
  [/व्हाट्सऐप|व्हाट्सएप|वाट्सऐप|वाट्सएप|whatsapp/i, 'whatsapp', 'WhatsApp'],
  [/वीएस\s*कोड|विजुअल\s*स्टूडियो\s*कोड|vscode|vs\s*code/i, 'vscode', 'VS Code'],
  [/क्रोम|गूगल\s*क्रोम|google\s*chrome|chrome/i, 'chrome', 'Chrome'],
  [/माइक्रोसॉफ्ट\s*एज|ms\s*edge|msedge|\bedge\b/i, 'msedge', 'Microsoft Edge'],
  [/नोटपैड|notepad/i, 'notepad', 'Notepad'],
  [/कैलकुलेटर|calculator|\bcalc\b/i, 'calculator', 'Calculator'],
  [/स्पॉटिफाई|spotify/i, 'spotify', 'Spotify'],
  [/डिस्कॉर्ड|discord/i, 'discord', 'Discord'],
  [/फाइल\s*एक्सप्लोरर|फ़ाइल\s*एक्सप्लोरर|explorer/i, 'explorer', 'File Explorer'],
  [/टर्मिनल|terminal|\bwt\b/i, 'terminal', 'Windows Terminal'],
  [/पेंट|mspaint|\bpaint\b/i, 'paint', 'Paint'],
  [/टास्क\s*मैनेजर|task\s*manager|taskmgr/i, 'taskmgr', 'Task Manager'],
  [/विंडोज़?\s*सेटिंग्स|सेटिंग्स|windows\s*settings|\bsettings\b/i, 'settings', 'Windows Settings'],
];

const SETTINGS_KEYWORDS: Array<[RegExp, string, string]> = [
  [/ब्लूटूथ|bluetooth/i, 'bluetooth', 'Bluetooth'],
  [/वाई\s*फाई|वाईफाई|wifi|wi-fi/i, 'wifi', 'Wi-Fi'],
  [/डिस्प्ले|स्क्रीन|display/i, 'display', 'Display'],
  [/साउंड|ऑडियो|आवाज़|आवाज|sound/i, 'sound', 'Sound'],
  [/बैटरी|battery/i, 'battery', 'Battery'],
  [/माइक्रोफोन|माइक|microphone/i, 'microphone', 'Microphone'],
  [/भाषा|लैंग्वेज|language/i, 'language', 'Language'],
  [/अपडेट|updates?/i, 'updates', 'Windows Update'],
  [/स्टोरेज|storage/i, 'storage', 'Storage'],
  [/नाइट\s*लाइट|night\s*light/i, 'nightlight', 'Night Light'],
  [/नेटवर्क|network/i, 'network', 'Network'],
  [/ऐप्स|apps/i, 'apps', 'Apps'],
  [/पर्सनलाइजेशन|personalization/i, 'personalization', 'Personalization'],
];

function safeJson(raw: string): Record<string, unknown> | null {
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Zero-LLM fast-path router for unambiguous single-step laptop commands.
 * Bypasses 2 Gemini round-trips (cutting 4-8 seconds!) while STILL executing every call
 * through McpHost, PermissionManager, Approval Queue, and AuditLog.
 */
export function matchFastCommand(
  rawMessage: string,
  config: JarvisConfig
): FastRouteMatch | null {
  // Strip optional leading wake-word address ("Jarvis, ...", "Hey Jarvis ...", "जार्विस ...")
  // and trailing punctuation so spoken/typed commands match reliably instead of falling through to chat.
  let msg = rawMessage.trim().replace(/[.?!।]+$/g, '').trim();
  const strippedWake = msg.replace(
    /^(?:(?:hey|hi|hello|ok|please)\s+)?(?:jarvis|jarvish|jarvice|javis|जार्विस|जारविस|जाविस|जर्विस|जरविस|ज्यारवीश)(?:\s*[,:\-]\s*|\s+)(?=\S)/i,
    ''
  ).trim();
  if (strippedWake && strippedWake.length < msg.length) {
    msg = strippedWake;
  }
  if (!msg || msg.length > 140) return null;

  // Never hijack multi-step / compound requests ("and", "aur", "और", "then") — EXCEPT known fast combos
  const isBrowserCombo = /^(?:open\s+(?:google|chrome|youtube)\s+and\s+(?:search|find|look\s+up)|search\s+(?:google|youtube))/i.test(msg);
  const isNotepadTypeCombo = /^open\s+notepad\s+and\s+type\s+(.+)$/i.test(msg);
  if (!isBrowserCombo && !isNotepadTypeCombo && /\b(and|then|after|aur|phir)\b|और|फिर/i.test(msg)) return null;

  const lower = msg.toLowerCase();
  const replyLang = config.voice?.replyLanguage ?? 'auto';
  const wantsHindi =
    replyLang === 'hi' || (replyLang === 'auto' && /[\u0900-\u097F]/.test(msg));

  // 0. Instant greetings / wake-word acknowledgment (0ms, never stalls on Gemini!)
  if (
    /^(?:hey|hi|hello|ok|namaste|namaskar|good morning|good afternoon|good evening)?\s*(?:jarvis|jarvish|jarvice|javis|जार्विस|जारविस|जाविस|जर्विस|जरविस|ज्यारवीश)$/i.test(msg) ||
    /^(?:hey|hi|hello|namaste|namaskar|नमस्ते|नमस्कार|हेलो|हैलो|हे जार्विस|हेय जार्विस|हाय जार्विस|हेलो जार्विस)$/i.test(msg)
  ) {
    return {
      taskType: 'general',
      calls: [],
      formatReply: (_r, hi) =>
        hi ? 'जी सर, मैं सुन रहा हूँ। बताइए क्या करना है?' : "Yes, Sir. I'm listening. What do you need?",
    };
  }

  // 1. Battery status
  if (
    /^(?:what(?:'s| is) (?:my )?battery(?: status| level| percentage)?|check battery|battery(?: status| level| percent)?)$/i.test(lower) ||
    /(?:मेरी |मेरे |लैपटॉप की )?बैटरी(?: कितनी है| स्टेटस| बताओ| चेक करो)?$/i.test(msg)
  ) {
    return {
      taskType: 'system_ops',
      calls: [{ serverId: 'windows', toolName: 'get_battery_status', args: {} }],
      formatReply: ([r], hi) => {
        if (r.isError) return r.rawText;
        const d = safeJson(r.rawText);
        if (!d || d.hasBattery === false) {
          return hi ? 'सर, इस सिस्टम में बैटरी नहीं मिली (एसी पावर)।' : 'No battery detected (AC power), Sir.';
        }
        const pct = d.percent;
        const chg = d.isCharging;
        return hi
          ? `सर, बैटरी ${pct}% चार्ज है${chg ? ' और चार्ज हो रही है' : ' (चार्जर नहीं लगा है)'}।`
          : `Battery is at ${pct}%${chg ? ' and charging' : ' on battery power'}, Sir.`;
      },
    };
  }

  // 2. CPU / RAM / Resource usage
  if (
    /^(?:cpu|ram|system status|check (?:cpu|ram|system)|resource usage|how(?:'s| is) my (?:cpu|ram|laptop))$/i.test(lower) ||
    /^(?:सीपीयू|रैम|सिस्टम स्टेटस|सिस्टम चेक करो)(?: बताओ)?$/i.test(msg)
  ) {
    return {
      taskType: 'system_ops',
      calls: [{ serverId: 'windows', toolName: 'get_resource_usage', args: { topProcesses: 0 } }],
      formatReply: ([r], hi) => {
        if (r.isError) return r.rawText;
        const d = safeJson(r.rawText);
        if (!d) return r.rawText;
        return hi
          ? `सर, सीपीयू लोड ${d.cpuLoadPercent}% है और रैम ${d.memUsedGb}/${d.memTotalGb} जीबी (${d.memUsedPercent}%) उपयोग में है।`
          : `CPU is at ${d.cpuLoadPercent}% and RAM is ${d.memUsedGb}/${d.memTotalGb} GB (${d.memUsedPercent}%), Sir.`;
      },
    };
  }

  // 3. Volume controls
  if (/^(?:mute|mute (?:volume|sound|audio)|volume mute)$/i.test(lower) || /(?:म्यूट|आवाज़ बंद|आवाज बंद)/i.test(msg)) {
    return {
      taskType: 'system_ops',
      calls: [{ serverId: 'windows', toolName: 'set_volume', args: { action: 'mute' } }],
      formatReply: ([r], hi) => r.isError ? r.rawText : (hi ? 'जी सर, वॉल्यूम म्यूट कर दिया गया है।' : 'Audio muted, Sir.'),
    };
  }
  if (/^(?:unmute|unmute (?:volume|sound|audio))$/i.test(lower) || /(?:अनम्यूट|आवाज़ चालू|आवाज चालू)/i.test(msg)) {
    return {
      taskType: 'system_ops',
      calls: [{ serverId: 'windows', toolName: 'set_volume', args: { action: 'unmute' } }],
      formatReply: ([r], hi) => r.isError ? r.rawText : (hi ? 'जी सर, वॉल्यूम अनम्यूट कर दिया गया है।' : 'Audio unmuted, Sir.'),
    };
  }
  if (/^(?:volume up|increase volume|louder)$/i.test(lower) || /(?:वॉल्यूम|आवाज़|आवाज)\s*(?:बढ़ाओ|ज़्यादा|ज्यादा|तेज|तेज़)/i.test(msg)) {
    return {
      taskType: 'system_ops',
      calls: [{ serverId: 'windows', toolName: 'set_volume', args: { action: 'up' } }],
      formatReply: ([r], hi) => {
        if (r.isError) return r.rawText;
        const d = safeJson(r.rawText);
        return hi ? `जी सर, वॉल्यूम ${d?.volumePercent ?? ''}% कर दिया।` : `Volume raised to ${d?.volumePercent ?? ''}%, Sir.`;
      },
    };
  }
  if (/^(?:volume down|decrease volume|quieter|lower volume)$/i.test(lower) || /(?:वॉल्यूम|आवाज़|आवाज)\s*(?:कम|धीमा|नीचे)/i.test(msg)) {
    return {
      taskType: 'system_ops',
      calls: [{ serverId: 'windows', toolName: 'set_volume', args: { action: 'down' } }],
      formatReply: ([r], hi) => {
        if (r.isError) return r.rawText;
        const d = safeJson(r.rawText);
        return hi ? `जी सर, वॉल्यूम ${d?.volumePercent ?? ''}% कर दिया।` : `Volume lowered to ${d?.volumePercent ?? ''}%, Sir.`;
      },
    };
  }
  const volMatch = msg.match(/(?:volume|वॉल्यूम|आवाज़|आवाज)[^\d]{0,12}(\d{1,3})/i);
  if (volMatch) {
    const level = Math.max(0, Math.min(100, Number(volMatch[1])));
    return {
      taskType: 'system_ops',
      calls: [{ serverId: 'windows', toolName: 'set_volume', args: { action: 'set', level } }],
      formatReply: ([r], hi) => {
        if (r.isError) return r.rawText;
        const d = safeJson(r.rawText);
        return hi ? `जी सर, वॉल्यूम ${d?.volumePercent ?? level}% सेट कर दिया गया है।` : `Volume set to ${d?.volumePercent ?? level}%, Sir.`;
      },
    };
  }

  // 4. Brightness controls
  const brightMatch = msg.match(/(?:brightness|ब्राइटनेस|चमक)[^\d]{0,12}(\d{1,3})/i);
  if (brightMatch) {
    const level = Math.max(0, Math.min(100, Number(brightMatch[1])));
    return {
      taskType: 'system_ops',
      calls: [{ serverId: 'windows', toolName: 'set_brightness', args: { level } }],
      formatReply: ([r], hi) => {
        if (r.isError) return r.rawText;
        const d = safeJson(r.rawText);
        return hi ? `जी सर, ब्राइटनेस ${d?.brightnessPercent ?? level}% सेट हो गई है।` : `Brightness set to ${d?.brightnessPercent ?? level}%, Sir.`;
      },
    };
  }

  // 5. Dark / Light theme
  if (/dark\s*mode|dark\s*theme|डार्क\s*मोड/i.test(msg)) {
    return {
      taskType: 'system_ops',
      calls: [{ serverId: 'windows', toolName: 'set_theme', args: { mode: 'dark' } }],
      formatReply: ([r], hi) => r.isError ? r.rawText : (hi ? 'जी सर, डार्क मोड चालू कर दिया गया है।' : 'Switched to dark mode, Sir.'),
    };
  }
  if (/light\s*mode|light\s*theme|लाइट\s*मोड/i.test(msg)) {
    return {
      taskType: 'system_ops',
      calls: [{ serverId: 'windows', toolName: 'set_theme', args: { mode: 'light' } }],
      formatReply: ([r], hi) => r.isError ? r.rawText : (hi ? 'जी सर, लाइट मोड चालू कर दिया गया है।' : 'Switched to light mode, Sir.'),
    };
  }

  // 6. Lock / Sleep (still goes through HIGH RISK user approval!)
  if (/\b(?:lock\s+(?:my\s+|the\s+)?(?:laptop|pc|screen|computer)|lock\s+laptop)\b|लैपटॉप\s*लॉक|लॉक\s*(?:माय\s*)?लैपटॉप|स्क्रीन\s*लॉक/i.test(msg)) {
    return {
      taskType: 'system_ops',
      calls: [{ serverId: 'windows', toolName: 'set_power_action', args: { action: 'lock' } }],
      formatReply: ([r], hi) => {
        if (r.isError) return hi ? `सर, लॉक रद्द कर दिया गया (${r.rawText})।` : r.rawText;
        return hi ? 'जी सर, लैपटॉप लॉक कर दिया गया है।' : 'Laptop locked, Sir.';
      },
    };
  }

  // 7. Windows Settings pages
  if (/settings|सेटिंग्स|सेटिंग/i.test(msg)) {
    for (const [re, page, label] of SETTINGS_KEYWORDS) {
      if (re.test(msg)) {
        return {
          taskType: 'system_ops',
          calls: [{ serverId: 'windows', toolName: 'open_windows_settings', args: { page } }],
          formatReply: ([r], hi) =>
            r.isError ? r.rawText : (hi ? `जी सर, ${label} सेटिंग्स खोल दी गई हैं।` : `Opened ${label} settings, Sir.`),
        };
      }
    }
  }

  // 7b. V4.0 Screenshot & Screen Awareness
  if (/^(?:take a |capture |grab )?screenshot|स्क्रीनशॉट/i.test(msg)) {
    return {
      taskType: 'screen_ops',
      calls: [{ serverId: 'screen', toolName: 'capture_screenshot', args: { mode: 'desktop' } }],
      formatReply: ([r], hi) => {
        if (r.isError) return r.rawText;
        const d = safeJson(r.rawText);
        return hi
          ? `जी सर, स्क्रीनशॉट सेव हो गया है (${d?.path ?? 'sandbox/screenshots'})।`
          : `Screenshot captured at ${d?.path ?? 'sandbox/screenshots'}, Sir.`;
      },
    };
  }

  // 7c. V4.0 Disk usage & Python/Toolchain version
  if (/^(?:disk space|disk usage|check disk|storage)$|डिस्क स्पेस/i.test(msg)) {
    return {
      taskType: 'system_ops',
      calls: [{ serverId: 'windows', toolName: 'get_disk_usage', args: {} }],
      formatReply: ([r], hi) => {
        if (r.isError) return r.rawText;
        const d = safeJson(r.rawText) as { drives?: Array<{ mount: string; freeGb: number; sizeGb: number }> } | null;
        const summary = (d?.drives ?? []).map((x) => `${x.mount} ${x.freeGb}/${x.sizeGb} GB free`).join(', ');
        return hi ? `सर, डिस्क स्थिति: ${summary}।` : `Disk status: ${summary}, Sir.`;
      },
    };
  }
  if (/python version|check python|पाइथन वर्जन/i.test(msg)) {
    return {
      taskType: 'developer',
      calls: [{ serverId: 'terminal', toolName: 'check_toolchain', args: {} }],
      formatReply: ([r], hi) => {
        if (r.isError) return r.rawText;
        const d = safeJson(r.rawText);
        return hi ? `सर, पायथन वर्जन: ${d?.python ?? 'unknown'}।` : `Python version: ${d?.python ?? 'unknown'}, Sir.`;
      },
    };
  }

  // 7d. V4.0 Window management
  if (/^(?:list |show )?(?:open )?windows$/i.test(msg)) {
    return {
      taskType: 'system_ops',
      calls: [{ serverId: 'windows', toolName: 'list_open_windows', args: {} }],
      formatReply: ([r], hi) => {
        if (r.isError) return r.rawText;
        const d = safeJson(r.rawText) as { windows?: Array<{ processName: string; title: string }> } | null;
        const top = (d?.windows ?? []).slice(0, 6).map((w) => w.processName).join(', ');
        return hi ? `सर, खुली विंडोज़: ${top}।` : `Open windows: ${top}, Sir.`;
      },
    };
  }
  const winCtrl = msg.match(/^(minimize|maximize|focus|restore)\s+([a-zA-Z0-9 _-]{2,40})$/i);
  if (winCtrl) {
    const verb = winCtrl[1].toLowerCase();
    const query = winCtrl[2].trim();
    const toolName = `${verb}_window`;
    return {
      taskType: 'system_ops',
      calls: [{ serverId: 'windows', toolName, args: { query } }],
      formatReply: ([r], hi) =>
        r.isError ? r.rawText : (hi ? `जी सर, ${query} विंडो ${verb} कर दी गई है।` : `Done — ${verb}d ${query}, Sir.`),
    };
  }

  // 7e. V4.0 Quick File Ops (Latest PDF / Open Downloads / Create folder on Desktop)
  if (/(?:find|get|show)\s+(?:my\s+)?latest\s+pdf|लेटेस्ट\s*पीडीएफ/i.test(msg)) {
    return {
      taskType: 'file_ops',
      calls: [{ serverId: 'files', toolName: 'find_latest_files', args: { dirPath: path.join(os.homedir(), 'Downloads'), extension: '.pdf', limit: 3 } }],
      formatReply: ([r], hi) => {
        if (r.isError) return r.rawText;
        const d = safeJson(r.rawText) as { files?: Array<{ name: string; path: string }> } | null;
        const first = d?.files?.[0];
        if (!first) return hi ? 'सर, Downloads फ़ोल्डर में कोई PDF नहीं मिली।' : 'No PDF files found in Downloads, Sir.';
        return hi ? `सर, सबसे नई PDF है: ${first.name} (${first.path})।` : `Latest PDF in Downloads: ${first.name}, Sir.`;
      },
    };
  }
  if (/^open\s+(?:my\s+)?(downloads|desktop|documents)(?:\s+folder)?$/i.test(msg)) {
    const match = msg.match(/(downloads|desktop|documents)/i)!;
    const folder = match[1].charAt(0).toUpperCase() + match[1].slice(1).toLowerCase();
    return {
      taskType: 'file_ops',
      calls: [{ serverId: 'files', toolName: 'open_file_or_folder', args: { targetPath: path.join(os.homedir(), folder) } }],
      formatReply: ([r], hi) =>
        r.isError ? r.rawText : (hi ? `जी सर, ${folder} फ़ोल्डर खोल दिया गया है।` : `Opened ${folder} folder, Sir.`),
    };
  }
  const mkdirMatch = msg.match(/^create\s+(?:a\s+)?folder\s+(?:(?:named|called)\s+)?["']?([a-zA-Z0-9 _-]{1,50})["']?\s+on\s+(?:my\s+)?desktop$/i);
  if (mkdirMatch) {
    const name = mkdirMatch[1].trim();
    const target = path.join(os.homedir(), 'Desktop', name);
    return {
      taskType: 'file_ops',
      calls: [{ serverId: 'files', toolName: 'create_folder', args: { folderPath: target } }],
      formatReply: ([r], hi) =>
        r.isError ? r.rawText : (hi ? `जी सर, डेस्कटॉप पर "${name}" फ़ोल्डर बन गया है।` : `Created folder "${name}" on Desktop, Sir.`),
    };
  }

  // 7f. V6.0 Fast Compound Combo: Open Notepad and type text (verified via UIA read-back!)
  const notepadTypeMatch = msg.match(/^open\s+notepad\s+and\s+type\s+["']?(.+?)["']?$/i);
  if (notepadTypeMatch) {
    const textToType = notepadTypeMatch[1].trim();
    return {
      taskType: 'desktop_ops',
      calls: [
        { serverId: 'windows', toolName: 'open_app', args: { appName: 'notepad', focusIfRunning: true } },
        { serverId: 'windows', toolName: 'set_ui_text', args: { windowQuery: 'notepad', text: textToType } },
      ],
      formatReply: (results, hi) => {
        const openRes = results[0];
        const typeRes = results[1];
        if (openRes?.isError) return openRes.rawText;
        if (typeRes?.isError) return typeRes.rawText;
        const td = safeJson(typeRes.rawText);
        const verifiedTag = td?.verified ? (hi ? ' (सत्यापित)' : ' (verified)') : '';
        return hi
          ? `जी सर, Notepad खोलकर "${textToType}" टाइप कर दिया गया है${verifiedTag}।`
          : `Opened Notepad and typed "${textToType}"${verifiedTag}, Sir.`;
      },
    };
  }

  // 7g. Playwright Google / YouTube visible browser search & open Google (must run BEFORE generic open_app!)
  const ytMatch = msg.match(/^(?:open\s+youtube\s+(?:and\s+)?search(?:\s+for)?|search\s+youtube\s+for)\s+(.+)$/i);
  if (ytMatch) {
    const q = ytMatch[1].trim();
    return {
      taskType: 'browser_ops',
      calls: [{ serverId: 'browser', toolName: 'browser_search_youtube', args: { query: q, maxResults: 5 } }],
      formatReply: ([r], hi) =>
        r.isError ? r.rawText : (hi ? `जी सर, YouTube पर "${q}" सर्च कर दिया गया है।` : `Searched YouTube for "${q}" in Chrome, Sir.`),
    };
  }
  const formatGoogleReply = (q: string, [r]: Array<{ rawText: string; isError: boolean }>, hi: boolean): string => {
    const d = safeJson(r.rawText) as {
      status?: string;
      message?: string;
      pageUrl?: string;
      count?: number;
      results?: Array<{ title: string; url: string }>;
    } | null;
    if (d?.status === 'captcha_required') {
      return hi
        ? 'सर, Google ने मानव सत्यापन (CAPTCHA) मांगा है। मैंने ऑटोमेशन रोक दिया है और Chrome विंडो सामने रख दी है। कृपया मैनुअल वेरिफिकेशन पूरा करें, फिर "Resume Search" दबाएँ या "resume" बोलें।'
        : (d.message || 'Google requested human verification (CAPTCHA). Automation is paused and Chrome is visible for you to complete it manually. Click "Resume Search" or say "resume" once done.');
    }
    if (r.isError) return r.rawText;
    const items = Array.isArray(d?.results) ? d!.results : [];
    const topTitles = items.slice(0, 5).map((item, i) => `${i + 1}. ${item.title}`).join('\n');
    const url = d?.pageUrl ?? 'https://www.google.com';
    if (items.length === 0) {
      return hi
        ? `सर, Google पेज खुला (${url}), लेकिन कोई सत्यापित परिणाम नहीं मिला।`
        : `Google page opened (${url}), but no verified search results were loaded.`;
    }
    return hi
      ? `जी सर, Google पर "${q}" के ${items.length} सत्यापित परिणाम मिले (${url}):\n${topTitles}`
      : `Verified Google search for "${q}" (${items.length} results at ${url}):\n${topTitles}`;
  };
  const isLocalFileFind = /\b(pdf|pdfs|file|files|folder|folders|document|documents|downloads|desktop|duplicate|duplicates|notes?)\b/i.test(msg);
  const googleSearchMatch =
    msg.match(/^(?:open\s+(?:google|chrome)\s+(?:and\s+)?(?:search|find|look\s+up)(?:\s+(?:google\s+)?for)?|search\s+google\s+for|search\s+google|search\s+on\s+google(?:\s+for)?|search\s+for|search|google|look\s+up)\s+(.+)$/i) ||
    (!isLocalFileFind ? msg.match(/^find\s+(?:me\s+)?((?:the\s+)?(?:latest|recent|best|top)\s+.+|.+?\s+(?:news|tutorials?|courses?|internships?|website|results?))$/i) : null) ||
    msg.match(/^गूगल\s*पर\s+(.+?)\s*(?:सर्च|खोजो|ढूंढो|ढूँढो)/i);
  if (googleSearchMatch) {
    const q = googleSearchMatch[1]
      .replace(/\s+(?:on|in|using)\s+google$/i, '')
      .replace(/\s+करो$/i, '')
      .replace(/^["']|["']$/g, '')
      .trim();
    if (q.length >= 2 && !/^(?:my\s+)?(?:files?|folders?|pdf|desktop|downloads|documents)\b/i.test(q)) {
      return {
        taskType: 'browser_ops',
        calls: [{ serverId: 'browser', toolName: 'browser_search_google', args: { query: q, maxResults: 6 } }],
        formatReply: (res, hi) => formatGoogleReply(q, res, hi),
      };
    }
  }
  if (/^(?:open|launch|go\s+to)\s+google(?:\.com)?$|गूगल\s*खोलो/i.test(msg)) {
    return {
      taskType: 'browser_ops',
      calls: [{ serverId: 'browser', toolName: 'browser_open_chrome', args: { url: 'https://www.google.com' } }],
      formatReply: ([r], hi) => {
        if (r.isError) return r.rawText;
        const d = safeJson(r.rawText) as { url?: string; title?: string } | null;
        return hi
          ? `जी सर, Chrome में Google खोल दिया गया है (${d?.url ?? 'https://www.google.com'})।`
          : `Opened Google in Chrome (${d?.url ?? 'https://www.google.com'}), Sir.`;
      },
    };
  }
  if (/^open\s+youtube$/i.test(msg)) {
    return {
      taskType: 'browser_ops',
      calls: [{ serverId: 'browser', toolName: 'browser_open_chrome', args: { url: 'https://www.youtube.com' } }],
      formatReply: ([r], hi) =>
        r.isError ? r.rawText : (hi ? 'जी सर, Chrome में YouTube खोल दिया गया है।' : 'Opened YouTube in Chrome, Sir.'),
    };
  }

  // 7g. V5.0 Scroll, Go Back, UI Automation Click
  if (/^(?:scroll\s+down|page\s+down)$|नीचे\s*स्क्रॉल/i.test(msg)) {
    return {
      taskType: 'system_ops',
      calls: [{ serverId: 'windows', toolName: 'scroll_mouse', args: { direction: 'down', amount: 5 } }],
      formatReply: ([r], hi) => r.isError ? r.rawText : (hi ? 'जी सर, नीचे स्क्रॉल कर दिया।' : 'Scrolled down, Sir.'),
    };
  }
  if (/^(?:scroll\s+up|page\s+up)$|ऊपर\s*स्क्रॉल/i.test(msg)) {
    return {
      taskType: 'system_ops',
      calls: [{ serverId: 'windows', toolName: 'scroll_mouse', args: { direction: 'up', amount: 5 } }],
      formatReply: ([r], hi) => r.isError ? r.rawText : (hi ? 'जी सर, ऊपर स्क्रॉल कर दिया।' : 'Scrolled up, Sir.'),
    };
  }
  if (/^(?:go\s+back|navigate\s+back)$/i.test(msg)) {
    return {
      taskType: 'browser_ops',
      calls: [{ serverId: 'browser', toolName: 'browser_go_back', args: {} }],
      formatReply: ([r], hi) => r.isError ? r.rawText : (hi ? 'जी सर, पिछले पेज पर वापस आ गए।' : 'Went back one page, Sir.'),
    };
  }
  const clickMatch = msg.match(/^click\s+(?:the\s+|on\s+)?(?:button\s+|link\s+|tab\s+)?["']?([a-zA-Z0-9 _-]{2,50}?)["']?(?:\s+(?:button|link|tab|field|box|icon))?$/i);
  if (clickMatch) {
    const label = clickMatch[1].trim();
    return {
      taskType: 'system_ops',
      calls: [{ serverId: 'windows', toolName: 'click_ui_element', args: { name: label, button: 'left' } }],
      formatReply: ([r], hi) => r.isError
        ? (hi ? `सर, "${label}" बटन नहीं मिला: ${r.rawText}` : r.rawText)
        : (hi ? `जी सर, "${label}" पर क्लिक कर दिया गया है।` : `Clicked "${label}", Sir.`),
    };
  }
  if (/^(?:open|launch|start)\s+(?:my\s+)?browser$/i.test(msg)) {
    return {
      taskType: 'system_ops',
      calls: [{ serverId: 'windows', toolName: 'open_app', args: { appName: 'chrome' } }],
      formatReply: ([r], hi) => r.isError ? r.rawText : (hi ? 'जी सर, Chrome खोल दिया गया है।' : 'Opened Google Chrome, Sir.'),
    };
  }

  // 8. Open App (English + Hindi + Hinglish, zero LLM round-trip!)
  const hasOpenVerb = /\b(open|launch|start)\b|खोलो|ओपन\s*करो|चालू\s*करो|शुरू\s*करो/i.test(msg);
  if (hasOpenVerb && !/\b(call|message|send|email|mail|file|folder)\b|कॉल|मैसेज|फ़ाइल|फाइल|फोल्डर/i.test(msg)) {
    for (const [re, alias, label] of HINDI_APP_MAP) {
      if (re.test(msg)) {
        return {
          taskType: 'system_ops',
          calls: [{ serverId: 'windows', toolName: 'open_app', args: { appName: alias } }],
          formatReply: ([r], hi) =>
            r.isError
              ? (hi ? `सर, ${label} खोलने में समस्या आई: ${r.rawText}` : r.rawText)
              : (hi ? `जी सर, ${label} खोल दिया गया है।` : `Opened ${label}, Sir.`),
        };
      }
    }
    const enMatch = msg.match(/^(?:please\s+)?(?:open|launch|start)\s+(?:my\s+|the\s+)?([a-zA-Z0-9 _-]{2,40})$/i);
    if (enMatch) {
      const appName = enMatch[1].trim();
      return {
        taskType: 'system_ops',
        calls: [{ serverId: 'windows', toolName: 'open_app', args: { appName } }],
        formatReply: ([r], hi) =>
          r.isError
            ? (hi ? `सर, ${appName} नहीं मिला: ${r.rawText}` : r.rawText)
            : (hi ? `जी सर, ${appName} खोल दिया गया है।` : `Opened ${appName}, Sir.`),
      };
    }
  }

  void wantsHindi;
  return null;
}
