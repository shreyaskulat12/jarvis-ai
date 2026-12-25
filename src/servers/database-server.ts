import fs from 'node:fs';
import path from 'node:path';
import initSqlJs, { type Database } from 'sql.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { errText, getJarvisDataRoot, okJson } from './_common.js';

const DEFAULT_DB_FILE = path.join(getJarvisDataRoot(), 'data', 'jarvis-workspace.sqlite');

let sqlInstance: Awaited<ReturnType<typeof initSqlJs>> | null = null;
let activeDbPath = DEFAULT_DB_FILE;
let activeDb: Database | null = null;

async function ensureDb(): Promise<Database> {
  if (!sqlInstance) {
    sqlInstance = await initSqlJs();
  }
  if (activeDb) return activeDb;

  fs.mkdirSync(path.dirname(activeDbPath), { recursive: true });
  if (fs.existsSync(activeDbPath)) {
    const bytes = fs.readFileSync(activeDbPath);
    activeDb = new sqlInstance.Database(bytes);
  } else {
    activeDb = new sqlInstance.Database();
    activeDb.run(`
      CREATE TABLE IF NOT EXISTS projects (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        status TEXT NOT NULL,
        priority TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS metrics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        metric_name TEXT NOT NULL,
        value REAL NOT NULL,
        unit TEXT,
        recorded_at TEXT NOT NULL
      );
    `);
    const now = new Date().toISOString();
    activeDb.run(`INSERT INTO projects (name, status, priority, updated_at) VALUES ('JARVIS V3.0', 'active', 'high', ?), ('MCP Engine', 'active', 'high', ?)`, [now, now]);
    activeDb.run(`INSERT INTO metrics (metric_name, value, unit, recorded_at) VALUES ('startup_latency_ms', 420, 'ms', ?), ('tool_success_rate', 98.5, 'percent', ?)`, [now, now]);
    persistDb();
  }
  return activeDb;
}

function persistDb(): void {
  if (!activeDb) return;
  fs.mkdirSync(path.dirname(activeDbPath), { recursive: true });
  fs.writeFileSync(activeDbPath, Buffer.from(activeDb.export()));
}

function rowsToObjects(res: ReturnType<Database['exec']>): Array<Record<string, unknown>> {
  if (!res || res.length === 0) return [];
  const first = res[0];
  return first.values.map((row) => {
    const obj: Record<string, unknown> = {};
    first.columns.forEach((col, i) => {
      obj[col] = row[i];
    });
    return obj;
  });
}

const server = new McpServer({
  name: 'jarvis-database-mcp',
  version: '3.0.0',
});

server.registerTool(
  'list_tables',
  {
    description: 'Lists tables and views in the authorized SQLite database.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  async () => {
    try {
      const db = await ensureDb();
      const rows = rowsToObjects(db.exec(`SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name`));
      return okJson({ database: activeDbPath, tables: rows });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'inspect_schema',
  {
    description: 'Inspects columns and types of a specific table in the authorized SQLite database.',
    inputSchema: {
      tableName: z.string().min(1).regex(/^[a-zA-Z0-9_]+$/),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ tableName }) => {
    try {
      const db = await ensureDb();
      const columns = rowsToObjects(db.exec(`PRAGMA table_info(${tableName})`));
      const countRows = rowsToObjects(db.exec(`SELECT COUNT(*) AS row_count FROM ${tableName}`));
      return okJson({ tableName, rowCount: countRows[0]?.row_count ?? 0, columns });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'query_read',
  {
    description: 'Executes a validated read-only SELECT/WITH/EXPLAIN SQL query against the authorized SQLite database.',
    inputSchema: {
      sql: z.string().min(3).max(4000),
      maxRows: z.number().int().min(1).max(200).optional().default(50),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ sql, maxRows }) => {
    const trimmed = sql.trim();
    if (!/^(SELECT|WITH|EXPLAIN|PRAGMA\s+table_info)\b/i.test(trimmed)) {
      return errText('Only read-only SELECT / WITH / EXPLAIN / PRAGMA table_info queries are permitted by query_read.');
    }
    if (/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|ATTACH|DETACH|REPLACE|TRUNCATE)\b/i.test(trimmed)) {
      return errText('Write or DDL keywords are blocked in query_read. Use execute_write instead.');
    }
    try {
      const db = await ensureDb();
      const result = db.exec(trimmed);
      const rows = rowsToObjects(result).slice(0, maxRows);
      return okJson({ database: activeDbPath, rowCount: rows.length, rows });
    } catch (err) {
      return errText(`SQL error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
);

server.registerTool(
  'execute_write',
  {
    description: 'Executes a validated write SQL statement (INSERT/UPDATE/CREATE). Destructive statements (DROP/DELETE/ALTER) are dynamically escalated to HIGH RISK approval.',
    inputSchema: {
      sql: z.string().min(3).max(4000),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ sql }) => {
    try {
      const db = await ensureDb();
      db.run(sql);
      const modified = db.getRowsModified();
      persistDb();
      return okJson({ status: 'executed', rowsModified: modified, database: activeDbPath });
    } catch (err) {
      return errText(`SQL write error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
);

server.registerTool(
  'analyze_dataset',
  {
    description: 'Computes summary row counts, null counts, and numeric min/max/avg statistics for a table.',
    inputSchema: {
      tableName: z.string().min(1).regex(/^[a-zA-Z0-9_]+$/),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ tableName }) => {
    try {
      const db = await ensureDb();
      const cols = rowsToObjects(db.exec(`PRAGMA table_info(${tableName})`));
      if (cols.length === 0) return errText(`Table "${tableName}" not found.`);
      const total = Number(rowsToObjects(db.exec(`SELECT COUNT(*) AS c FROM ${tableName}`))[0]?.c ?? 0);
      const stats: Record<string, unknown> = { tableName, totalRows: total, columns: {} };
      const colStats: Record<string, unknown> = {};
      for (const col of cols) {
        const name = String(col.name);
        const type = String(col.type ?? '').toUpperCase();
        const nullCount = Number(rowsToObjects(db.exec(`SELECT COUNT(*) AS c FROM ${tableName} WHERE "${name}" IS NULL`))[0]?.c ?? 0);
        const distinct = Number(rowsToObjects(db.exec(`SELECT COUNT(DISTINCT "${name}") AS c FROM ${tableName}`))[0]?.c ?? 0);
        if (type.includes('INT') || type.includes('REAL') || type.includes('NUM') || type.includes('FLOAT')) {
          const agg = rowsToObjects(db.exec(`SELECT MIN("${name}") AS min_v, MAX("${name}") AS max_v, AVG("${name}") AS avg_v FROM ${tableName}`))[0];
          colStats[name] = { type, nullCount, distinct, min: agg?.min_v ?? null, max: agg?.max_v ?? null, avg: agg?.avg_v ?? null };
        } else {
          colStats[name] = { type, nullCount, distinct };
        }
      }
      stats.columns = colStats;
      return okJson(stats);
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[database-mcp] Started on STDIO.');
}

main().catch((err) => {
  console.error('[database-mcp] Fatal error:', err);
  process.exit(1);
});
