import type { McpToolDescriptor } from '../shared/types.js';

const SERVER_KEYWORDS: Array<{ serverId: string; regex: RegExp }> = [
  {
    serverId: 'windows',
    regex: /\b(open|launch|close|restart|app|chrome|code|vscode|notepad|calc|antigravity|whatsapp|window|minimize|maximize|focus|mouse|click|double|drag|scroll|type|keyboard|hotkey|shortcut|clipboard|copy|paste|volume|mute|sound|brightness|dark|light|theme|battery|cpu|ram|memory|disk|storage|wifi|bluetooth|network|settings|lock|sleep|shutdown|display|monitor|dpi|cursor|button)\b|खोलो|बंद|बैटरी|वॉल्यूम|ब्राइटनेस|लॉक|सेटिंग्स|विंडो|माउस|क्लिक|स्क्रॉल/i,
  },
  {
    serverId: 'browser',
    regex: /\b(google|youtube|browser|chrome|tab|website|url|search|web|online|internet|article|news|tutorial|download|scroll|navigate|back|page|click|fill)\b|गूगल|यूट्यूब|वेबसाइट|सर्च|ब्राउज़र|क्रोम|पेज/i,
  },
  {
    serverId: 'files',
    regex: /\b(file|folder|directory|desktop|downloads|documents|pdf|docx|doc|txt|csv|xlsx|rename|move|copy|organize|duplicate|metadata|summarize|latest|find|read|create|delete)\b|फाइल|फ़ाइल|फोल्डर|फ़ोल्डर|पीडीएफ|डेस्कटॉप|डाउनलोड|डॉक्यूमेंट/i,
  },
  {
    serverId: 'screen',
    regex: /\b(screen|screenshot|capture|ocr|dialog|error|visible|look at|see my)\b|स्क्रीन|स्क्रीनशॉट|एरर|देखो/i,
  },
  {
    serverId: 'terminal',
    regex: /\b(python|node|npm|pip|gcc|g\+\+|cpp|c\+\+|powershell|cmd|terminal|command|script|run|compile|install|version|toolchain)\b|पाइथन|टर्मिनल|कमांड|रन|कंपाइल/i,
  },
  {
    serverId: 'developer',
    regex: /\b(project|source|code|git|commit|diff|log|repo|github|debug|dependencies|package\.json|react)\b|प्रोजेक्ट|कोड|गिट/i,
  },
  {
    serverId: 'memory',
    regex: /\b(remember|memory|memories|preference|prefer|forget|recall|note)\b|याद|मेमोरी|पसंद/i,
  },
  {
    serverId: 'database',
    regex: /\b(database|db|sqlite|sql|table|query|schema|rows|dataset|analytics)\b|डेटाबेस|टेबल/i,
  },
];

/**
 * Intelligent MCP Tool Selection:
 * Instead of sending ~100 tool schemas (~25 KB JSON) on every Gemini/OpenAI turn,
 * selects only the relevant subset (typically 15-40 tools) to cut latency and wrong-tool errors.
 */
export function selectRelevantTools(
  userMessage: string,
  allTools: McpToolDescriptor[],
  maxTools = 45
): McpToolDescriptor[] {
  if (allTools.length <= 28) return allTools;

  const matchedServers = new Set<string>();
  for (const rule of SERVER_KEYWORDS) {
    if (rule.regex.test(userMessage)) {
      matchedServers.add(rule.serverId);
    }
  }

  // If nothing matched specifically, include safe everyday core servers rather than dumping everything
  if (matchedServers.size === 0) {
    matchedServers.add('windows');
    matchedServers.add('browser');
    matchedServers.add('files');
    matchedServers.add('memory');
  } else {
    // Always keep screen read tools handy when UI/window/browser operations occur
    if (matchedServers.has('windows') || matchedServers.has('browser')) {
      matchedServers.add('screen');
    }
  }

  const primary = allTools.filter((t) => matchedServers.has(t.serverId));
  if (primary.length >= 8 && primary.length <= maxTools) {
    return primary;
  }
  if (primary.length > maxTools) {
    // Prioritize tools whose names match keywords in the user message
    const words = new Set(userMessage.toLowerCase().split(/[^a-z0-9_]+/).filter((w) => w.length >= 3));
    return primary
      .slice()
      .sort((a, b) => {
        const score = (t: McpToolDescriptor) => {
          let s = 0;
          const lname = t.name.toLowerCase();
          for (const w of words) {
            if (lname.includes(w)) s += 10;
            else if (t.description.toLowerCase().includes(w)) s += 3;
          }
          if (t.riskLevel === 'low') s += 1;
          return s;
        };
        return score(b) - score(a);
      })
      .slice(0, maxTools);
  }
  return allTools.slice(0, maxTools);
}
