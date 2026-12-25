import dns from 'node:dns/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  ToolListChangedNotificationSchema,
  ResourceListChangedNotificationSchema,
  PromptListChangedNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type {
  ErrorCategory,
  JarvisConfig,
  McpPromptDescriptor,
  McpResourceDescriptor,
  McpServerConfig,
  McpServerStatus,
  McpToolDescriptor,
  ServerConnectionState,
} from '../shared/types.js';
import type { JarvisLogger } from '../shared/logger.js';
import { resolveApprovedRoots } from '../shared/paths.js';
import type { SecretStore } from '../security/secret-store.js';
import type { AuditLog } from '../security/audit-log.js';
import type { PermissionManager } from '../security/permission-manager.js';
import { verifyServerTrust } from '../security/trust-verifier.js';
import type { McpRegistry } from './registry.js';
import { computeToolDiff, validateAndNormalizeTools, type RawMcpTool, type ToolDiff } from './tool-validator.js';

type AnyTransport = StdioClientTransport | StreamableHTTPClientTransport;

interface ServerRuntime {
  state: ServerConnectionState;
  client: Client | null;
  transport: AnyTransport | null;
  authStatus: McpServerStatus['authStatus'];
  lastHealthCheckAt: string | null;
  lastError: string | null;
  lastErrorCategory: ErrorCategory | null;
  reconnectAttempts: number;
  nextReconnectAt: string | null;
  reconnectTimer: NodeJS.Timeout | null;
  healthTimer: NodeJS.Timeout | null;
  manualDisconnect: boolean;
  connectPromise: Promise<boolean> | null;
  latencyMs: number | null;
  tools: McpToolDescriptor[];
  resources: McpResourceDescriptor[];
  prompts: McpPromptDescriptor[];
  recentToolDiff: ToolDiff | null;
}

export function calculateBackoffDelay(
  attempt: number,
  cfg: JarvisConfig['mcp']['reconnect'],
  randomFn: () => number = Math.random
): number {
  const exponent = Math.max(0, attempt - 1);
  const base = Math.min(cfg.maxDelayMs, cfg.initialDelayMs * Math.pow(cfg.backoffMultiplier, exponent));
  const jitter = base * cfg.jitterRatio * (randomFn() * 2 - 1);
  return Math.max(250, Math.round(base + jitter));
}

export function classifyConnectionError(err: unknown): ErrorCategory {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  if (
    msg.includes('401') ||
    msg.includes('403') ||
    msg.includes('unauthorized') ||
    msg.includes('forbidden') ||
    msg.includes('invalid api key') ||
    msg.includes('auth') ||
    msg.includes('missing credential')
  ) {
    return 'auth_required';
  }
  if (
    msg.includes('enoent') ||
    msg.includes('invalid url') ||
    msg.includes('syntaxerror') ||
    msg.includes('module_not_found') ||
    msg.includes('cannot find module')
  ) {
    return 'permanent';
  }
  if (msg.includes('timeout') || msg.includes('timed out')) {
    return 'timeout';
  }
  return 'transient';
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

export class McpConnectionManager extends EventEmitter {
  private readonly projectRoot: string;
  private readonly dataRoot: string;
  private readonly registry: McpRegistry;
  private readonly secretStore: SecretStore;
  private readonly permissionManager: PermissionManager;
  private readonly auditLog: AuditLog;
  private readonly logger: JarvisLogger;
  private config: JarvisConfig;
  private readonly runtimes = new Map<string, ServerRuntime>();
  private networkTimer: NodeJS.Timeout | null = null;
  private networkOnline = true;
  private shuttingDown = false;

  constructor(deps: {
    projectRoot: string;
    dataRoot?: string;
    config: JarvisConfig;
    registry: McpRegistry;
    secretStore: SecretStore;
    permissionManager: PermissionManager;
    auditLog: AuditLog;
    logger: JarvisLogger;
  }) {
    super();
    this.projectRoot = deps.projectRoot;
    this.dataRoot = deps.dataRoot ?? deps.projectRoot;
    this.config = deps.config;
    this.registry = deps.registry;
    this.secretStore = deps.secretStore;
    this.permissionManager = deps.permissionManager;
    this.auditLog = deps.auditLog;
    this.logger = deps.logger;

    for (const server of this.registry.list()) {
      this.ensureRuntime(server);
    }

    this.registry.on('changed', (evt: { action: string; server?: McpServerConfig; serverId?: string }) => {
      if (evt.action === 'add' && evt.server) {
        this.ensureRuntime(evt.server);
        this.emitStatus(evt.server.id);
      } else if (evt.action === 'remove' && evt.serverId) {
        void this.disconnectServer(evt.serverId, true).then(() => {
          this.runtimes.delete(evt.serverId!);
          this.emit('registry_updated');
        });
      } else if (evt.action === 'update' && evt.server) {
        this.ensureRuntime(evt.server);
        this.recomputeServerToolPermissions(evt.server);
        this.emitStatus(evt.server.id);
      }
    });
  }

  updateConfig(config: JarvisConfig): void {
    this.config = config;
  }

  isNetworkOnline(): boolean {
    return this.networkOnline;
  }

  private ensureRuntime(server: McpServerConfig): ServerRuntime {
    let rt = this.runtimes.get(server.id);
    if (!rt) {
      rt = {
        state: server.enabled ? 'disconnected' : 'disabled',
        client: null,
        transport: null,
        authStatus: server.auth.required ? 'unconfigured' : 'not_required',
        lastHealthCheckAt: null,
        lastError: null,
        lastErrorCategory: null,
        reconnectAttempts: 0,
        nextReconnectAt: null,
        reconnectTimer: null,
        healthTimer: null,
        manualDisconnect: false,
        connectPromise: null,
        latencyMs: null,
        tools: [],
        resources: [],
        prompts: [],
        recentToolDiff: null,
      };
      this.runtimes.set(server.id, rt);
    }
    return rt;
  }

  private recomputeServerToolPermissions(server: McpServerConfig): void {
    const rt = this.runtimes.get(server.id);
    if (!rt || rt.tools.length === 0) return;
    rt.tools = rt.tools.map((t) => ({
      ...t,
      permitted: t.schemaValid && this.permissionManager.isToolAllowedByPolicy(server, t.name, t.riskLevel),
    }));
  }

  private emitStatus(serverId: string): void {
    const status = this.getServerStatus(serverId);
    if (status) {
      this.emit('status', status);
    }
  }

  private async resolveAuthStatus(server: McpServerConfig): Promise<{
    status: McpServerStatus['authStatus'];
    secret: string | null;
  }> {
    if (server.auth.type === 'none' || !server.auth.secretName) {
      return { status: 'not_required', secret: null };
    }
    const secret = await this.secretStore.getSecret(server.auth.secretName);
    if (!secret) {
      return {
        status: server.auth.required ? 'missing' : 'unconfigured',
        secret: null,
      };
    }
    return { status: 'configured', secret };
  }

  /**
   * Automatic Startup Connection Engine:
   * Loads registry, checks trust & security rules, resolves credentials, and auto-connects
   * ONLY enabled + explicitly trusted servers.
   */
  async autoConnectAll(): Promise<void> {
    this.shuttingDown = false;
    const servers = this.registry.list();
    this.logger.info('mcp-engine', `Starting automatic MCP connection sequence (${servers.length} registered servers).`);

    this.auditLog.append({
      event: 'mcp_auto_connect_start',
      actor: 'mcp-engine',
      severity: 'info',
      details: { totalRegistered: servers.length },
    });

    await Promise.allSettled(
      servers.map(async (server) => {
        const rt = this.ensureRuntime(server);
        if (!server.enabled) {
          rt.state = server.trustStatus === 'pending_review' ? 'disconnected' : 'disabled';
          const auth = await this.resolveAuthStatus(server);
          rt.authStatus = auth.status;
          this.emitStatus(server.id);
          return;
        }
        if (server.trustStatus !== 'trusted') {
          rt.state = 'trust_blocked';
          rt.lastError = `Server trust status is "${server.trustStatus}". Explicit approval required.`;
          rt.lastErrorCategory = 'trust_blocked';
          this.emitStatus(server.id);
          return;
        }
        if (!this.config.mcp.autoConnectOnStartup) {
          rt.state = 'disconnected';
          this.emitStatus(server.id);
          return;
        }
        await this.connectServer(server.id, { isAuto: true });
      })
    );

    this.startNetworkMonitor();
    this.emit('startup_complete', this.getAllStatuses());
  }

  async connectServer(serverId: string, opts: { isAuto?: boolean; isRetry?: boolean } = {}): Promise<boolean> {
    const server = this.registry.get(serverId);
    if (!server) return false;
    const rt = this.ensureRuntime(server);

    if (rt.connectPromise) {
      return rt.connectPromise;
    }

    if (this.shuttingDown) return false;

    const promise = this.doConnectServer(server, rt, opts).finally(() => {
      rt.connectPromise = null;
    });
    rt.connectPromise = promise;
    return promise;
  }

  private async doConnectServer(
    server: McpServerConfig,
    rt: ServerRuntime,
    opts: { isAuto?: boolean; isRetry?: boolean }
  ): Promise<boolean> {
    this.clearTimers(rt);
    if (!opts.isRetry) {
      rt.manualDisconnect = false;
      rt.reconnectAttempts = 0;
    }
    rt.nextReconnectAt = null;

    if (!server.enabled) {
      rt.state = 'disabled';
      rt.lastError = null;
      rt.lastErrorCategory = 'disabled';
      this.emitStatus(server.id);
      return false;
    }

    // 1. Trust and security verification (never auto-trust unknown servers!)
    const trust = verifyServerTrust(server, this.projectRoot);
    if (!trust.passed) {
      rt.state = 'trust_blocked';
      rt.lastError = trust.summary;
      rt.lastErrorCategory = 'trust_blocked';
      this.logger.warn('mcp-engine', `Blocked connection to "${server.id}": ${trust.summary}`, server.id);
      this.auditLog.append({
        event: 'mcp_connect_trust_blocked',
        actor: 'security',
        severity: 'warning',
        serverId: server.id,
        details: { summary: trust.summary, score: trust.score },
      });
      this.emitStatus(server.id);
      return false;
    }

    // 2. Credential resolution from SecretStore (never plaintext config!)
    const auth = await this.resolveAuthStatus(server);
    rt.authStatus = auth.status;
    if (server.auth.required && !auth.secret) {
      rt.state = 'auth_required';
      rt.lastError = `Missing credential "${server.auth.secretName}". Add it in Security -> Secret Vault.`;
      rt.lastErrorCategory = 'auth_required';
      this.logger.warn('mcp-engine', rt.lastError, server.id);
      this.emit('auth_required', { serverId: server.id, serverName: server.name, secretName: server.auth.secretName });
      this.emitStatus(server.id);
      return false;
    }

    // 3. Tear down previous client/transport cleanly
    await this.closeTransportOnly(rt);

    rt.state = opts.isRetry ? 'reconnecting' : 'connecting';
    rt.lastError = null;
    rt.lastErrorCategory = null;
    this.emitStatus(server.id);

    const startedAt = Date.now();
    try {
      const transport = this.buildTransport(server, auth.secret);
      const client = new Client(
        { name: 'jarvis-v3-host', version: this.config.version },
        { capabilities: {} }
      );

      // Register dynamic change notifications
      client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
        this.logger.info('mcp-discovery', `Server "${server.id}" signaled tools/list_changed — refreshing.`, server.id);
        await this.refreshCapabilities(server.id);
      });
      client.setNotificationHandler(ResourceListChangedNotificationSchema, async () => {
        await this.refreshCapabilities(server.id);
      });
      client.setNotificationHandler(PromptListChangedNotificationSchema, async () => {
        await this.refreshCapabilities(server.id);
      });

      await withTimeout(client.connect(transport), this.config.mcp.connectTimeoutMs, `Connect to ${server.id}`);

      // Drain STDIO child stderr into JARVIS logs so the OS pipe buffer never stalls
      if (transport instanceof StdioClientTransport && transport.stderr) {
        transport.stderr.on('data', (chunk: Buffer) => {
          const text = chunk.toString('utf8').trim();
          if (text) {
            this.logger.info(`mcp:${server.id}`, text.slice(0, 400), server.id);
          }
        });
      }

      rt.client = client;
      rt.transport = transport;
      rt.latencyMs = Date.now() - startedAt;
      rt.state = 'connected';
      rt.reconnectAttempts = 0;
      rt.nextReconnectAt = null;
      rt.lastHealthCheckAt = new Date().toISOString();

      // Wire unexpected close handler for auto-reconnect
      transport.onclose = () => {
        if (this.shuttingDown || rt.manualDisconnect) return;
        if (rt.state === 'connected') {
          this.handleUnexpectedDisconnect(server.id, 'Transport closed unexpectedly.');
        }
      };
      transport.onerror = (err: Error) => {
        if (this.shuttingDown || rt.manualDisconnect) return;
        this.logger.warn('mcp-engine', `Transport error on "${server.id}": ${err.message}`, server.id);
      };

      this.registry.markConnected(server.id);

      // 4. Dynamic tool, resource & prompt discovery + schema validation
      await this.discoverCapabilities(server, rt);

      // 5. Start health monitoring loop
      this.startHealthCheck(server);

      this.logger.info(
        'mcp-engine',
        `Connected "${server.id}" (${rt.tools.length} tools, ${rt.tools.filter((t) => t.permitted).length} permitted, ${rt.latencyMs}ms).`,
        server.id
      );
      this.auditLog.append({
        event: 'mcp_connected',
        actor: opts.isAuto ? 'mcp-auto-engine' : 'user',
        severity: 'info',
        serverId: server.id,
        details: {
          transport: server.transport,
          latencyMs: rt.latencyMs,
          toolCount: rt.tools.length,
          permittedToolCount: rt.tools.filter((t) => t.permitted).length,
          resourceCount: rt.resources.length,
          promptCount: rt.prompts.length,
        },
      });
      this.emitStatus(server.id);
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const category = classifyConnectionError(err);
      await this.closeTransportOnly(rt);

      // Remove unavailable tools from active registry immediately
      if (rt.tools.length > 0) {
        rt.tools = [];
      }
      rt.resources = [];
      rt.prompts = [];
      rt.lastError = message;
      rt.lastErrorCategory = category;

      if (category === 'auth_required') {
        rt.state = 'auth_required';
        rt.authStatus = 'rejected';
        this.emit('auth_required', {
          serverId: server.id,
          serverName: server.name,
          secretName: server.auth.secretName,
          reason: message,
        });
      } else {
        rt.state = 'error';
      }

      this.logger.error('mcp-engine', `Failed to connect "${server.id}" [${category}]: ${message}`, server.id);
      this.auditLog.append({
        event: 'mcp_connect_failed',
        actor: 'mcp-engine',
        severity: category === 'auth_required' ? 'warning' : 'error',
        serverId: server.id,
        details: { category, error: message },
      });

      this.emitStatus(server.id);

      // Only retry transient / timeout failures — NEVER auth_required or permanent errors
      if ((category === 'transient' || category === 'timeout') && !rt.manualDisconnect) {
        this.scheduleReconnect(server, rt);
      }
      return false;
    }
  }

  private buildTransport(server: McpServerConfig, authSecret: string | null): AnyTransport {
    if (server.transport === 'stdio') {
      const rawCommand = server.command ?? 'node';
      const isElectronNode =
        Boolean(process.versions.electron) &&
        (rawCommand === 'node' || rawCommand === 'node.exe');
      const command = isElectronNode ? process.execPath : rawCommand;
      const cwd = server.cwd
        ? path.isAbsolute(server.cwd)
          ? server.cwd
          : path.resolve(this.projectRoot, server.cwd)
        : this.projectRoot;

      const userDataRoot = process.env.JARVIS_USER_DATA
        ? path.resolve(process.env.JARVIS_USER_DATA)
        : this.dataRoot;
      const approvedFileRoots = resolveApprovedRoots(userDataRoot, this.config.security.approvedFileRoots);
      const approvedDevRoots = resolveApprovedRoots(userDataRoot, this.config.security.approvedDevRoots);

      // Only pass minimal safe environment + explicitly configured non-secret server env + optional server secret
      const childEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (typeof v === 'string' && !/OPENAI_API_KEY|GEMINI_API_KEY|EMAIL_MCP_TOKEN|CALENDAR_MCP_TOKEN/i.test(k)) {
          childEnv[k] = v;
        }
      }
      if (isElectronNode) {
        childEnv.ELECTRON_RUN_AS_NODE = '1';
      }
      childEnv.JARVIS_ROOT = this.projectRoot;
      childEnv.JARVIS_USER_DATA = userDataRoot;
      childEnv.JARVIS_APPROVED_FILE_ROOTS = JSON.stringify(approvedFileRoots);
      childEnv.JARVIS_APPROVED_DEV_ROOTS = JSON.stringify(approvedDevRoots);
      childEnv.JARVIS_ALLOWLISTED_APPS = JSON.stringify(this.config.security.allowlistedApps);
      childEnv.JARVIS_ALLOWED_CMD_PREFIXES = JSON.stringify(this.config.security.allowedCommandPrefixes);
      if (server.env) {
        for (const [k, v] of Object.entries(server.env)) {
          if (typeof v === 'string') childEnv[k] = v;
        }
      }
      if (authSecret && server.auth.secretName) {
        childEnv[server.auth.secretName] = authSecret;
      }

      return new StdioClientTransport({
        command,
        args: server.args ?? [],
        cwd,
        env: childEnv,
        stderr: 'pipe',
      });
    }

    if (server.transport === 'streamable_http') {
      if (!server.url) {
        throw new Error('Missing URL for Streamable HTTP MCP server.');
      }
      const headers: Record<string, string> = {};
      if (authSecret) {
        const headerName = server.auth.headerName || 'Authorization';
        headers[headerName] =
          server.auth.type === 'bearer_secret' || server.auth.type === 'oauth_token_secret'
            ? authSecret.startsWith('Bearer ')
              ? authSecret
              : `Bearer ${authSecret}`
            : authSecret;
      }
      return new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers },
      });
    }

    throw new Error(`Unsupported transport: ${String(server.transport)}`);
  }

  private async discoverCapabilities(server: McpServerConfig, rt: ServerRuntime): Promise<void> {
    if (!rt.client) return;
    const prevTools = [...rt.tools];

    // Tools discovery
    let rawTools: RawMcpTool[] = [];
    try {
      const toolResult = await withTimeout(rt.client.listTools(), this.config.mcp.connectTimeoutMs, `listTools(${server.id})`);
      rawTools = (toolResult.tools ?? []) as RawMcpTool[];
    } catch (err) {
      this.logger.warn(
        'mcp-discovery',
        `listTools failed on "${server.id}": ${err instanceof Error ? err.message : String(err)}`,
        server.id
      );
    }

    const nextTools = validateAndNormalizeTools(
      server,
      rawTools,
      this.permissionManager,
      this.config.security.treatToolDescriptionsAsUntrusted
    );
    const diff = computeToolDiff(prevTools, nextTools);
    rt.tools = nextTools;
    if (diff) {
      rt.recentToolDiff = diff;
      this.logger.info(
        'mcp-discovery',
        `Tool diff for "${server.id}": +${diff.added.length} -${diff.removed.length} ~${diff.changed.length}`,
        server.id
      );
      this.emit('tools_changed', { serverId: server.id, diff });
    }

    // Warn on prompt-injection markers detected in tool descriptions
    for (const tool of nextTools) {
      if (tool.injectionFlags.length > 0) {
        this.logger.warn(
          'mcp-security',
          `Tool "${server.id}.${tool.name}" description flagged for potential prompt injection: ${tool.injectionFlags.join(', ')}`,
          server.id
        );
        this.auditLog.append({
          event: 'tool_description_flagged',
          actor: 'security',
          severity: 'warning',
          serverId: server.id,
          toolName: tool.name,
          details: { flags: tool.injectionFlags },
        });
      }
      if (!tool.schemaValid) {
        this.logger.warn(
          'mcp-discovery',
          `Tool "${server.id}.${tool.name}" excluded due to invalid schema: ${tool.schemaErrors.join('; ')}`,
          server.id
        );
      }
    }

    // Resources discovery (optional capability)
    try {
      const caps = rt.client.getServerCapabilities();
      if (caps?.resources) {
        const resResult = await withTimeout(rt.client.listResources(), 8000, `listResources(${server.id})`);
        rt.resources = (resResult.resources ?? []).map((r) => ({
          serverId: server.id,
          uri: r.uri,
          name: r.name,
          description: r.description,
          mimeType: r.mimeType,
        }));
      } else {
        rt.resources = [];
      }
    } catch {
      rt.resources = [];
    }

    // Prompts discovery (optional capability)
    try {
      const caps = rt.client.getServerCapabilities();
      if (caps?.prompts) {
        const promptResult = await withTimeout(rt.client.listPrompts(), 8000, `listPrompts(${server.id})`);
        rt.prompts = (promptResult.prompts ?? []).map((p) => ({
          serverId: server.id,
          name: p.name,
          description: p.description,
          arguments: p.arguments,
        }));
      } else {
        rt.prompts = [];
      }
    } catch {
      rt.prompts = [];
    }

    this.emit('tools_updated', this.getActiveTools());
  }

  async refreshCapabilities(serverId: string): Promise<boolean> {
    const server = this.registry.get(serverId);
    const rt = this.runtimes.get(serverId);
    if (!server || !rt || rt.state !== 'connected' || !rt.client) return false;
    await this.discoverCapabilities(server, rt);
    this.emitStatus(serverId);
    return true;
  }

  private handleUnexpectedDisconnect(serverId: string, reason: string): void {
    const server = this.registry.get(serverId);
    const rt = this.runtimes.get(serverId);
    if (!server || !rt) return;

    this.clearTimers(rt);
    rt.client = null;
    rt.transport = null;
    rt.tools = []; // Immediately purge unavailable tools from active registry
    rt.resources = [];
    rt.prompts = [];
    rt.state = 'disconnected';
    rt.lastError = reason;
    rt.lastErrorCategory = 'transient';
    this.logger.warn('mcp-engine', `Disconnected "${serverId}": ${reason}`, serverId);
    this.auditLog.append({
      event: 'mcp_disconnected',
      actor: 'mcp-engine',
      severity: 'warning',
      serverId,
      details: { reason },
    });
    this.emit('tools_updated', this.getActiveTools());
    this.emitStatus(serverId);

    this.scheduleReconnect(server, rt);
  }

  private scheduleReconnect(server: McpServerConfig, rt: ServerRuntime): void {
    if (this.shuttingDown || rt.manualDisconnect) return;
    if (!this.config.mcp.reconnect.enabled || !server.autoReconnect || !server.enabled) return;
    if (server.trustStatus !== 'trusted') return;

    const maxRetries = this.config.mcp.reconnect.maxRetries;
    if (rt.reconnectAttempts >= maxRetries) {
      rt.nextReconnectAt = null;
      this.logger.error(
        'mcp-engine',
        `Reconnect cap reached (${maxRetries}/${maxRetries}) for "${server.id}". Manual reconnect required.`,
        server.id
      );
      this.emitStatus(server.id);
      return;
    }

    rt.reconnectAttempts += 1;
    const delayMs = calculateBackoffDelay(rt.reconnectAttempts, this.config.mcp.reconnect);
    rt.nextReconnectAt = new Date(Date.now() + delayMs).toISOString();
    rt.state = 'reconnecting';

    this.logger.info(
      'mcp-engine',
      `Scheduling reconnect ${rt.reconnectAttempts}/${maxRetries} for "${server.id}" in ${Math.round(delayMs / 1000)}s.`,
      server.id
    );

    rt.reconnectTimer = setTimeout(() => {
      rt.reconnectTimer = null;
      void this.connectServer(server.id, { isRetry: true });
    }, delayMs);
    rt.reconnectTimer.unref?.();
    this.emitStatus(server.id);
  }

  private startHealthCheck(server: McpServerConfig): void {
    const rt = this.runtimes.get(server.id);
    if (!rt) return;
    if (rt.healthTimer) clearInterval(rt.healthTimer);
    const intervalMs = server.healthCheckIntervalMs ?? this.config.mcp.healthCheckIntervalMs;
    if (intervalMs <= 0) return;

    rt.healthTimer = setInterval(async () => {
      if (this.shuttingDown || !rt.client || rt.state !== 'connected') return;
      const started = Date.now();
      try {
        try {
          await withTimeout(rt.client.ping(), 8000, `ping(${server.id})`);
        } catch {
          await withTimeout(rt.client.listTools(), 8000, `listTools(${server.id})`);
        }
        rt.latencyMs = Date.now() - started;
        rt.lastHealthCheckAt = new Date().toISOString();
        this.emitStatus(server.id);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.handleUnexpectedDisconnect(server.id, `Health check failed: ${msg}`);
      }
    }, intervalMs);
    rt.healthTimer.unref?.();
  }

  private startNetworkMonitor(): void {
    if (this.networkTimer) clearInterval(this.networkTimer);
    const intervalMs = this.config.mcp.networkCheckIntervalMs;
    if (intervalMs <= 0) return;

    this.networkTimer = setInterval(async () => {
      if (this.shuttingDown) return;
      try {
        await dns.lookup('dns.google');
        this.setNetworkOnline(true);
      } catch {
        this.setNetworkOnline(false);
      }
    }, intervalMs);
    this.networkTimer.unref?.();
  }

  setNetworkOnline(online: boolean): void {
    const wasOffline = !this.networkOnline;
    this.networkOnline = online;
    if (online && wasOffline) {
      this.logger.info('mcp-engine', 'Network connectivity restored — retrying eligible remote MCP servers.');
      for (const server of this.registry.list()) {
        if (server.transport !== 'streamable_http' || !server.enabled || server.trustStatus !== 'trusted') continue;
        const rt = this.runtimes.get(server.id);
        if (!rt || rt.manualDisconnect) continue;
        if (rt.state === 'error' || rt.state === 'disconnected' || rt.state === 'reconnecting') {
          if (rt.lastErrorCategory === 'transient' || rt.lastErrorCategory === 'timeout') {
            rt.reconnectAttempts = 0;
            void this.connectServer(server.id, { isRetry: true });
          }
        }
      }
    }
    this.emit('network_status', { online });
  }

  private clearTimers(rt: ServerRuntime): void {
    if (rt.reconnectTimer) {
      clearTimeout(rt.reconnectTimer);
      rt.reconnectTimer = null;
    }
    if (rt.healthTimer) {
      clearInterval(rt.healthTimer);
      rt.healthTimer = null;
    }
  }

  private async closeTransportOnly(rt: ServerRuntime): Promise<void> {
    const client = rt.client;
    const transport = rt.transport;
    rt.client = null;
    rt.transport = null;
    try {
      if (client) await client.close();
    } catch {
      // Ignore close errors
    }
    try {
      if (transport) await transport.close();
    } catch {
      // Ignore close errors
    }
  }

  async disconnectServer(serverId: string, silent = false): Promise<void> {
    const rt = this.runtimes.get(serverId);
    if (!rt) return;
    rt.manualDisconnect = true;
    this.clearTimers(rt);
    await this.closeTransportOnly(rt);
    rt.tools = [];
    rt.resources = [];
    rt.prompts = [];
    rt.nextReconnectAt = null;
    const server = this.registry.get(serverId);
    rt.state = server && !server.enabled ? 'disabled' : 'disconnected';
    rt.lastErrorCategory = 'manual_disconnect';
    rt.lastError = null;
    if (!silent) {
      this.logger.info('mcp-engine', `Manually disconnected "${serverId}".`, serverId);
      this.auditLog.append({
        event: 'mcp_manual_disconnect',
        actor: 'user',
        severity: 'info',
        serverId,
        details: {},
      });
    }
    this.emit('tools_updated', this.getActiveTools());
    this.emitStatus(serverId);
  }

  async disconnectAll(): Promise<void> {
    await Promise.allSettled(Array.from(this.runtimes.keys()).map((id) => this.disconnectServer(id, true)));
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.networkTimer) {
      clearInterval(this.networkTimer);
      this.networkTimer = null;
    }
    await this.disconnectAll();
  }

  getClient(serverId: string): Client | null {
    const rt = this.runtimes.get(serverId);
    if (!rt || rt.state !== 'connected') return null;
    return rt.client;
  }

  getActiveTools(): McpToolDescriptor[] {
    const out: McpToolDescriptor[] = [];
    for (const rt of this.runtimes.values()) {
      if (rt.state === 'connected') {
        out.push(...rt.tools.filter((t) => t.permitted && t.schemaValid));
      }
    }
    return out;
  }

  getAllDiscoveredTools(): McpToolDescriptor[] {
    const out: McpToolDescriptor[] = [];
    for (const rt of this.runtimes.values()) {
      if (rt.state === 'connected') {
        out.push(...rt.tools);
      }
    }
    return out;
  }

  findToolByQualifiedName(qualifiedName: string): McpToolDescriptor | undefined {
    for (const tool of this.getAllDiscoveredTools()) {
      if (tool.qualifiedName === qualifiedName) return tool;
    }
    return undefined;
  }

  findTool(serverId: string, toolName: string): McpToolDescriptor | undefined {
    const rt = this.runtimes.get(serverId);
    if (!rt || rt.state !== 'connected') return undefined;
    return rt.tools.find((t) => t.name === toolName);
  }

  getServerStatus(serverId: string): McpServerStatus | null {
    const server = this.registry.get(serverId);
    if (!server) return null;
    const rt = this.ensureRuntime(server);
    const endpointLabel =
      server.transport === 'stdio'
        ? `${server.command ?? 'node'} ${(server.args ?? []).join(' ')}`.trim()
        : server.url ?? '';

    return {
      id: server.id,
      name: server.name,
      description: server.description,
      category: server.category,
      transport: server.transport,
      endpointLabel,
      builtIn: Boolean(server.builtIn),
      enabled: server.enabled,
      trustStatus: server.trustStatus,
      permissionLevel: server.permissionLevel,
      maxAllowedRisk: server.maxAllowedRisk,
      state: rt.state,
      authStatus: rt.authStatus,
      authConfig: server.auth,
      lastConnectedAt: server.lastConnectedAt,
      lastHealthCheckAt: rt.lastHealthCheckAt,
      lastError: rt.lastError,
      lastErrorCategory: rt.lastErrorCategory,
      reconnectAttempts: rt.reconnectAttempts,
      maxReconnectAttempts: this.config.mcp.reconnect.maxRetries,
      nextReconnectAt: rt.nextReconnectAt,
      autoReconnect: server.autoReconnect,
      toolCount: rt.tools.length,
      permittedToolCount: rt.tools.filter((t) => t.permitted).length,
      resourceCount: rt.resources.length,
      promptCount: rt.prompts.length,
      latencyMs: rt.latencyMs,
      tools: rt.tools.map((t) => ({ ...t })),
      resources: rt.resources.map((r) => ({ ...r })),
      prompts: rt.prompts.map((p) => ({ ...p })),
      recentToolDiff: rt.recentToolDiff,
    };
  }

  getAllStatuses(): McpServerStatus[] {
    return this.registry
      .list()
      .map((s) => this.getServerStatus(s.id))
      .filter((s): s is McpServerStatus => s !== null);
  }
}
