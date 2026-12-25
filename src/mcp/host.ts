import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import type {
  ErrorCategory,
  JarvisConfig,
  McpServerConfig,
  McpServerStatus,
  McpToolDescriptor,
  ToolExecutionRecord,
  TrustCheckResult,
} from '../shared/types.js';
import type { JarvisLogger } from '../shared/logger.js';
import {
  redactSecretsInString,
  redactSensitiveObject,
  validateToolArguments,
  wrapUntrustedToolOutput,
} from '../shared/validation.js';
import type { AuditLog } from '../security/audit-log.js';
import type { PermissionManager } from '../security/permission-manager.js';
import type { SecretStore } from '../security/secret-store.js';
import { verifyServerTrust } from '../security/trust-verifier.js';
import { McpRegistry, type AddServerInput } from './registry.js';
import { McpConnectionManager } from './connection-manager.js';

export interface ToolCallExecutionResult {
  record: ToolExecutionRecord;
  rawText: string;
  wrappedText: string;
  isError: boolean;
  denied?: boolean;
  approvalRequired?: boolean;
  approvalId?: string;
}

export class McpHost extends EventEmitter {
  readonly registry: McpRegistry;
  readonly connections: McpConnectionManager;
  readonly permissionManager: PermissionManager;
  readonly auditLog: AuditLog;
  readonly secretStore: SecretStore;
  readonly logger: JarvisLogger;
  private readonly projectRoot: string;
  private config: JarvisConfig;
  private readonly history: ToolExecutionRecord[] = [];
  private readonly maxHistory = 200;

  constructor(deps: {
    projectRoot: string;
    dataRoot?: string;
    registryFile: string;
    stateFile?: string;
    config: JarvisConfig;
    secretStore: SecretStore;
    permissionManager: PermissionManager;
    auditLog: AuditLog;
    logger: JarvisLogger;
  }) {
    super();
    this.projectRoot = deps.projectRoot;
    this.config = deps.config;
    this.secretStore = deps.secretStore;
    this.permissionManager = deps.permissionManager;
    this.auditLog = deps.auditLog;
    this.logger = deps.logger;
    this.registry = new McpRegistry(deps.registryFile, deps.stateFile);
    this.connections = new McpConnectionManager({
      projectRoot: deps.projectRoot,
      dataRoot: deps.dataRoot,
      config: deps.config,
      registry: this.registry,
      secretStore: deps.secretStore,
      permissionManager: deps.permissionManager,
      auditLog: deps.auditLog,
      logger: deps.logger,
    });

    this.connections.on('status', (status) => this.emit('server_status', status));
    this.connections.on('tools_updated', (tools) => this.emit('tools_updated', tools));
    this.connections.on('tools_changed', (evt) => this.emit('tools_changed', evt));
    this.connections.on('auth_required', (evt) => this.emit('auth_required', evt));
    this.connections.on('network_status', (evt) => this.emit('network_status', evt));
  }

  updateConfig(config: JarvisConfig): void {
    this.config = config;
    this.connections.updateConfig(config);
    this.permissionManager.updateConfig(config);
  }

  async initialize(): Promise<void> {
    await this.connections.autoConnectAll();
  }

  async shutdown(): Promise<void> {
    await this.connections.shutdown();
  }

  getStatuses(): McpServerStatus[] {
    return this.connections.getAllStatuses();
  }

  getActiveTools(): McpToolDescriptor[] {
    return this.connections.getActiveTools();
  }

  getToolHistory(limit = 100): ToolExecutionRecord[] {
    return this.history.slice(-limit).reverse();
  }

  inspectTrust(serverId: string): TrustCheckResult {
    const server = this.registry.get(serverId);
    if (!server) throw new Error(`Server "${serverId}" not found.`);
    return verifyServerTrust(server, this.projectRoot);
  }

  addServer(input: AddServerInput): { server: McpServerConfig; trustCheck: TrustCheckResult } {
    const server = this.registry.add(input);
    const trustCheck = verifyServerTrust(server, this.projectRoot);
    this.auditLog.append({
      event: 'mcp_server_registered',
      actor: 'user',
      severity: 'info',
      serverId: server.id,
      details: { transport: server.transport, trustStatus: server.trustStatus, trustScore: trustCheck.score },
    });
    return { server, trustCheck };
  }

  async approveTrustAndEnable(serverId: string, enableNow = true): Promise<McpServerStatus | null> {
    const server = this.registry.get(serverId);
    if (!server) throw new Error(`Server "${serverId}" not found.`);

    // Check everything EXCEPT explicit trust approval first
    const tempTrusted: McpServerConfig = { ...server, trustStatus: 'trusted' };
    const trustCheck = verifyServerTrust(tempTrusted, this.projectRoot);
    const hardErrors = trustCheck.checks.filter((c) => !c.passed && c.severity === 'error');
    if (hardErrors.length > 0) {
      throw new Error(`Security check failed: ${hardErrors.map((e) => e.detail).join(' ')}`);
    }

    this.registry.setTrustStatus(serverId, 'trusted', 'user');
    this.auditLog.append({
      event: 'mcp_server_trusted',
      actor: 'user',
      severity: 'warning',
      serverId,
      details: { score: trustCheck.score },
    });
    if (enableNow) {
      this.registry.setEnabled(serverId, true);
      await this.connections.connectServer(serverId);
    }
    return this.connections.getServerStatus(serverId);
  }

  async enableServer(serverId: string): Promise<McpServerStatus | null> {
    this.registry.setEnabled(serverId, true);
    await this.connections.connectServer(serverId);
    return this.connections.getServerStatus(serverId);
  }

  async disableServer(serverId: string): Promise<McpServerStatus | null> {
    this.registry.setEnabled(serverId, false);
    await this.connections.disconnectServer(serverId);
    return this.connections.getServerStatus(serverId);
  }

  async reconnectServer(serverId: string): Promise<McpServerStatus | null> {
    await this.connections.connectServer(serverId);
    return this.connections.getServerStatus(serverId);
  }

  async disconnectServer(serverId: string): Promise<McpServerStatus | null> {
    await this.connections.disconnectServer(serverId);
    return this.connections.getServerStatus(serverId);
  }

  async removeServer(serverId: string): Promise<boolean> {
    const server = this.registry.get(serverId);
    if (!server) return false;
    await this.connections.disconnectServer(serverId, true);
    const removed = this.registry.remove(serverId);
    if (removed) {
      this.auditLog.append({
        event: 'mcp_server_removed',
        actor: 'user',
        severity: 'warning',
        serverId,
        details: { builtIn: Boolean(server.builtIn) },
      });
    }
    return removed;
  }

  updatePermissions(
    serverId: string,
    perms: Pick<McpServerConfig, 'permissionLevel' | 'maxAllowedRisk' | 'allowedTools' | 'deniedTools'>
  ): McpServerStatus | null {
    this.registry.updatePermissions(serverId, perms);
    this.auditLog.append({
      event: 'mcp_permissions_updated',
      actor: 'user',
      severity: 'warning',
      serverId,
      details: perms,
    });
    this.emit('tools_updated', this.getActiveTools());
    return this.connections.getServerStatus(serverId);
  }

  private pushHistory(record: ToolExecutionRecord): void {
    this.history.push(record);
    if (this.history.length > this.maxHistory) {
      this.history.splice(0, this.history.length - this.maxHistory);
    }
    this.emit('tool_executed', record);
  }

  async executeTool(params: {
    serverId: string;
    toolName: string;
    args: Record<string, unknown>;
    taskId?: string | null;
    signal?: AbortSignal;
    skipApprovalForTest?: boolean;
  }): Promise<ToolCallExecutionResult> {
    const started = Date.now();
    const recordId = `exec_${crypto.randomBytes(6).toString('hex')}`;
    const server = this.registry.get(params.serverId);
    const taskId = params.taskId ?? null;

    const fail = (
      error: string,
      errorCategory: ErrorCategory,
      riskLevel: ToolExecutionRecord['riskLevel'] = 'low',
      extra: Partial<ToolCallExecutionResult> = {}
    ): ToolCallExecutionResult => {
      const record: ToolExecutionRecord = {
        id: recordId,
        timestamp: new Date().toISOString(),
        taskId,
        serverId: params.serverId,
        serverName: server?.name ?? params.serverId,
        toolName: params.toolName,
        qualifiedName: `${params.serverId}__${params.toolName}`,
        riskLevel,
        argsPreview: (redactSensitiveObject(params.args) as Record<string, unknown>) ?? {},
        success: false,
        durationMs: Date.now() - started,
        error: redactSecretsInString(error),
        errorCategory,
        verified: false,
      };
      this.pushHistory(record);
      this.auditLog.append({
        event: 'tool_execution_failed',
        actor: 'mcp-host',
        severity: errorCategory === 'permission_denied' ? 'warning' : 'error',
        serverId: params.serverId,
        toolName: params.toolName,
        riskLevel,
        details: { error: record.error, errorCategory, taskId },
      });
      return {
        record,
        rawText: error,
        wrappedText: wrapUntrustedToolOutput(params.serverId, params.toolName, `ERROR [${errorCategory}]: ${error}`),
        isError: true,
        ...extra,
      };
    };

    if (params.signal?.aborted) {
      return fail('Execution cancelled.', 'cancelled');
    }

    if (!server) {
      return fail(`MCP server "${params.serverId}" is not registered.`, 'permanent');
    }

    const client = this.connections.getClient(params.serverId);
    if (!client) {
      return fail(`MCP server "${server.name}" is not currently connected.`, 'transient');
    }

    const tool = this.connections.findTool(params.serverId, params.toolName);
    if (!tool) {
      return fail(`Tool "${params.toolName}" was not discovered on server "${server.name}".`, 'validation_error');
    }

    if (!tool.schemaValid) {
      return fail(`Tool "${tool.name}" has an invalid schema and is blocked.`, 'validation_error', tool.riskLevel);
    }

    // Validate tool arguments against JSON schema
    const validation = validateToolArguments(tool.inputSchema, params.args);
    if (!validation.valid) {
      return fail(
        `Invalid arguments for ${server.id}.${tool.name}: ${validation.errors.join('; ')}`,
        'validation_error',
        tool.riskLevel
      );
    }

    // Dynamic risk classification considering exact runtime arguments (e.g. SQL DROP or PowerShell cmd)
    const runtimeRisk = this.permissionManager.classifyRisk(
      tool.name,
      tool.description,
      { readOnlyHint: tool.readOnlyHint, destructiveHint: tool.destructiveHint },
      params.args
    );

    const decision = this.permissionManager.evaluateExecution(server, tool.name, runtimeRisk);
    if (!decision.allowed) {
      return fail(decision.reason, 'permission_denied', runtimeRisk, { denied: true });
    }

    let approvalId: string | null = null;
    if (decision.requiresApproval && !params.skipApprovalForTest) {
      const approval = await this.permissionManager.requestApproval({
        taskId,
        serverId: server.id,
        serverName: server.name,
        toolName: tool.name,
        qualifiedName: tool.qualifiedName,
        riskLevel: runtimeRisk,
        reason: decision.reason,
        args: params.args,
      });
      approvalId = approval.request.id;
      if (!approval.approved) {
        return fail(
          `Action "${server.id}.${tool.name}" was ${approval.request.status} by user/policy.`,
          'permission_denied',
          runtimeRisk,
          { denied: true, approvalRequired: true, approvalId }
        );
      }
    }

    if (params.signal?.aborted || this.permissionManager.isEmergencyStopActive()) {
      return fail('Execution halted before dispatch.', 'cancelled', runtimeRisk);
    }

    try {
      const timeoutMs = this.config.mcp.toolCallTimeoutMs;
      const response = await new Promise<Awaited<ReturnType<typeof client.callTool>>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Tool call timed out after ${timeoutMs}ms`)), timeoutMs);
        const onAbort = () => {
          clearTimeout(timer);
          reject(new Error('Execution aborted by caller.'));
        };
        if (params.signal) {
          params.signal.addEventListener('abort', onAbort, { once: true });
        }
        client.callTool({ name: tool.name, arguments: params.args ?? {} }).then(
          (res) => {
            clearTimeout(timer);
            params.signal?.removeEventListener('abort', onAbort);
            resolve(res);
          },
          (err) => {
            clearTimeout(timer);
            params.signal?.removeEventListener('abort', onAbort);
            reject(err);
          }
        );
      });

      const contentArray = Array.isArray(response.content) ? response.content : [];
      const textParts = contentArray
        .map((part) => {
          if (part && typeof part === 'object' && 'text' in part && typeof part.text === 'string') {
            return part.text;
          }
          return JSON.stringify(part);
        })
        .join('\n');
      const rawText = redactSecretsInString(textParts || JSON.stringify(response.structuredContent ?? {}));
      const isError = Boolean(response.isError);

      const record: ToolExecutionRecord = {
        id: recordId,
        timestamp: new Date().toISOString(),
        taskId,
        serverId: server.id,
        serverName: server.name,
        toolName: tool.name,
        qualifiedName: tool.qualifiedName,
        riskLevel: runtimeRisk,
        argsPreview: (redactSensitiveObject(params.args) as Record<string, unknown>) ?? {},
        success: !isError,
        durationMs: Date.now() - started,
        approvalId,
        outputPreview: rawText.slice(0, 400),
        verified: !isError,
        ...(isError ? { error: rawText.slice(0, 300), errorCategory: 'transient' as ErrorCategory } : {}),
      };
      this.pushHistory(record);
      this.auditLog.append({
        event: isError ? 'tool_execution_error' : 'tool_execution_ok',
        actor: 'mcp-host',
        severity: isError ? 'warning' : 'info',
        serverId: server.id,
        toolName: tool.name,
        riskLevel: runtimeRisk,
        details: {
          durationMs: record.durationMs,
          approvalId,
          taskId,
          ...(isError && record.error ? { error: record.error } : {}),
        },
      });

      return {
        record,
        rawText,
        wrappedText: wrapUntrustedToolOutput(server.id, tool.name, rawText),
        isError,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const cat: ErrorCategory = msg.includes('abort')
        ? 'cancelled'
        : msg.includes('timed out')
          ? 'timeout'
          : 'transient';
      return fail(msg, cat, runtimeRisk);
    }
  }
}
