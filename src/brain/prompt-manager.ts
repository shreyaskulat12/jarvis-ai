import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { PromptVersionMeta } from '../shared/types.js';
import { atomicWriteJson, ensureDir, readJsonFile } from '../shared/paths.js';

interface VersionsFile {
  activeVersion: string;
  versions: PromptVersionMeta[];
}

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export class PromptManager {
  private readonly promptsDir: string;
  private readonly versionsFile: string;
  private state: VersionsFile;

  constructor(promptsDir: string, versionsFile: string) {
    this.promptsDir = promptsDir;
    this.versionsFile = versionsFile;
    ensureDir(promptsDir);
    this.state = readJsonFile<VersionsFile>(versionsFile, {
      activeVersion: 'v1',
      versions: [],
    });
    this.ensureHashes();
  }

  private ensureHashes(): void {
    let dirty = false;
    for (const v of this.state.versions) {
      const fp = path.join(this.promptsDir, v.file);
      if (fs.existsSync(fp) && !v.sha256) {
        v.sha256 = sha256(fs.readFileSync(fp, 'utf8'));
        dirty = true;
      }
    }
    if (dirty) {
      atomicWriteJson(this.versionsFile, this.state);
    }
  }

  getVersions(): { activeVersion: string; versions: PromptVersionMeta[] } {
    return {
      activeVersion: this.state.activeVersion,
      versions: this.state.versions.map((v) => ({ ...v })),
    };
  }

  getActivePrompt(): string {
    const active = this.state.versions.find((v) => v.version === this.state.activeVersion);
    if (active) {
      const fp = path.join(this.promptsDir, active.file);
      if (fs.existsSync(fp)) {
        return fs.readFileSync(fp, 'utf8');
      }
    }
    return 'You are JARVIS V3.0, an MCP-first autonomous AI agent. Only invoke connected, trusted MCP tools and never fabricate results.';
  }

  getPromptContent(version: string): string | null {
    const meta = this.state.versions.find((v) => v.version === version);
    if (!meta) return null;
    const fp = path.join(this.promptsDir, meta.file);
    return fs.existsSync(fp) ? fs.readFileSync(fp, 'utf8') : null;
  }

  createVersion(content: string, note: string, author = 'user'): PromptVersionMeta {
    const nextNum =
      this.state.versions.reduce((max, v) => {
        const m = /^v(\d+)$/.exec(v.version);
        return m ? Math.max(max, Number(m[1])) : max;
      }, 0) + 1;
    const version = `v${nextNum}`;
    const file = `jarvis-system.${version}.md`;
    const fp = path.join(this.promptsDir, file);
    fs.writeFileSync(fp, content, 'utf8');

    const meta: PromptVersionMeta = {
      version,
      file,
      createdAt: new Date().toISOString(),
      author,
      note,
      sha256: sha256(content),
    };
    this.state.versions.push(meta);
    atomicWriteJson(this.versionsFile, this.state);
    return { ...meta };
  }

  activateVersion(version: string): PromptVersionMeta {
    const found = this.state.versions.find((v) => v.version === version);
    if (!found) {
      throw new Error(`Prompt version "${version}" not found.`);
    }
    const fp = path.join(this.promptsDir, found.file);
    if (!fs.existsSync(fp)) {
      throw new Error(`Prompt file missing for version "${version}": ${found.file}`);
    }
    this.state.activeVersion = version;
    atomicWriteJson(this.versionsFile, this.state);
    return { ...found };
  }

  diffVersions(versionA: string, versionB: string): string {
    const a = (this.getPromptContent(versionA) ?? '').split(/\r?\n/);
    const b = (this.getPromptContent(versionB) ?? '').split(/\r?\n/);
    const setA = new Set(a);
    const setB = new Set(b);
    const lines: string[] = [`--- ${versionA}`, `+++ ${versionB}`];
    for (const line of a) {
      if (!setB.has(line)) lines.push(`- ${line}`);
    }
    for (const line of b) {
      if (!setA.has(line)) lines.push(`+ ${line}`);
    }
    return lines.join('\n');
  }
}
