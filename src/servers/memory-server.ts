import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { errText, getJarvisDataRoot, okJson } from './_common.js';

interface MemoryEntry {
  id: string;
  key: string;
  value: string;
  category: 'preference' | 'project' | 'workflow' | 'context' | 'fact' | 'experience';
  tags: string[];
  approved: boolean;
  createdAt: string;
  updatedAt: string;
}

const MEMORY_FILE = path.join(getJarvisDataRoot(), 'data', 'memory.json');
const SECRET_CHECK = /\b(sk-[A-Za-z0-9_-]{16,}|(?:ghp|gho|ghr)_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|BEGIN [A-Z ]*PRIVATE KEY)\b/;

function loadMemories(): MemoryEntry[] {
  try {
    if (!fs.existsSync(MEMORY_FILE)) return [];
    const parsed = JSON.parse(fs.readFileSync(MEMORY_FILE, 'utf8'));
    return Array.isArray(parsed) ? (parsed as MemoryEntry[]) : [];
  } catch {
    return [];
  }
}

function saveMemories(entries: MemoryEntry[]): void {
  fs.mkdirSync(path.dirname(MEMORY_FILE), { recursive: true });
  const tmp = `${MEMORY_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(entries, null, 2), 'utf8');
  fs.renameSync(tmp, MEMORY_FILE);
}

const server = new McpServer({
  name: 'jarvis-memory-mcp',
  version: '3.0.0',
});

server.registerResource(
  'preferences',
  'memory://preferences',
  {
    description: 'User-approved preferences currently stored in JARVIS Memory MCP.',
    mimeType: 'application/json',
  },
  async (uri) => {
    const prefs = loadMemories().filter((m) => m.category === 'preference' && m.approved);
    return { contents: [{ uri: uri.href, text: JSON.stringify(prefs, null, 2) }] };
  }
);

server.registerPrompt(
  'recall_context',
  {
    description: 'Loads approved memories matching a topic to prime orchestration context.',
    argsSchema: {
      topic: z.string().describe('Topic or project keyword'),
    },
  },
  async ({ topic }) => {
    const lower = topic.toLowerCase();
    const hits = loadMemories().filter(
      (m) =>
        m.approved &&
        (m.key.toLowerCase().includes(lower) ||
          m.value.toLowerCase().includes(lower) ||
          m.tags.some((t) => t.toLowerCase().includes(lower)))
    );
    return {
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text:
              hits.length > 0
                ? `Relevant approved memories for "${topic}":\n${hits.map((h) => `- [${h.category}] ${h.key}: ${h.value}`).join('\n')}`
                : `No approved memories found for "${topic}".`,
          },
        },
      ],
    };
  }
);

server.registerTool(
  'save_memory',
  {
    description: 'Saves a user-approved memory or preference. Blocks credential/secret patterns automatically.',
    inputSchema: {
      key: z.string().min(1).max(120),
      value: z.string().min(1).max(2000),
      category: z.enum(['preference', 'project', 'workflow', 'context', 'fact', 'experience']).default('fact'),
      tags: z.array(z.string()).optional().default([]),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ key, value, category, tags }) => {
    if (SECRET_CHECK.test(value) || SECRET_CHECK.test(key)) {
      return errText('Refused to store potential secret/API key in Memory MCP. Use Windows Credential Manager.');
    }
    const entries = loadMemories();
    const now = new Date().toISOString();
    const existing = entries.find((e) => e.key.toLowerCase() === key.toLowerCase() && e.category === category);
    if (existing) {
      existing.value = value;
      existing.tags = Array.from(new Set([...existing.tags, ...tags]));
      existing.updatedAt = now;
      saveMemories(entries);
      return okJson({ status: 'updated', entry: existing });
    }
    const entry: MemoryEntry = {
      id: `mem_${crypto.randomBytes(5).toString('hex')}`,
      key,
      value,
      category,
      tags,
      approved: true,
      createdAt: now,
      updatedAt: now,
    };
    entries.push(entry);
    saveMemories(entries);
    return okJson({ status: 'saved', entry });
  }
);

server.registerTool(
  'update_preference',
  {
    description: 'Updates or creates a user preference entry.',
    inputSchema: {
      key: z.string().min(1).max(120),
      value: z.string().min(1).max(1000),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ key, value }) => {
    if (SECRET_CHECK.test(value)) {
      return errText('Refused to store secret pattern as preference.');
    }
    const entries = loadMemories();
    const now = new Date().toISOString();
    let entry = entries.find((e) => e.category === 'preference' && e.key.toLowerCase() === key.toLowerCase());
    if (entry) {
      entry.value = value;
      entry.updatedAt = now;
    } else {
      entry = {
        id: `mem_${crypto.randomBytes(5).toString('hex')}`,
        key,
        value,
        category: 'preference',
        tags: ['preference'],
        approved: true,
        createdAt: now,
        updatedAt: now,
      };
      entries.push(entry);
    }
    saveMemories(entries);
    return okJson({ status: 'updated', entry });
  }
);

server.registerTool(
  'search_memories',
  {
    description: 'Searches approved memories by keyword or category.',
    inputSchema: {
      query: z.string().optional().default(''),
      category: z.enum(['all', 'preference', 'project', 'workflow', 'context', 'fact', 'experience']).optional().default('all'),
      limit: z.number().int().min(1).max(50).optional().default(15),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ query, category, limit }) => {
    const q = query.trim().toLowerCase();
    const hits = loadMemories()
      .filter((m) => category === 'all' || m.category === category)
      .filter(
        (m) =>
          !q ||
          m.key.toLowerCase().includes(q) ||
          m.value.toLowerCase().includes(q) ||
          m.tags.some((t) => t.toLowerCase().includes(q))
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit);
    return okJson({ count: hits.length, memories: hits });
  }
);

server.registerTool(
  'list_memories',
  {
    description: 'Lists recent approved memories.',
    inputSchema: { limit: z.number().int().min(1).max(100).optional().default(25) },
    annotations: { readOnlyHint: true },
  },
  async ({ limit }) => {
    const items = loadMemories().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit);
    return okJson({ total: loadMemories().length, memories: items });
  }
);

server.registerTool(
  'delete_memory',
  {
    description: 'Removes a user-approved memory by id or exact key.',
    inputSchema: {
      idOrKey: z.string().min(1),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ idOrKey }) => {
    const entries = loadMemories();
    const idx = entries.findIndex((e) => e.id === idOrKey || e.key.toLowerCase() === idOrKey.toLowerCase());
    if (idx === -1) return errText(`Memory "${idOrKey}" not found.`);
    const [removed] = entries.splice(idx, 1);
    saveMemories(entries);
    return okJson({ status: 'deleted', removed });
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[memory-mcp] Started on STDIO.');
}

main().catch((err) => {
  console.error('[memory-mcp] Fatal error:', err);
  process.exit(1);
});
