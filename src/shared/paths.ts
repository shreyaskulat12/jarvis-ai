import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Resolves the root folder of the JARVIS repository regardless of whether code runs
 * from `dist/src/...` or via Electron/CLI cwd.
 */
export function resolveProjectRoot(): string {
  // Compiled files sit in `<root>/dist/src/shared/paths.js`
  const candidateFromFile = path.resolve(__dirname, '..', '..', '..');
  if (fs.existsSync(path.join(candidateFromFile, 'package.json'))) {
    return candidateFromFile;
  }
  return process.cwd();
}

export function resolveDefaultUserDataRoot(): string {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'JARVIS AI');
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdg, 'JARVIS AI');
}

export interface JarvisPaths {
  root: string;
  dataRoot: string;
  configDir: string;
  configFile: string;
  registryFile: string;
  mcpStateFile: string;
  promptsDir: string;
  promptVersionsFile: string;
  dataDir: string;
  auditLogFile: string;
  appLogFile: string;
  conversationsFile: string;
  memoryFile: string;
  experienceFile: string;
  proposalsFile: string;
  databaseFile: string;
  sandboxDir: string;
  generatedServersDir: string;
}

function copyDirIfMissing(
  srcDir: string,
  dstDir: string,
  skipFile?: (fileName: string, fullSrcPath: string) => boolean
): void {
  if (!fs.existsSync(srcDir)) return;
  ensureDir(dstDir);
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const s = path.join(srcDir, entry.name);
    const d = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirIfMissing(s, d, skipFile);
    } else if (!skipFile?.(entry.name, s) && !fs.existsSync(d)) {
      fs.copyFileSync(s, d);
    }
  }
}

/**
 * Seeds writable per-user data directory (%APPDATA%\JARVIS AI) with default config,
 * prompts, and optional legacy repo-local data files WITHOUT ever overwriting existing user settings/data.
 */
export function seedUserDataIfNeeded(appRoot: string, dataRoot: string): void {
  if (path.resolve(appRoot) === path.resolve(dataRoot)) return;
  ensureDir(dataRoot);
  copyDirIfMissing(
    path.join(appRoot, 'config'),
    path.join(dataRoot, 'config'),
    (name, src) => name.endsWith('.example.json') || name === 'jarvis-config.json' || fs.statSync(src).size === 0
  );
  copyDirIfMissing(path.join(appRoot, 'prompts'), path.join(dataRoot, 'prompts'));
  // Migrate existing local repo data (memory, SQLite DB, experiences, proposals, conversations) safely once
  const legacyDataDir = path.join(appRoot, 'data');
  const targetDataDir = path.join(dataRoot, 'data');
  ensureDir(targetDataDir);
  if (fs.existsSync(legacyDataDir)) {
    copyDirIfMissing(
      legacyDataDir,
      targetDataDir,
      (name) => name.endsWith('.tmp')
    );
  }
  ensureDir(path.join(dataRoot, 'sandbox'));
}

export function getJarvisPaths(customRoot?: string, customDataRoot?: string): JarvisPaths {
  const root = customRoot ? path.resolve(customRoot) : resolveProjectRoot();
  const dataRoot = customDataRoot
    ? path.resolve(customDataRoot)
    : process.env.JARVIS_USER_DATA
      ? path.resolve(process.env.JARVIS_USER_DATA)
      : customRoot
        ? root
        : resolveDefaultUserDataRoot();

  if (path.resolve(root) !== path.resolve(dataRoot)) {
    seedUserDataIfNeeded(root, dataRoot);
  }

  const configDir = path.join(dataRoot, 'config');
  const promptsDir = path.join(dataRoot, 'prompts');
  const dataDir = path.join(dataRoot, 'data');
  const sandboxDir = path.join(dataRoot, 'sandbox');
  return {
    root,
    dataRoot,
    configDir,
    configFile: path.join(configDir, 'jarvis.config.json'),
    registryFile: path.join(configDir, 'mcp-registry.json'),
    mcpStateFile: path.join(dataDir, 'mcp-state.json'),
    promptsDir,
    promptVersionsFile: path.join(promptsDir, 'versions.json'),
    dataDir,
    auditLogFile: path.join(dataDir, 'audit.jsonl'),
    appLogFile: path.join(dataDir, 'app.log'),
    conversationsFile: path.join(dataDir, 'conversations.json'),
    memoryFile: path.join(dataDir, 'memory.json'),
    experienceFile: path.join(dataDir, 'experience.json'),
    proposalsFile: path.join(dataDir, 'proposals.json'),
    databaseFile: path.join(dataDir, 'jarvis-workspace.sqlite'),
    sandboxDir,
    generatedServersDir: path.join(sandboxDir, 'generated'),
  };
}

export function ensureDir(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

export function atomicWriteJson(filePath: string, data: unknown): void {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export function readJsonFile<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function resolveApprovedRoots(root: string, configuredRoots: string[]): string[] {
  const home = os.homedir();
  return configuredRoots.map((entry) => {
    const expanded = entry
      .replace(/^\$\{USER_HOME\}/i, home)
      .replace(/^~(?=[\\/]|$)/, home);
    return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(root, expanded);
  });
}

export function isPathInsideRoot(targetPath: string, approvedRoots: string[]): boolean {
  const resolvedTarget = path.resolve(targetPath);
  return approvedRoots.some((approved) => {
    const resolvedRoot = path.resolve(approved);
    const rel = path.relative(resolvedRoot, resolvedTarget);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  });
}
