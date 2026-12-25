import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { clipText, errText, getApprovedRoots, okJson, resolveContainedPath } from './_common.js';

const execFileAsync = promisify(execFile);
const APPROVED_ROOTS = getApprovedRoots('JARVIS_APPROVED_DEV_ROOTS', 'sandbox');

const BLOCKED_CMD_PATTERNS =
  /\b(Format-Volume|diskpart|bcdedit|reg\s+delete|Set-ExecutionPolicy|Invoke-Expression|\biex\b|Stop-Computer|Restart-Computer|Remove-Item\s+.*-Recurse|rmdir\s+\/s|del\s+\/f\s+\/s|Disable-WindowsOptionalFeature|Set-MpPreference|netsh\s+advfirewall\s+set\s+.*off)\b/i;

const SAFE_PKG_NAME = /^[a-zA-Z0-9@/_.-]{1,100}$/;
const activeProcesses = new Map<number, ChildProcess>();

function runWithCapture(
  exe: string,
  args: string[],
  cwd: string,
  timeoutMs = 20000
): Promise<{ stdout: string; stderr: string; exitCode: number | null; pid?: number; timedOut: boolean }> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const child = spawn(exe, args, { cwd, windowsHide: true, shell: false });
    if (child.pid) activeProcesses.set(child.pid, child);

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* ignore */ }
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < 32000) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 16000) stderr += chunk.toString('utf8');
    });

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.pid) activeProcesses.delete(child.pid);
      resolve({ stdout, stderr, exitCode: code, pid: child.pid, timedOut });
    };

    child.on('error', (err) => {
      stderr += `\n${err.message}`;
      finish(-1);
    });
    child.on('close', finish);
  });
}

const server = new McpServer({
  name: 'jarvis-terminal-mcp',
  version: '4.0.0',
});

server.registerTool(
  'check_toolchain',
  {
    description: 'Checks installed versions of Python, Node.js, npm, Git, gcc, g++, and pip.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  async () => {
    const check = async (cmd: string, args: string[], viaCmd = false): Promise<string> => {
      try {
        const { stdout, stderr } = viaCmd
          ? await execFileAsync('cmd.exe', ['/d', '/s', '/c', cmd, ...args], { timeout: 6000, windowsHide: true })
          : await execFileAsync(cmd, args, { timeout: 6000, windowsHide: true });
        return (stdout || stderr).trim().split(/\r?\n/)[0] || 'available';
      } catch {
        return 'not_found';
      }
    };
    const [python, pip, node, npm, git, gcc, gpp] = await Promise.all([
      check('python', ['--version']),
      check('python', ['-m', 'pip', '--version']),
      check('node', ['--version']),
      check('npm', ['--version'], true),
      check('git', ['--version']),
      check('gcc', ['--version']),
      check('g++', ['--version']),
    ]);
    return okJson({ python, pip, node, npm, git, gcc, gpp });
  }
);

server.registerTool(
  'run_powershell',
  {
    description: 'Executes a validated non-destructive PowerShell command with timeout, stdout, stderr, and exitCode capture.',
    inputSchema: {
      command: z.string().min(1).max(600),
      cwd: z.string().optional().default('.'),
      timeoutMs: z.number().int().min(1000).max(60000).optional().default(15000),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ command, cwd, timeoutMs }) => {
    if (BLOCKED_CMD_PATTERNS.test(command)) {
      return errText('Refused: destructive or security-disabling PowerShell command blocked.');
    }
    try {
      const resolvedCwd = resolveContainedPath(cwd, APPROVED_ROOTS);
      const res = await runWithCapture(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', command],
        resolvedCwd,
        timeoutMs
      );
      return okJson({
        shell: 'powershell',
        cwd: resolvedCwd,
        exitCode: res.exitCode,
        timedOut: res.timedOut,
        stdout: clipText(res.stdout.trim(), 8000),
        stderr: clipText(res.stderr.trim(), 4000),
      });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'run_cmd',
  {
    description: 'Executes a safe Windows Command Prompt command (blocks shell chaining injection like &&, |, ;, >).',
    inputSchema: {
      executable: z.enum(['dir', 'where', 'whoami', 'hostname', 'ver', 'ipconfig', 'python', 'node', 'git']),
      args: z.array(z.string().max(120)).optional().default([]),
      cwd: z.string().optional().default('.'),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ executable, args, cwd }) => {
    if (args.some((a) => /[;&|`$<>]/.test(a))) {
      return errText('Blocked unsafe shell metacharacters in command arguments.');
    }
    try {
      const resolvedCwd = resolveContainedPath(cwd, APPROVED_ROOTS);
      const res = await runWithCapture('cmd.exe', ['/d', '/s', '/c', executable, ...args], resolvedCwd, 15000);
      return okJson({
        executable,
        exitCode: res.exitCode,
        timedOut: res.timedOut,
        stdout: clipText(res.stdout.trim(), 8000),
        stderr: clipText(res.stderr.trim(), 4000),
      });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'run_python',
  {
    description: 'Executes a Python script file inside approved roots OR an inline Python snippet (captures stdout, stderr, exitCode).',
    inputSchema: {
      scriptPath: z.string().optional().describe('Path to .py file inside approved roots'),
      code: z.string().max(4000).optional().describe('Inline Python code if scriptPath is omitted'),
      args: z.array(z.string()).optional().default([]),
      timeoutMs: z.number().int().min(1000).max(60000).optional().default(20000),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ scriptPath, code, args, timeoutMs }) => {
    if (!scriptPath && !code) {
      return errText('Provide either scriptPath or code.');
    }
    try {
      if (scriptPath) {
        const target = resolveContainedPath(scriptPath, APPROVED_ROOTS);
        if (!fs.existsSync(target)) return errText(`Python file not found: ${scriptPath}`);
        const res = await runWithCapture('python', [target, ...args], path.dirname(target), timeoutMs);
        return okJson({
          runtime: 'python',
          scriptPath: target,
          exitCode: res.exitCode,
          timedOut: res.timedOut,
          stdout: clipText(res.stdout.trim(), 8000),
          stderr: clipText(res.stderr.trim(), 4000),
        });
      }
      const res = await runWithCapture('python', ['-c', code!, ...args], APPROVED_ROOTS[0], timeoutMs);
      return okJson({
        runtime: 'python',
        exitCode: res.exitCode,
        timedOut: res.timedOut,
        stdout: clipText(res.stdout.trim(), 8000),
        stderr: clipText(res.stderr.trim(), 4000),
      });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'run_node',
  {
    description: 'Executes a Node.js script file inside approved roots.',
    inputSchema: {
      scriptPath: z.string().min(1),
      args: z.array(z.string()).optional().default([]),
      timeoutMs: z.number().int().min(1000).max(60000).optional().default(20000),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ scriptPath, args, timeoutMs }) => {
    try {
      const target = resolveContainedPath(scriptPath, APPROVED_ROOTS);
      if (!fs.existsSync(target)) return errText(`JS file not found: ${scriptPath}`);
      const res = await runWithCapture('node', [target, ...args], path.dirname(target), timeoutMs);
      return okJson({
        runtime: 'node',
        scriptPath: target,
        exitCode: res.exitCode,
        timedOut: res.timedOut,
        stdout: clipText(res.stdout.trim(), 8000),
        stderr: clipText(res.stderr.trim(), 4000),
      });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'compile_cpp',
  {
    description: 'Compiles (and optionally runs) a C or C++ source file inside approved roots using gcc/g++.',
    inputSchema: {
      sourcePath: z.string().min(1),
      runAfterCompile: z.boolean().optional().default(true),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ sourcePath, runAfterCompile }) => {
    try {
      const src = resolveContainedPath(sourcePath, APPROVED_ROOTS);
      if (!fs.existsSync(src)) return errText(`Source file not found: ${sourcePath}`);
      const ext = path.extname(src).toLowerCase();
      const compiler = ext === '.c' ? 'gcc' : 'g++';
      const outExe = src.replace(/\.(c|cpp|cc|cxx)$/i, '.exe');
      const compileRes = await runWithCapture(compiler, [src, '-o', outExe], path.dirname(src), 25000);
      if (compileRes.exitCode !== 0) {
        return okJson({
          stage: 'compile',
          exitCode: compileRes.exitCode,
          stderr: clipText(compileRes.stderr, 4000),
        });
      }
      if (!runAfterCompile) {
        return okJson({ stage: 'compiled', executable: outExe, exitCode: 0 });
      }
      const runRes = await runWithCapture(outExe, [], path.dirname(outExe), 15000);
      return okJson({
        stage: 'compiled_and_ran',
        executable: outExe,
        exitCode: runRes.exitCode,
        stdout: clipText(runRes.stdout.trim(), 8000),
        stderr: clipText(runRes.stderr.trim(), 4000),
      });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'install_python_package',
  {
    description: 'Installs a Python package via pip (validated package name only).',
    inputSchema: {
      packageName: z.string().min(1).max(100),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ packageName }) => {
    if (!SAFE_PKG_NAME.test(packageName)) {
      return errText(`Invalid Python package name: "${packageName}".`);
    }
    const res = await runWithCapture('python', ['-m', 'pip', 'install', packageName], APPROVED_ROOTS[0], 60000);
    return okJson({
      package: packageName,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      stdout: clipText(res.stdout.trim(), 4000),
      stderr: clipText(res.stderr.trim(), 3000),
    });
  }
);

server.registerTool(
  'install_npm_package',
  {
    description: 'Installs an npm package inside an approved project directory.',
    inputSchema: {
      packageName: z.string().min(1).max(100),
      projectDir: z.string().optional().default('.'),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ packageName, projectDir }) => {
    if (!SAFE_PKG_NAME.test(packageName)) {
      return errText(`Invalid npm package name: "${packageName}".`);
    }
    try {
      const dir = resolveContainedPath(projectDir, APPROVED_ROOTS);
      const res = await runWithCapture('cmd.exe', ['/d', '/s', '/c', 'npm', 'install', packageName], dir, 60000);
      return okJson({
        package: packageName,
        projectDir: dir,
        exitCode: res.exitCode,
        timedOut: res.timedOut,
        stdout: clipText(res.stdout.trim(), 4000),
        stderr: clipText(res.stderr.trim(), 3000),
      });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'cancel_process',
  {
    description: 'Terminates an active terminal process started by JARVIS by PID (HIGH RISK).',
    inputSchema: { pid: z.number().int().positive() },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  async ({ pid }) => {
    const proc = activeProcesses.get(pid);
    if (!proc) return errText(`No active managed process with PID ${pid}.`);
    try {
      proc.kill();
      activeProcesses.delete(pid);
      return okJson({ status: 'cancelled', pid });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[terminal-mcp] Started on STDIO.');
}

main().catch((err) => {
  console.error('[terminal-mcp] Fatal error:', err);
  process.exit(1);
});
