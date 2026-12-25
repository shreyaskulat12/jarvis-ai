import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { clipText, errText, getApprovedRoots, okJson, okText, resolveContainedPath } from './_common.js';

const execFileAsync = promisify(execFile);
const APPROVED_DEV_ROOTS = getApprovedRoots('JARVIS_APPROVED_DEV_ROOTS', 'sandbox');

const server = new McpServer({
  name: 'jarvis-developer-mcp',
  version: '3.0.0',
});

server.registerTool(
  'create_project',
  {
    description: 'Scaffolds a starter programming project (node-ts, node-js, python, web) inside approved developer roots.',
    inputSchema: {
      projectName: z.string().min(1).max(64).regex(/^[a-zA-Z0-9_-]+$/),
      template: z.enum(['node-ts', 'node-js', 'python', 'web']).default('node-js'),
      parentDir: z.string().optional().default('projects'),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ projectName, template, parentDir }) => {
    try {
      const target = resolveContainedPath(path.join(parentDir, projectName), APPROVED_DEV_ROOTS);
      if (fs.existsSync(target)) {
        return errText(`Project folder already exists: ${target}`);
      }
      fs.mkdirSync(target, { recursive: true });
      if (template === 'node-js') {
        fs.writeFileSync(
          path.join(target, 'package.json'),
          JSON.stringify({ name: projectName, version: '1.0.0', type: 'module', scripts: { start: 'node index.js' } }, null, 2)
        );
        fs.writeFileSync(path.join(target, 'index.js'), `console.log("Hello from ${projectName}");\n`);
      } else if (template === 'node-ts') {
        fs.writeFileSync(
          path.join(target, 'package.json'),
          JSON.stringify({ name: projectName, version: '1.0.0', type: 'module', scripts: { build: 'tsc', start: 'node dist/index.js' } }, null, 2)
        );
        fs.mkdirSync(path.join(target, 'src'), { recursive: true });
        fs.writeFileSync(path.join(target, 'src', 'index.ts'), `export const greeting = "Hello from ${projectName}";\nconsole.log(greeting);\n`);
        fs.writeFileSync(
          path.join(target, 'tsconfig.json'),
          JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', outDir: 'dist', strict: true }, include: ['src'] }, null, 2)
        );
      } else if (template === 'python') {
        fs.writeFileSync(path.join(target, 'main.py'), `def main():\n    print("Hello from ${projectName}")\n\nif __name__ == "__main__":\n    main()\n`);
        fs.writeFileSync(path.join(target, 'README.md'), `# ${projectName}\n`);
      } else {
        fs.writeFileSync(path.join(target, 'index.html'), `<!doctype html><html><head><meta charset="utf-8"><title>${projectName}</title></head><body><h1>${projectName}</h1></body></html>\n`);
        fs.writeFileSync(path.join(target, 'styles.css'), `body { font-family: system-ui, sans-serif; padding: 2rem; }\n`);
      }
      return okJson({ status: 'created', template, path: target });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'read_source_file',
  {
    description: 'Reads a source code file with line numbers from approved developer roots.',
    inputSchema: {
      filePath: z.string().min(1),
      startLine: z.number().int().min(1).optional().default(1),
      endLine: z.number().int().min(1).optional().default(200),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ filePath, startLine, endLine }) => {
    try {
      const target = resolveContainedPath(filePath, APPROVED_DEV_ROOTS);
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        return errText(`Source file not found: ${filePath}`);
      }
      const lines = fs.readFileSync(target, 'utf8').split(/\r?\n/);
      const slice = lines
        .slice(startLine - 1, endLine)
        .map((line, idx) => `${startLine + idx}: ${line}`)
        .join('\n');
      return okJson({ path: target, totalLines: lines.length, startLine, endLine: Math.min(endLine, lines.length), content: clipText(slice, 16000) });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'write_source_file',
  {
    description: 'Writes or updates a source file inside approved developer roots.',
    inputSchema: {
      filePath: z.string().min(1),
      content: z.string(),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ filePath, content }) => {
    try {
      const target = resolveContainedPath(filePath, APPROVED_DEV_ROOTS);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, 'utf8');
      return okJson({ status: 'written', path: target, bytes: Buffer.byteLength(content, 'utf8') });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'run_program',
  {
    description: 'Runs a Node.js or Python script file located inside approved developer roots.',
    inputSchema: {
      runtime: z.enum(['node', 'python']),
      scriptPath: z.string().min(1),
      args: z.array(z.string()).optional().default([]),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ runtime, scriptPath, args }) => {
    try {
      const target = resolveContainedPath(scriptPath, APPROVED_DEV_ROOTS);
      if (!fs.existsSync(target)) return errText(`Script not found: ${scriptPath}`);
      const { stdout, stderr } = await execFileAsync(runtime, [target, ...args], {
        cwd: path.dirname(target),
        timeout: 15000,
        maxBuffer: 512 * 1024,
        windowsHide: true,
      });
      return okJson({ runtime, scriptPath: target, stdout: clipText(stdout, 8000), stderr: clipText(stderr, 4000) });
    } catch (err) {
      return errText(`Execution failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
);

server.registerTool(
  'inspect_dependencies',
  {
    description: 'Reads package.json or requirements.txt dependencies inside an approved project folder.',
    inputSchema: {
      projectDir: z.string().optional().default('.'),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ projectDir }) => {
    try {
      const dir = resolveContainedPath(projectDir, APPROVED_DEV_ROOTS);
      const pkgPath = path.join(dir, 'package.json');
      const reqPath = path.join(dir, 'requirements.txt');
      if (fs.existsSync(pkgPath)) {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        return okJson({
          type: 'npm',
          name: pkg.name,
          dependencies: pkg.dependencies ?? {},
          devDependencies: pkg.devDependencies ?? {},
        });
      }
      if (fs.existsSync(reqPath)) {
        const reqs = fs.readFileSync(reqPath, 'utf8').split(/\r?\n/).filter((l) => l.trim() && !l.startsWith('#'));
        return okJson({ type: 'python', requirements: reqs });
      }
      return errText(`No package.json or requirements.txt found in ${dir}`);
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'git_status',
  {
    description: 'Shows git status for a repository inside approved developer roots.',
    inputSchema: { repoDir: z.string().optional().default('.') },
    annotations: { readOnlyHint: true },
  },
  async ({ repoDir }) => {
    try {
      const dir = resolveContainedPath(repoDir, APPROVED_DEV_ROOTS);
      const { stdout } = await execFileAsync('git', ['status', '--short', '--branch'], { cwd: dir, timeout: 10000, windowsHide: true });
      return okText(stdout.trim() || 'Clean working tree.');
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'git_log',
  {
    description: 'Shows recent git commits for a repository inside approved developer roots.',
    inputSchema: {
      repoDir: z.string().optional().default('.'),
      limit: z.number().int().min(1).max(30).optional().default(10),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ repoDir, limit }) => {
    try {
      const dir = resolveContainedPath(repoDir, APPROVED_DEV_ROOTS);
      const { stdout } = await execFileAsync('git', ['log', `-${limit}`, '--oneline'], { cwd: dir, timeout: 10000, windowsHide: true });
      return okText(stdout.trim() || 'No commits.');
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'git_diff',
  {
    description: 'Shows git diff inside approved developer roots.',
    inputSchema: { repoDir: z.string().optional().default('.') },
    annotations: { readOnlyHint: true },
  },
  async ({ repoDir }) => {
    try {
      const dir = resolveContainedPath(repoDir, APPROVED_DEV_ROOTS);
      const { stdout } = await execFileAsync('git', ['diff'], { cwd: dir, timeout: 10000, windowsHide: true });
      return okText(clipText(stdout.trim() || 'No unstaged changes.', 12000));
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'git_commit',
  {
    description: 'Stages and commits changes in an approved git repository (HIGH RISK — requires user approval).',
    inputSchema: {
      repoDir: z.string().optional().default('.'),
      message: z.string().min(3).max(200),
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  async ({ repoDir, message }) => {
    try {
      const dir = resolveContainedPath(repoDir, APPROVED_DEV_ROOTS);
      await execFileAsync('git', ['add', '-A'], { cwd: dir, timeout: 10000, windowsHide: true });
      const { stdout } = await execFileAsync('git', ['commit', '-m', message], { cwd: dir, timeout: 10000, windowsHide: true });
      return okText(clipText(stdout.trim(), 4000));
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'github_list_repos',
  {
    description: 'Lists authenticated user repositories via GitHub REST API (requires GITHUB_TOKEN in Windows Credential Manager).',
    inputSchema: {
      perPage: z.number().int().min(1).max(20).optional().default(10),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ perPage }) => {
    const token = process.env.GITHUB_TOKEN;
    if (!token) {
      return errText('GITHUB_TOKEN is not configured in Secret Vault. Configure it to enable GitHub API access.');
    }
    try {
      const res = await fetch(`https://api.github.com/user/repos?per_page=${perPage}&sort=updated`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'JARVIS-V3-Developer-MCP',
        },
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) return errText(`GitHub API returned HTTP ${res.status}.`);
      const repos = (await res.json()) as Array<{ full_name: string; private: boolean; html_url: string; updated_at: string }>;
      return okJson(repos.map((r) => ({ name: r.full_name, private: r.private, url: r.html_url, updatedAt: r.updated_at })));
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[developer-mcp] Started on STDIO.');
}

main().catch((err) => {
  console.error('[developer-mcp] Fatal error:', err);
  process.exit(1);
});
