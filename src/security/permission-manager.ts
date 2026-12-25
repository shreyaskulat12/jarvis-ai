import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { ApprovalRequest, JarvisConfig, McpServerConfig, RiskLevel } from '../shared/types.js';
import { redactSensitiveObject } from '../shared/validation.js';
import type { AuditLog } from './audit-log.js';

const RISK_ORDER: Record<RiskLevel, number> = {
  low: 1,
  moderate: 2,
  high: 3,
};

const PERMISSION_MAX_RISK: Record<McpServerConfig['permissionLevel'], RiskLevel> = {
  read_only: 'low',
  restricted: 'moderate',
  standard: 'high',
  elevated: 'high',
};

const HIGH_RISK_KEYWORDS = [
  'delete',
  'remove',
  'destroy',
  'wipe',
  'format',
  'drop_table',
  'send_email',
  'publish',
  'purchase',
  'payment',
  'transfer',
  'execute_command',
  'run_command',
  'shell',
  'close_app',
  'kill_process',
  'set_power_action',
  'clear_clipboard',
  'cancel_process',
  'set_system',
  'shutdown',
  'restart',
  'git_push',
  'git_commit',
];

const MODERATE_RISK_KEYWORDS = [
  'create',
  'write',
  'update',
  'modify',
  'rename',
  'move',
  'copy',
  'organize',
  'install',
  'download',
  'open_app',
  'open_windows_settings',
  'open_file_or_folder',
  'restart_app',
  'focus_window',
  'minimize_window',
  'maximize_window',
  'restore_window',
  'move_mouse',
  'mouse_click',
  'click_ui_element',
  'set_ui_text',
  'drag_and_drop',
  'scroll_mouse',
  'type_text',
  'press_hotkey',
  'copy_to_clipboard',
  'paste_clipboard',
  'set_volume',
  'set_brightness',
  'set_theme',
  'browser_open',
  'browser_navigate',
  'browser_search',
  'browser_resume_search',
  'browser_go_back',
  'browser_new_tab',
  'browser_close_tab',
  'browser_click',
  'browser_fill',
  'browser_scroll',
  'run_powershell',
  'run_cmd',
  'run_python',
  'run_node',
  'compile_cpp',
  'install_python_package',
  'install_npm_package',
  'save',
  'query_write',
  'execute_write',
  'scaffold',
  'branch',
];

export interface AuthorizationDecision {
  allowed: boolean;
  requiresApproval: boolean;
  riskLevel: RiskLevel;
  reason: string;
}

export class PermissionManager extends EventEmitter {
  private readonly auditLog: AuditLog;
  private config: JarvisConfig;
  private emergencyStopActive = false;
  private readonly pendingApprovals = new Map<
    string,
    {
      request: ApprovalRequest;
      resolve: (approved: boolean) => void;
      timer: NodeJS.Timeout;
    }
  >();

  constructor(config: JarvisConfig, auditLog: AuditLog) {
    super();
    this.config = config;
    this.auditLog = auditLog;
  }

  updateConfig(config: JarvisConfig): void {
    this.config = config;
  }

  isEmergencyStopActive(): boolean {
    return this.emergencyStopActive;
  }

  triggerEmergencyStop(reason = 'User triggered emergency stop'): void {
    this.emergencyStopActive = true;
    for (const [id, entry] of this.pendingApprovals.entries()) {
      clearTimeout(entry.timer);
      entry.request.status = 'cancelled';
      entry.request.resolvedAt = new Date().toISOString();
      entry.request.resolvedBy = 'emergency_stop';
      entry.resolve(false);
      this.pendingApprovals.delete(id);
      this.emit('approval_updated', entry.request);
    }
    this.auditLog.append({
      event: 'emergency_stop_triggered',
      actor: 'security',
      severity: 'critical',
      details: { reason },
    });
    this.emit('emergency_stop', { active: true, reason, timestamp: new Date().toISOString() });
  }

  resetEmergencyStop(): void {
    this.emergencyStopActive = false;
    this.auditLog.append({
      event: 'emergency_stop_reset',
      actor: 'user',
      severity: 'warning',
      details: {},
    });
    this.emit('emergency_stop', { active: false, timestamp: new Date().toISOString() });
  }

  classifyRisk(
    toolName: string,
    description = '',
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean },
    args?: Record<string, unknown>
  ): RiskLevel {
    const lowerName = toolName.toLowerCase();
    const lowerDesc = description.toLowerCase();

    if (annotations?.destructiveHint === true) {
      return 'high';
    }

    // Check explicit SQL / command args for destructive statements
    if (args) {
      const sql = typeof args.sql === 'string' ? args.sql : typeof args.query === 'string' ? args.query : '';
      if (sql && /\b(DROP|TRUNCATE|DELETE|ALTER|ATTACH|DETACH|VACUUM|PRAGMA\s+writable_schema)\b/i.test(sql)) {
        return 'high';
      }
      if (sql && /\b(INSERT|UPDATE|CREATE|REPLACE)\b/i.test(sql)) {
        return 'moderate';
      }
      const cmd = typeof args.command === 'string' ? args.command.trim() : '';
      if (cmd) {
        const allowlisted = this.config.security.allowedCommandPrefixes.some((prefix) =>
          cmd.toLowerCase().startsWith(prefix.toLowerCase())
        );
        const hasDangerousMetachars = /[;&|`$<>]|rm\s+-rf|Remove-Item|Stop-Process|Set-ExecutionPolicy|Invoke-WebRequest|curl\s+|iex\b/i.test(cmd);
        if (hasDangerousMetachars || !allowlisted) {
          return 'high';
        }
        return 'low';
      }
    }

    // Memory deletions are moderate (user-approved) rather than catastrophic, unless specified
    if (lowerName.includes('delete_memory') || lowerName.includes('remove_memory')) {
      return 'moderate';
    }

    // Special safe read tools
    if (
      lowerName.startsWith('get_') ||
      lowerName.startsWith('list_') ||
      lowerName.startsWith('read_') ||
      lowerName.startsWith('search_') ||
      lowerName.startsWith('find_') ||
      lowerName.startsWith('check_') ||
      lowerName.startsWith('capture_screenshot') ||
      lowerName.startsWith('analyze_screen') ||
      lowerName.startsWith('browser_list_tabs') ||
      lowerName.startsWith('browser_read_page') ||
      lowerName.startsWith('browser_inspect_page') ||
      lowerName.startsWith('browser_screenshot') ||
      lowerName.startsWith('inspect_') ||
      lowerName.startsWith('analyze_') ||
      lowerName.startsWith('summarize_') ||
      lowerName.startsWith('fetch_') ||
      lowerName === 'git_status' ||
      lowerName === 'git_diff' ||
      lowerName === 'git_log' ||
      lowerName === 'git_branch'
    ) {
      return 'low';
    }

    if (annotations?.readOnlyHint === true) {
      return 'low';
    }

    if (HIGH_RISK_KEYWORDS.some((kw) => lowerName.includes(kw))) {
      return 'high';
    }

    if (MODERATE_RISK_KEYWORDS.some((kw) => lowerName.includes(kw))) {
      return 'moderate';
    }

    if (/\b(delete|remove permanently|destructive|send email|purchase)\b/.test(lowerDesc)) {
      return 'high';
    }

    return 'moderate';
  }

  isToolAllowedByPolicy(server: McpServerConfig, toolName: string, riskLevel: RiskLevel): boolean {
    if (server.deniedTools.includes('*') || server.deniedTools.includes(toolName)) {
      return false;
    }
    const allowListMatch =
      server.allowedTools.includes('*') || server.allowedTools.includes(toolName);
    if (!allowListMatch) {
      return false;
    }
    const maxFromLevel = PERMISSION_MAX_RISK[server.permissionLevel];
    const effectiveMax = Math.min(RISK_ORDER[maxFromLevel], RISK_ORDER[server.maxAllowedRisk]);
    return RISK_ORDER[riskLevel] <= effectiveMax;
  }

  evaluateExecution(
    server: McpServerConfig,
    toolName: string,
    riskLevel: RiskLevel
  ): AuthorizationDecision {
    if (this.emergencyStopActive) {
      return {
        allowed: false,
        requiresApproval: false,
        riskLevel,
        reason: 'Emergency stop is active. All tool executions are halted.',
      };
    }

    if (!server.enabled) {
      return {
        allowed: false,
        requiresApproval: false,
        riskLevel,
        reason: `Server "${server.name}" is disabled.`,
      };
    }

    if (server.trustStatus !== 'trusted') {
      return {
        allowed: false,
        requiresApproval: false,
        riskLevel,
        reason: `Server "${server.name}" is not trusted (${server.trustStatus}).`,
      };
    }

    if (!this.isToolAllowedByPolicy(server, toolName, riskLevel)) {
      return {
        allowed: false,
        requiresApproval: false,
        riskLevel,
        reason: `Tool "${toolName}" exceeds permission scope "${server.permissionLevel}" (max risk: ${server.maxAllowedRisk}) or is denied by policy.`,
      };
    }

    if (riskLevel === 'high' && this.config.security.requireApprovalForHigh) {
      return {
        allowed: true,
        requiresApproval: true,
        riskLevel,
        reason: `High-risk action (${server.id}.${toolName}) requires explicit user confirmation.`,
      };
    }

    if (riskLevel === 'moderate' && this.config.security.requireApprovalForModerate) {
      return {
        allowed: true,
        requiresApproval: true,
        riskLevel,
        reason: `Moderate-risk action (${server.id}.${toolName}) requires user confirmation under current policy.`,
      };
    }

    return {
      allowed: true,
      requiresApproval: false,
      riskLevel,
      reason: 'Permitted under active least-privilege policy.',
    };
  }

  async requestApproval(params: {
    taskId: string | null;
    serverId: string;
    serverName: string;
    toolName: string;
    qualifiedName: string;
    riskLevel: RiskLevel;
    reason: string;
    args: Record<string, unknown>;
    timeoutMs?: number;
  }): Promise<{ approved: boolean; request: ApprovalRequest }> {
    const id = `apr_${crypto.randomBytes(6).toString('hex')}`;
    const request: ApprovalRequest = {
      id,
      createdAt: new Date().toISOString(),
      taskId: params.taskId,
      serverId: params.serverId,
      serverName: params.serverName,
      toolName: params.toolName,
      qualifiedName: params.qualifiedName,
      riskLevel: params.riskLevel,
      reason: params.reason,
      argsPreview: (redactSensitiveObject(params.args) as Record<string, unknown>) ?? {},
      status: 'pending',
    };

    this.auditLog.append({
      event: 'approval_requested',
      actor: 'security',
      severity: params.riskLevel === 'high' ? 'warning' : 'info',
      serverId: params.serverId,
      toolName: params.toolName,
      riskLevel: params.riskLevel,
      details: { approvalId: id, reason: params.reason, argsPreview: request.argsPreview },
    });

    const timeoutMs = params.timeoutMs ?? 120_000;
    const approved = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        const entry = this.pendingApprovals.get(id);
        if (!entry) return;
        entry.request.status = 'expired';
        entry.request.resolvedAt = new Date().toISOString();
        entry.request.resolvedBy = 'timeout';
        this.pendingApprovals.delete(id);
        this.emit('approval_updated', entry.request);
        this.auditLog.append({
          event: 'approval_expired',
          actor: 'security',
          severity: 'warning',
          serverId: params.serverId,
          toolName: params.toolName,
          riskLevel: params.riskLevel,
          details: { approvalId: id },
        });
        resolve(false);
      }, timeoutMs);

      this.pendingApprovals.set(id, { request, resolve, timer });
      this.emit('approval_requested', request);
    });

    return { approved, request };
  }

  resolveApproval(approvalId: string, approved: boolean, resolvedBy = 'user'): ApprovalRequest | null {
    const entry = this.pendingApprovals.get(approvalId);
    if (!entry) return null;
    clearTimeout(entry.timer);
    entry.request.status = approved ? 'approved' : 'denied';
    entry.request.resolvedAt = new Date().toISOString();
    entry.request.resolvedBy = resolvedBy;
    this.pendingApprovals.delete(approvalId);

    this.auditLog.append({
      event: approved ? 'approval_granted' : 'approval_denied',
      actor: resolvedBy,
      severity: approved ? 'info' : 'warning',
      serverId: entry.request.serverId,
      toolName: entry.request.toolName,
      riskLevel: entry.request.riskLevel,
      details: { approvalId },
    });

    this.emit('approval_updated', entry.request);
    entry.resolve(approved);
    return entry.request;
  }

  getPendingApprovals(): ApprovalRequest[] {
    return Array.from(this.pendingApprovals.values()).map((e) => ({ ...e.request }));
  }
}
