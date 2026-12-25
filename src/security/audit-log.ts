import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AuditLogEntry, RiskLevel } from '../shared/types.js';
import { ensureDir } from '../shared/paths.js';
import { redactSensitiveObject } from '../shared/validation.js';

const GENESIS_HASH = '0'.repeat(64);

function computeEntryHash(entry: Omit<AuditLogEntry, 'hash'>): string {
  const payload = JSON.stringify(entry);
  return crypto.createHash('sha256').update(payload).digest('hex');
}

export class AuditLog {
  private readonly filePath: string;
  private seq = 0;
  private lastHash = GENESIS_HASH;

  constructor(filePath: string) {
    this.filePath = filePath;
    ensureDir(path.dirname(filePath));
    this.syncTailState();
  }

  private syncTailState(): void {
    if (!fs.existsSync(this.filePath)) return;
    const raw = fs.readFileSync(this.filePath, 'utf8').trim();
    if (!raw) return;
    const lines = raw.split(/\r?\n/).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const last = JSON.parse(lines[i]) as AuditLogEntry;
        this.seq = last.seq;
        this.lastHash = last.hash;
        break;
      } catch {
        continue;
      }
    }
  }

  append(input: {
    event: string;
    actor: string;
    severity?: AuditLogEntry['severity'];
    serverId?: string;
    toolName?: string;
    riskLevel?: RiskLevel;
    details?: Record<string, unknown>;
  }): AuditLogEntry {
    ensureDir(path.dirname(this.filePath));
    const base: Omit<AuditLogEntry, 'hash'> = {
      seq: this.seq + 1,
      timestamp: new Date().toISOString(),
      event: input.event,
      actor: input.actor,
      severity: input.severity ?? 'info',
      ...(input.serverId ? { serverId: input.serverId } : {}),
      ...(input.toolName ? { toolName: input.toolName } : {}),
      ...(input.riskLevel ? { riskLevel: input.riskLevel } : {}),
      details: (redactSensitiveObject(input.details ?? {}) as Record<string, unknown>) ?? {},
      prevHash: this.lastHash,
    };
    const entry: AuditLogEntry = {
      ...base,
      hash: computeEntryHash(base),
    };
    fs.appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, 'utf8');
    this.seq = entry.seq;
    this.lastHash = entry.hash;
    return entry;
  }

  readRecent(limit = 150): AuditLogEntry[] {
    if (!fs.existsSync(this.filePath)) return [];
    const raw = fs.readFileSync(this.filePath, 'utf8').trim();
    if (!raw) return [];
    const lines = raw.split(/\r?\n/).filter(Boolean).slice(-limit);
    const out: AuditLogEntry[] = [];
    for (const line of lines) {
      try {
        out.push(JSON.parse(line) as AuditLogEntry);
      } catch {
        continue;
      }
    }
    return out.reverse();
  }

  verifyIntegrity(): { valid: boolean; totalEntries: number; brokenAtSeq?: number; checkedAt: string } {
    const checkedAt = new Date().toISOString();
    if (!fs.existsSync(this.filePath)) {
      return { valid: true, totalEntries: 0, checkedAt };
    }
    const raw = fs.readFileSync(this.filePath, 'utf8').trim();
    if (!raw) {
      return { valid: true, totalEntries: 0, checkedAt };
    }
    const lines = raw.split(/\r?\n/).filter(Boolean);
    let expectedPrev = GENESIS_HASH;
    for (let i = 0; i < lines.length; i++) {
      try {
        const parsed = JSON.parse(lines[i]) as AuditLogEntry;
        if (parsed.prevHash !== expectedPrev) {
          return { valid: false, totalEntries: lines.length, brokenAtSeq: parsed.seq, checkedAt };
        }
        const { hash, ...rest } = parsed;
        const recomputed = computeEntryHash(rest);
        if (recomputed !== hash) {
          return { valid: false, totalEntries: lines.length, brokenAtSeq: parsed.seq, checkedAt };
        }
        expectedPrev = hash;
      } catch {
        return { valid: false, totalEntries: lines.length, brokenAtSeq: i + 1, checkedAt };
      }
    }
    return { valid: true, totalEntries: lines.length, checkedAt };
  }
}
