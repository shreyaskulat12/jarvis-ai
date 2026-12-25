import crypto from 'node:crypto';
import type { McpServerConfig, McpToolDescriptor } from '../shared/types.js';
import {
  safeQualifiedToolName,
  sanitizeUntrustedText,
  validateJsonSchemaDefinition,
} from '../shared/validation.js';
import type { PermissionManager } from '../security/permission-manager.js';

export interface RawMcpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

export interface ToolDiff {
  added: string[];
  removed: string[];
  changed: string[];
  timestamp: string;
}

function hashToolDefinition(tool: McpToolDescriptor): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ desc: tool.description, schema: tool.inputSchema, risk: tool.riskLevel }))
    .digest('hex');
}

export function validateAndNormalizeTools(
  server: McpServerConfig,
  rawTools: RawMcpTool[],
  permissionManager: PermissionManager,
  treatDescriptionsAsUntrusted = true
): McpToolDescriptor[] {
  const descriptors: McpToolDescriptor[] = [];

  for (const raw of rawTools) {
    if (!raw || typeof raw.name !== 'string' || !raw.name.trim()) {
      continue;
    }

    const inputSchema =
      raw.inputSchema && typeof raw.inputSchema === 'object'
        ? (raw.inputSchema as Record<string, unknown>)
        : { type: 'object', properties: {} };

    const schemaCheck = validateJsonSchemaDefinition(inputSchema);
    const description = raw.description ?? '';
    const sanitization = sanitizeUntrustedText(description, 1500);
    const riskLevel = permissionManager.classifyRisk(raw.name, description, raw.annotations);
    const permitted =
      schemaCheck.valid && permissionManager.isToolAllowedByPolicy(server, raw.name, riskLevel);

    descriptors.push({
      serverId: server.id,
      serverName: server.name,
      name: raw.name,
      qualifiedName: safeQualifiedToolName(server.id, raw.name),
      description,
      sanitizedDescription: treatDescriptionsAsUntrusted ? sanitization.sanitized : description,
      inputSchema,
      riskLevel,
      permitted,
      schemaValid: schemaCheck.valid,
      schemaErrors: schemaCheck.errors,
      injectionFlags: sanitization.flags,
      readOnlyHint: raw.annotations?.readOnlyHint,
      destructiveHint: raw.annotations?.destructiveHint,
    });
  }

  return descriptors;
}

export function computeToolDiff(
  previous: McpToolDescriptor[],
  next: McpToolDescriptor[]
): ToolDiff | null {
  if (previous.length === 0 && next.length === 0) return null;
  const prevMap = new Map(previous.map((t) => [t.name, hashToolDefinition(t)]));
  const nextMap = new Map(next.map((t) => [t.name, hashToolDefinition(t)]));

  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];

  for (const [name, hash] of nextMap.entries()) {
    if (!prevMap.has(name)) {
      added.push(name);
    } else if (prevMap.get(name) !== hash) {
      changed.push(name);
    }
  }

  for (const name of prevMap.keys()) {
    if (!nextMap.has(name)) {
      removed.push(name);
    }
  }

  if (added.length === 0 && removed.length === 0 && changed.length === 0) {
    return null;
  }

  return {
    added,
    removed,
    changed,
    timestamp: new Date().toISOString(),
  };
}
