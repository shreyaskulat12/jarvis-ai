import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PDFParse } from 'pdf-parse';
import mammoth from 'mammoth';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { clipText, errText, getApprovedRoots, okJson, resolveContainedPath } from './_common.js';

const APPROVED_ROOTS = getApprovedRoots('JARVIS_APPROVED_FILE_ROOTS', 'sandbox');

const server = new McpServer({
  name: 'jarvis-files-mcp',
  version: '3.0.0',
});

server.registerResource(
  'approved-roots',
  'files://roots',
  {
    description: 'Lists directories the Files MCP Server is authorized to access.',
    mimeType: 'application/json',
  },
  async (uri) => ({
    contents: [{ uri: uri.href, text: JSON.stringify({ approvedRoots: APPROVED_ROOTS }, null, 2) }],
  })
);

function walkFiles(dir: string, out: string[], maxEntries: number, depth = 0): void {
  if (depth > 6 || out.length >= maxEntries) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= maxEntries) return;
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out, maxEntries, depth + 1);
    } else {
      out.push(full);
    }
  }
}

server.registerTool(
  'list_directory',
  {
    description: 'Lists files and folders inside an approved directory path.',
    inputSchema: {
      dirPath: z.string().optional().default('.').describe('Relative to approved root or absolute approved path'),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ dirPath }) => {
    try {
      const target = resolveContainedPath(dirPath, APPROVED_ROOTS);
      if (!fs.existsSync(target)) return errText(`Directory does not exist: ${dirPath}`);
      const items = fs.readdirSync(target, { withFileTypes: true }).map((entry) => {
        const full = path.join(target, entry.name);
        const stat = fs.statSync(full);
        return {
          name: entry.name,
          type: entry.isDirectory() ? 'directory' : 'file',
          sizeBytes: entry.isFile() ? stat.size : undefined,
          modifiedAt: stat.mtime.toISOString(),
        };
      });
      return okJson({ directory: target, count: items.length, items });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'search_files',
  {
    description: 'Searches for files matching a substring or extension within approved directories.',
    inputSchema: {
      query: z.string().min(1).max(120).describe('Filename substring or extension (e.g., ".md" or "report")'),
      dirPath: z.string().optional().default('.'),
      maxResults: z.number().int().min(1).max(100).optional().default(30),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ query, dirPath, maxResults }) => {
    try {
      const base = resolveContainedPath(dirPath, APPROVED_ROOTS);
      const files: string[] = [];
      walkFiles(base, files, 1000);
      const lower = query.toLowerCase();
      const matches = files
        .filter((f) => path.basename(f).toLowerCase().includes(lower) || f.toLowerCase().includes(lower))
        .slice(0, maxResults)
        .map((f) => {
          const stat = fs.statSync(f);
          return { path: f, name: path.basename(f), sizeBytes: stat.size, modifiedAt: stat.mtime.toISOString() };
        });
      return okJson({ query, root: base, count: matches.length, matches });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'read_document',
  {
    description: 'Reads text from TXT, PDF, DOCX, CSV, JSON, MD, PY, JS, TS, HTML, CSS documents inside approved directories.',
    inputSchema: {
      filePath: z.string().min(1).describe('Path to the file within approved roots'),
      maxChars: z.number().int().min(100).max(50000).optional().default(16000),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ filePath, maxChars }) => {
    try {
      const target = resolveContainedPath(filePath, APPROVED_ROOTS);
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        return errText(`File not found: ${filePath}`);
      }
      const stat = fs.statSync(target);
      if (stat.size > 15 * 1024 * 1024) {
        return errText(`File is larger than 15MB limit (${stat.size} bytes).`);
      }
      const ext = path.extname(target).toLowerCase();
      let content = '';
      if (ext === '.pdf') {
        const parser = new PDFParse({ data: fs.readFileSync(target) });
        const result = await parser.getText();
        content = result.text ?? '';
        await parser.destroy().catch(() => {});
      } else if (ext === '.docx') {
        const result = await mammoth.extractRawText({ path: target });
        content = result.value ?? '';
      } else {
        content = fs.readFileSync(target, 'utf8');
      }
      return okJson({ path: target, extension: ext, sizeBytes: stat.size, content: clipText(content, maxChars) });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'open_file_or_folder',
  {
    description: 'Opens a file or folder inside approved roots using Windows File Explorer / default application.',
    inputSchema: {
      targetPath: z.string().min(1).describe('Path inside approved roots (e.g., Desktop, Downloads, or file path)'),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ targetPath }) => {
    try {
      const target = resolveContainedPath(targetPath, APPROVED_ROOTS);
      if (!fs.existsSync(target)) return errText(`Path not found: ${targetPath}`);
      spawn('explorer.exe', [target], { detached: true, stdio: 'ignore', shell: false }).unref();
      return okJson({ status: 'opened', path: target });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'find_latest_files',
  {
    description: 'Finds the most recently modified files inside an approved directory (optionally filtered by extension like ".pdf").',
    inputSchema: {
      dirPath: z.string().optional().default('.'),
      extension: z.string().optional().default(''),
      limit: z.number().int().min(1).max(30).optional().default(10),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ dirPath, extension, limit }) => {
    try {
      const base = resolveContainedPath(dirPath, APPROVED_ROOTS);
      const files: string[] = [];
      walkFiles(base, files, 1500);
      const extNorm = extension.trim().toLowerCase();
      const filtered = extNorm
        ? files.filter((f) => path.extname(f).toLowerCase() === (extNorm.startsWith('.') ? extNorm : `.${extNorm}`))
        : files;
      const sorted = filtered
        .map((f) => {
          const stat = fs.statSync(f);
          return { path: f, name: path.basename(f), sizeBytes: stat.size, modifiedAt: stat.mtime.toISOString(), mtimeMs: stat.mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, limit)
        .map(({ mtimeMs, ...rest }) => { void mtimeMs; return rest; });
      return okJson({ root: base, extension: extNorm || 'all', count: sorted.length, files: sorted });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'find_duplicates',
  {
    description: 'Finds duplicate files by SHA-256 content hash inside an approved directory (scans up to 400 files <=25MB).',
    inputSchema: {
      dirPath: z.string().optional().default('.'),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ dirPath }) => {
    try {
      const base = resolveContainedPath(dirPath, APPROVED_ROOTS);
      const files: string[] = [];
      walkFiles(base, files, 400);
      const byHash = new Map<string, string[]>();
      for (const f of files) {
        const stat = fs.statSync(f);
        if (stat.size === 0 || stat.size > 25 * 1024 * 1024) continue;
        const hash = crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
        const arr = byHash.get(hash) ?? [];
        arr.push(f);
        byHash.set(hash, arr);
      }
      const duplicates = Array.from(byHash.entries())
        .filter(([, arr]) => arr.length > 1)
        .map(([sha256, paths]) => ({ sha256, count: paths.length, paths }));
      return okJson({ root: base, scanned: files.length, duplicateGroups: duplicates.length, duplicates });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'get_file_metadata',
  {
    description: 'Returns detailed metadata (size, timestamps, extension, SHA-256 hash) for a file or folder.',
    inputSchema: { filePath: z.string().min(1) },
    annotations: { readOnlyHint: true },
  },
  async ({ filePath }) => {
    try {
      const target = resolveContainedPath(filePath, APPROVED_ROOTS);
      if (!fs.existsSync(target)) return errText(`Path not found: ${filePath}`);
      const stat = fs.statSync(target);
      const info: Record<string, unknown> = {
        path: target,
        name: path.basename(target),
        type: stat.isDirectory() ? 'directory' : 'file',
        extension: path.extname(target).toLowerCase(),
        sizeBytes: stat.size,
        createdAt: stat.birthtime.toISOString(),
        modifiedAt: stat.mtime.toISOString(),
      };
      if (stat.isFile() && stat.size <= 25 * 1024 * 1024) {
        info.sha256 = crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex');
      }
      return okJson(info);
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'summarize_document',
  {
    description: 'Extracts structural statistics, headings, and key preview lines from a text document.',
    inputSchema: {
      filePath: z.string().min(1),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ filePath }) => {
    try {
      const target = resolveContainedPath(filePath, APPROVED_ROOTS);
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        return errText(`File not found: ${filePath}`);
      }
      const content = fs.readFileSync(target, 'utf8');
      const lines = content.split(/\r?\n/);
      const words = content.split(/\s+/).filter(Boolean);
      const headings = lines.filter((l) => /^#{1,4}\s+/.test(l)).slice(0, 15);
      const preview = lines.filter((l) => l.trim().length > 0).slice(0, 8).join('\n');
      return okJson({
        path: target,
        lineCount: lines.length,
        wordCount: words.length,
        charCount: content.length,
        headings,
        preview: clipText(preview, 1500),
      });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'create_file',
  {
    description: 'Creates or updates a text file inside an approved directory.',
    inputSchema: {
      filePath: z.string().min(1),
      content: z.string(),
      overwrite: z.boolean().optional().default(true),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ filePath, content, overwrite }) => {
    try {
      const target = resolveContainedPath(filePath, APPROVED_ROOTS);
      if (fs.existsSync(target) && !overwrite) {
        return errText(`File already exists and overwrite=false: ${filePath}`);
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, 'utf8');
      return okJson({ status: 'written', path: target, bytes: Buffer.byteLength(content, 'utf8') });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'create_folder',
  {
    description: 'Creates a folder (recursively) inside an approved directory.',
    inputSchema: {
      folderPath: z.string().min(1),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ folderPath }) => {
    try {
      const target = resolveContainedPath(folderPath, APPROVED_ROOTS);
      fs.mkdirSync(target, { recursive: true });
      return okJson({ status: 'created', path: target });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'rename_path',
  {
    description: 'Renames a file or folder inside approved directories.',
    inputSchema: {
      sourcePath: z.string().min(1),
      targetPath: z.string().min(1),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ sourcePath, targetPath }) => {
    try {
      const src = resolveContainedPath(sourcePath, APPROVED_ROOTS);
      const dst = resolveContainedPath(targetPath, APPROVED_ROOTS);
      if (!fs.existsSync(src)) return errText(`Source does not exist: ${sourcePath}`);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.renameSync(src, dst);
      return okJson({ status: 'renamed', from: src, to: dst });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'move_path',
  {
    description: 'Moves a file or folder to another location inside approved directories.',
    inputSchema: {
      sourcePath: z.string().min(1),
      destinationPath: z.string().min(1),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ sourcePath, destinationPath }) => {
    try {
      const src = resolveContainedPath(sourcePath, APPROVED_ROOTS);
      const dst = resolveContainedPath(destinationPath, APPROVED_ROOTS);
      if (!fs.existsSync(src)) return errText(`Source does not exist: ${sourcePath}`);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.renameSync(src, dst);
      return okJson({ status: 'moved', from: src, to: dst });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'copy_path',
  {
    description: 'Copies a file within approved directories.',
    inputSchema: {
      sourcePath: z.string().min(1),
      destinationPath: z.string().min(1),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ sourcePath, destinationPath }) => {
    try {
      const src = resolveContainedPath(sourcePath, APPROVED_ROOTS);
      const dst = resolveContainedPath(destinationPath, APPROVED_ROOTS);
      if (!fs.existsSync(src) || !fs.statSync(src).isFile()) {
        return errText(`Source file not found: ${sourcePath}`);
      }
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      return okJson({ status: 'copied', from: src, to: dst });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'organize_directory',
  {
    description: 'Organizes top-level files in an approved folder into category subfolders (documents, code, data, media, other). Defaults to dryRun=true.',
    inputSchema: {
      dirPath: z.string().optional().default('.'),
      dryRun: z.boolean().optional().default(true),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ dirPath, dryRun }) => {
    try {
      const target = resolveContainedPath(dirPath, APPROVED_ROOTS);
      if (!fs.existsSync(target)) return errText(`Directory not found: ${dirPath}`);
      const categoryFor = (ext: string): string => {
        if (['.md', '.txt', '.pdf', '.doc', '.docx'].includes(ext)) return 'documents';
        if (['.ts', '.js', '.py', '.json', '.html', '.css', '.sql'].includes(ext)) return 'code';
        if (['.csv', '.tsv', '.xlsx', '.xml', '.yaml', '.yml'].includes(ext)) return 'data';
        if (['.png', '.jpg', '.jpeg', '.webp', '.svg', '.mp3', '.mp4'].includes(ext)) return 'media';
        return 'other';
      };

      const moves: Array<{ from: string; to: string; category: string }> = [];
      for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const ext = path.extname(entry.name).toLowerCase();
        const cat = categoryFor(ext);
        const from = path.join(target, entry.name);
        const to = path.join(target, cat, entry.name);
        moves.push({ from, to, category: cat });
        if (!dryRun) {
          fs.mkdirSync(path.dirname(to), { recursive: true });
          fs.renameSync(from, to);
        }
      }
      return okJson({ directory: target, dryRun, plannedCount: moves.length, moves });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'delete_file',
  {
    description: 'Deletes a single file inside an approved directory (HIGH RISK — requires user approval).',
    inputSchema: {
      filePath: z.string().min(1),
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  async ({ filePath }) => {
    try {
      const target = resolveContainedPath(filePath, APPROVED_ROOTS);
      if (!fs.existsSync(target)) return errText(`File does not exist: ${filePath}`);
      if (!fs.statSync(target).isFile()) return errText('Refusing to delete a directory with delete_file.');
      fs.unlinkSync(target);
      return okJson({ status: 'deleted', path: target });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[files-mcp] Started on STDIO.');
}

main().catch((err) => {
  console.error('[files-mcp] Fatal error:', err);
  process.exit(1);
});
