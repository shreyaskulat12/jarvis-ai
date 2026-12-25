import { EventEmitter } from 'node:events';
import type { McpServerConfig, PermissionLevel, RiskLevel, TrustStatus } from '../shared/types.js';
import { atomicWriteJson, readJsonFile } from '../shared/paths.js';
import { containsSecretPattern } from '../shared/validation.js';

interface RegistryFileSchema {
  schemaVersion: string;
  servers: McpServerConfig[];
}

interface RuntimeStateFileSchema {
  schemaVersion: string;
  servers: Record<string, { lastConnectedAt: string | null }>;
}

export interface AddServerInput {
  id: string;
  name: string;
  description?: string;
  category?: McpServerConfig['category'];
  transport: McpServerConfig['transport'];
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  url?: string;
  permissionLevel?: PermissionLevel;
  maxAllowedRisk?: RiskLevel;
  auth?: McpServerConfig['auth'];
  allowedTools?: string[];
  deniedTools?: string[];
  healthCheckIntervalMs?: number;
  autoReconnect?: boolean;
}

export class McpRegistry extends EventEmitter {
  private readonly filePath: string;
  private readonly stateFilePath: string;
  private servers = new Map<string, McpServerConfig>();
  private runtimeState = new Map<string, { lastConnectedAt: string | null }>();
  private schemaVersion = '3.0.0';

  constructor(filePath: string, stateFilePath?: string) {
    super();
    this.filePath = filePath;
    // Never allow runtime connection timestamps to be written back into mcp-registry.json
    this.stateFilePath =
      stateFilePath ??
      `${filePath.replace(/\.json$/i, '')}.state.json`;
    this.load();
  }

  private saveState(): void {
    const serversObj: Record<string, { lastConnectedAt: string | null }> = {};
    for (const [id, st] of this.runtimeState.entries()) {
      serversObj[id] = { lastConnectedAt: st.lastConnectedAt };
    }
    const payload: RuntimeStateFileSchema = {
      schemaVersion: '1.0.0',
      servers: serversObj,
    };
    atomicWriteJson(this.stateFilePath, payload);
  }

  load(): McpServerConfig[] {
    const parsed = readJsonFile<RegistryFileSchema>(this.filePath, {
      schemaVersion: '3.0.0',
      servers: [],
    });
    this.schemaVersion = parsed.schemaVersion || '3.0.0';
    this.servers.clear();
    this.runtimeState.clear();

    if (this.stateFilePath) {
      const stateParsed = readJsonFile<RuntimeStateFileSchema>(this.stateFilePath, {
        schemaVersion: '1.0.0',
        servers: {},
      });
      for (const [id, st] of Object.entries(stateParsed.servers ?? {})) {
        if (st && typeof st.lastConnectedAt === 'string') {
          this.runtimeState.set(id, { lastConnectedAt: st.lastConnectedAt });
        }
      }
    }

    let migratedLegacyTimestamp = false;
    for (const s of parsed.servers ?? []) {
      if (s && s.id) {
        const norm = this.normalizeServer(s);
        if (this.stateFilePath) {
          const stateTs = this.runtimeState.get(s.id)?.lastConnectedAt ?? null;
          if (!stateTs && norm.lastConnectedAt) {
            // Safely migrate legacy lastConnectedAt from older mcp-registry.json into mcp-state.json
            this.runtimeState.set(s.id, { lastConnectedAt: norm.lastConnectedAt });
            migratedLegacyTimestamp = true;
          }
          norm.lastConnectedAt = this.runtimeState.get(s.id)?.lastConnectedAt ?? null;
        }
        this.servers.set(s.id, norm);
      }
    }
    if (migratedLegacyTimestamp) {
      this.saveState();
    }
    return this.list();
  }

  private normalizeServer(s: McpServerConfig): McpServerConfig {
    return {
      ...s,
      args: Array.isArray(s.args) ? s.args : [],
      env: s.env && typeof s.env === 'object' ? { ...s.env } : {},
      allowedTools: Array.isArray(s.allowedTools) && s.allowedTools.length > 0 ? s.allowedTools : ['*'],
      deniedTools: Array.isArray(s.deniedTools) ? s.deniedTools : [],
      auth: s.auth ?? { type: 'none', required: false },
      autoReconnect: s.autoReconnect ?? true,
      builtIn: Boolean(s.builtIn),
      lastConnectedAt: s.lastConnectedAt ?? null,
      trustedAt: s.trustedAt ?? null,
      trustedBy: s.trustedBy ?? null,
    };
  }

  save(): void {
    const servers = Array.from(this.servers.values()).map((s) => ({
      ...s,
      // Runtime timestamps always live in stateFilePath, never in static registry config
      lastConnectedAt: null,
    }));
    const payload: RegistryFileSchema = {
      schemaVersion: this.schemaVersion,
      servers,
    };
    atomicWriteJson(this.filePath, payload);
  }

  list(): McpServerConfig[] {
    return Array.from(this.servers.values()).map((s) => ({ ...s }));
  }

  get(id: string): McpServerConfig | undefined {
    const found = this.servers.get(id);
    return found ? { ...found } : undefined;
  }

  /**
   * Registers a new server. Non-built-in servers ALWAYS start as `pending_review` and `enabled: false`
   * until the user explicitly approves trust — never auto-trusting arbitrary servers.
   */
  add(input: AddServerInput): McpServerConfig {
    const id = input.id.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-');
    if (!id) {
      throw new Error('Server identifier is required.');
    }
    if (this.servers.has(id)) {
      throw new Error(`MCP server "${id}" is already registered.`);
    }

    const serialized = JSON.stringify({ args: input.args ?? [], env: input.env ?? {}, url: input.url ?? '' });
    const leaked = containsSecretPattern(serialized);
    if (leaked) {
      throw new Error(
        `Refused to register server: configuration appears to contain a plaintext secret (${leaked}). Store secrets in Windows Credential Manager via secretName instead.`
      );
    }

    if (input.transport === 'stdio' && !input.command?.trim()) {
      throw new Error('STDIO MCP server requires a command.');
    }
    if (input.transport === 'streamable_http' && !input.url?.trim()) {
      throw new Error('Streamable HTTP MCP server requires an endpoint URL.');
    }

    const config: McpServerConfig = this.normalizeServer({
      id,
      name: input.name.trim() || id,
      description: input.description?.trim() || 'Custom MCP server integration.',
      category: input.category ?? 'custom',
      transport: input.transport,
      command: input.command?.trim(),
      args: input.args ?? [],
      cwd: input.cwd?.trim() || '.',
      env: input.env ?? {},
      url: input.url?.trim(),
      builtIn: false,
      enabled: false,
      trustStatus: 'pending_review',
      permissionLevel: input.permissionLevel ?? 'read_only',
      maxAllowedRisk: input.maxAllowedRisk ?? 'low',
      auth: input.auth ?? { type: 'none', required: false },
      allowedTools: input.allowedTools ?? ['*'],
      deniedTools: input.deniedTools ?? [],
      healthCheckIntervalMs: input.healthCheckIntervalMs ?? 30000,
      autoReconnect: input.autoReconnect ?? true,
      lastConnectedAt: null,
      trustedAt: null,
      trustedBy: null,
    });

    this.servers.set(id, config);
    this.save();
    this.emit('changed', { action: 'add', server: config });
    return { ...config };
  }

  update(id: string, patch: Partial<Omit<McpServerConfig, 'id' | 'builtIn'>>): McpServerConfig {
    const existing = this.servers.get(id);
    if (!existing) {
      throw new Error(`MCP server "${id}" not found.`);
    }

    const checkPayload = JSON.stringify({
      args: patch.args ?? existing.args ?? [],
      env: patch.env ?? existing.env ?? {},
      url: patch.url ?? existing.url ?? '',
    });
    const leaked = containsSecretPattern(checkPayload);
    if (leaked) {
      throw new Error(
        `Refused to update server: plaintext secret detected (${leaked}). Use Windows Credential Manager instead.`
      );
    }

    // If transport endpoint/command changes on an external server, reset trust to pending_review!
    const endpointChanged =
      !existing.builtIn &&
      ((patch.url !== undefined && patch.url !== existing.url) ||
        (patch.command !== undefined && patch.command !== existing.command) ||
        (patch.args !== undefined && JSON.stringify(patch.args) !== JSON.stringify(existing.args)));

    const updated: McpServerConfig = this.normalizeServer({
      ...existing,
      ...patch,
      id: existing.id,
      builtIn: existing.builtIn,
      ...(endpointChanged && !patch.trustStatus
        ? { trustStatus: 'pending_review' as TrustStatus, trustedAt: null, trustedBy: null, enabled: false }
        : {}),
    });

    this.servers.set(id, updated);
    this.save();
    this.emit('changed', { action: 'update', server: updated });
    return { ...updated };
  }

  setTrustStatus(id: string, trustStatus: TrustStatus, approvedBy = 'user'): McpServerConfig {
    const existing = this.servers.get(id);
    if (!existing) throw new Error(`MCP server "${id}" not found.`);
    const updated = this.update(id, {
      trustStatus,
      trustedAt: trustStatus === 'trusted' ? new Date().toISOString() : null,
      trustedBy: trustStatus === 'trusted' ? approvedBy : null,
      ...(trustStatus !== 'trusted' ? { enabled: false } : {}),
    });
    return updated;
  }

  setEnabled(id: string, enabled: boolean): McpServerConfig {
    const existing = this.servers.get(id);
    if (!existing) throw new Error(`MCP server "${id}" not found.`);
    if (enabled && existing.trustStatus !== 'trusted') {
      throw new Error(
        `Cannot enable server "${existing.name}" because its trust status is "${existing.trustStatus}". Approve trust first.`
      );
    }
    return this.update(id, { enabled });
  }

  updatePermissions(
    id: string,
    perms: Pick<McpServerConfig, 'permissionLevel' | 'maxAllowedRisk' | 'allowedTools' | 'deniedTools'>
  ): McpServerConfig {
    return this.update(id, perms);
  }

  markConnected(id: string): void {
    const existing = this.servers.get(id);
    if (!existing) return;
    const now = new Date().toISOString();
    existing.lastConnectedAt = now;
    this.servers.set(id, existing);
    this.runtimeState.set(id, { lastConnectedAt: now });
    this.saveState();
  }

  remove(id: string): boolean {
    const existing = this.servers.get(id);
    if (!existing) return false;
    this.servers.delete(id);
    this.runtimeState.delete(id);
    this.save();
    this.saveState();
    this.emit('changed', { action: 'remove', serverId: id });
    return true;
  }
}
