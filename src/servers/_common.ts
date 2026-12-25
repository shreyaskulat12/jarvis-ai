import fs from 'node:fs';
import path from 'node:path';

export function getJarvisRoot(): string {
  return process.env.JARVIS_ROOT ? path.resolve(process.env.JARVIS_ROOT) : process.cwd();
}

export function getJarvisDataRoot(): string {
  return process.env.JARVIS_USER_DATA ? path.resolve(process.env.JARVIS_USER_DATA) : getJarvisRoot();
}

export function getApprovedRoots(envKey: string, fallbackSubdir = 'sandbox'): string[] {
  const raw = process.env[envKey];
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.map((p) => path.resolve(String(p)));
      }
    } catch {
      // fall through to default
    }
  }
  const fallback = path.join(getJarvisDataRoot(), fallbackSubdir);
  fs.mkdirSync(fallback, { recursive: true });
  return [path.resolve(fallback)];
}

export function resolveContainedPath(inputPath: string, approvedRoots: string[]): string {
  const baseRoot = approvedRoots[0];
  const candidate = path.isAbsolute(inputPath)
    ? path.resolve(inputPath)
    : path.resolve(baseRoot, inputPath);

  const allowed = approvedRoots.some((root) => {
    const resolvedRoot = path.resolve(root);
    const rel = path.relative(resolvedRoot, candidate);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  });

  if (!allowed) {
    throw new Error(
      `Access denied: "${inputPath}" is outside approved roots (${approvedRoots.join(', ')}).`
    );
  }

  // Protect JARVIS's own application/repository files (src, config, data, dist, package.json, etc.)
  // while STILL allowing access inside sandbox (in either repo or user-data dir).
  const jarvisRoot = path.resolve(getJarvisRoot());
  const dataRoot = path.resolve(getJarvisDataRoot());
  const sandboxDirs = [
    path.resolve(jarvisRoot, 'sandbox'),
    path.resolve(dataRoot, 'sandbox'),
  ];
  const insideDir = (base: string): boolean => {
    const rel = path.relative(base, candidate);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  };
  const insideSandbox = sandboxDirs.some(insideDir);
  if ((insideDir(jarvisRoot) || (dataRoot !== jarvisRoot && insideDir(dataRoot))) && !insideSandbox) {
    throw new Error(
      `Access denied: "${inputPath}" is inside protected JARVIS system directory.`
    );
  }

  return candidate;
}

export function okJson(data: unknown): { content: Array<{ type: 'text'; text: string }> } {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
  };
}

export function okText(text: string): { content: Array<{ type: 'text'; text: string }> } {
  return {
    content: [{ type: 'text', text }],
  };
}

export function errText(message: string): { content: Array<{ type: 'text'; text: string }>; isError: true } {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  };
}

export function clipText(text: string, maxChars = 16000): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`;
}
