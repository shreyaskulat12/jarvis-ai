export type RiskLevel = 'low' | 'moderate' | 'high';

export type TransportType = 'stdio' | 'streamable_http';

export type TrustStatus = 'trusted' | 'pending_review' | 'untrusted' | 'blocked';

export type PermissionLevel = 'read_only' | 'restricted' | 'standard' | 'elevated';

export type ServerConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'auth_required'
  | 'trust_blocked'
  | 'error'
  | 'disabled';

export type ServerCategory =
  | 'windows'
  | 'files'
  | 'browser'
  | 'developer'
  | 'terminal'
  | 'screen'
  | 'email'
  | 'calendar'
  | 'database'
  | 'memory'
  | 'custom';

export interface McpAuthConfig {
  type: 'none' | 'bearer_secret' | 'api_key_header' | 'oauth_token_secret';
  secretName?: string;
  headerName?: string;
  required: boolean;
}

export interface McpServerConfig {
  id: string;
  name: string;
  description: string;
  category: ServerCategory;
  transport: TransportType;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  url?: string;
  builtIn?: boolean;
  enabled: boolean;
  trustStatus: TrustStatus;
  permissionLevel: PermissionLevel;
  maxAllowedRisk: RiskLevel;
  auth: McpAuthConfig;
  allowedTools: string[];
  deniedTools: string[];
  healthCheckIntervalMs?: number;
  autoReconnect: boolean;
  lastConnectedAt: string | null;
  trustedAt: string | null;
  trustedBy: string | null;
  expectedSha256?: string | null;
}

export interface McpToolDescriptor {
  serverId: string;
  serverName: string;
  name: string;
  qualifiedName: string;
  description: string;
  sanitizedDescription: string;
  inputSchema: Record<string, unknown>;
  riskLevel: RiskLevel;
  permitted: boolean;
  schemaValid: boolean;
  schemaErrors: string[];
  injectionFlags: string[];
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
}

export interface McpResourceDescriptor {
  serverId: string;
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface McpPromptDescriptor {
  serverId: string;
  name: string;
  description?: string;
  arguments?: Array<{ name: string; description?: string; required?: boolean }>;
}

export interface McpServerStatus {
  id: string;
  name: string;
  description: string;
  category: ServerCategory;
  transport: TransportType;
  endpointLabel: string;
  builtIn: boolean;
  enabled: boolean;
  trustStatus: TrustStatus;
  permissionLevel: PermissionLevel;
  maxAllowedRisk: RiskLevel;
  state: ServerConnectionState;
  authStatus: 'not_required' | 'configured' | 'missing' | 'unconfigured' | 'rejected';
  authConfig: McpAuthConfig;
  lastConnectedAt: string | null;
  lastHealthCheckAt: string | null;
  lastError: string | null;
  lastErrorCategory: ErrorCategory | null;
  reconnectAttempts: number;
  maxReconnectAttempts: number;
  nextReconnectAt: string | null;
  autoReconnect: boolean;
  toolCount: number;
  permittedToolCount: number;
  resourceCount: number;
  promptCount: number;
  latencyMs: number | null;
  tools: McpToolDescriptor[];
  resources: McpResourceDescriptor[];
  prompts: McpPromptDescriptor[];
  recentToolDiff: {
    added: string[];
    removed: string[];
    changed: string[];
    timestamp: string;
  } | null;
}

export type ErrorCategory =
  | 'auth_required'
  | 'transient'
  | 'permanent'
  | 'trust_blocked'
  | 'permission_denied'
  | 'validation_error'
  | 'timeout'
  | 'cancelled'
  | 'disabled'
  | 'manual_disconnect';

export interface TrustCheckResult {
  passed: boolean;
  score: number;
  checks: Array<{
    name: string;
    passed: boolean;
    severity: 'info' | 'warning' | 'error';
    detail: string;
  }>;
  summary: string;
}

export interface ApprovalRequest {
  id: string;
  createdAt: string;
  taskId: string | null;
  serverId: string;
  serverName: string;
  toolName: string;
  qualifiedName: string;
  riskLevel: RiskLevel;
  reason: string;
  argsPreview: Record<string, unknown>;
  status: 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled';
  resolvedAt?: string;
  resolvedBy?: string;
}

export interface ToolExecutionRecord {
  id: string;
  timestamp: string;
  taskId: string | null;
  serverId: string;
  serverName: string;
  toolName: string;
  qualifiedName: string;
  riskLevel: RiskLevel;
  argsPreview: Record<string, unknown>;
  success: boolean;
  durationMs: number;
  error?: string;
  errorCategory?: ErrorCategory;
  approvalId?: string | null;
  outputPreview?: string;
  verified?: boolean;
}

export interface AuditLogEntry {
  seq: number;
  timestamp: string;
  event: string;
  actor: string;
  severity: 'info' | 'warning' | 'error' | 'critical';
  serverId?: string;
  toolName?: string;
  riskLevel?: RiskLevel;
  details: Record<string, unknown>;
  prevHash: string;
  hash: string;
}

export interface ExperienceRecord {
  id: string;
  timestamp: string;
  taskType: string;
  userPromptSummary: string;
  toolsUsed: string[];
  serversUsed: string[];
  success: boolean;
  errorCategory?: ErrorCategory | null;
  recoveryMethod?: string | null;
  userFeedback?: {
    rating: 'positive' | 'negative' | 'correction';
    comment: string;
    issueType?: 'preference' | 'knowledge' | 'tool';
    appliedAction?: string;
    timestamp: string;
  } | null;
  durationMs: number;
  stepsCount: number;
}

export interface ImprovementRecommendation {
  id: string;
  createdAt: string;
  category: 'reliability' | 'performance' | 'workflow' | 'security' | 'prompt' | 'integration';
  priority: 'low' | 'medium' | 'high';
  title: string;
  rationale: string;
  suggestedAction: string;
  metric?: string;
}

export interface ImprovementProposal {
  id: string;
  createdAt: string;
  updatedAt: string;
  type: 'prompt_update' | 'config_update' | 'workflow_update' | 'custom_mcp_server' | 'code_patch';
  title: string;
  description: string;
  targetPath: string;
  status: 'draft' | 'sandbox_tested' | 'approved' | 'rejected' | 'rolled_back';
  diffPreview: string;
  proposedContent?: string;
  sandboxTestResult?: {
    passed: boolean;
    output: string;
    ranAt: string;
  } | null;
}

export interface PromptVersionMeta {
  version: string;
  file: string;
  createdAt: string;
  author: string;
  note: string;
  sha256: string;
}

export interface OrchestrationStep {
  id: string;
  index: number;
  label: string;
  serverId?: string;
  toolName?: string;
  status: 'pending' | 'running' | 'awaiting_approval' | 'completed' | 'failed' | 'cancelled' | 'skipped';
  parallelGroup?: string;
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
  summary?: string;
  error?: string;
}

export interface TaskPlan {
  complexity: 'simple' | 'moderate' | 'complex';
  objective: string;
  plannedSteps: string[];
}

export interface ActiveTask {
  id: string;
  userMessage: string;
  interpretation?: string;
  activeApp?: string | null;
  plan?: TaskPlan;
  verificationSummary?: string;
  paused?: boolean;
  mode: 'openai-responses' | 'gemini' | 'local-offline';
  status: 'understanding' | 'planning' | 'running' | 'paused' | 'verifying' | 'awaiting_approval' | 'completed' | 'failed' | 'cancelled';
  startedAt: string;
  completedAt?: string;
  steps: OrchestrationStep[];
  serversUsed: string[];
  toolsUsed: string[];
  finalResponse?: string;
  error?: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  timestamp: string;
  mode?: 'openai-responses' | 'gemini' | 'local-offline';
  serversUsed?: string[];
  toolsUsed?: string[];
  taskId?: string;
}

export interface SystemTelemetry {
  timestamp: string;
  cpuLoadPercent: number;
  cpuCores: number;
  cpuModel: string;
  memUsedGb: number;
  memTotalGb: number;
  memUsedPercent: number;
  batteryPercent: number | null;
  batteryCharging: boolean | null;
  hasBattery: boolean;
  uptimeHours: number;
  hostname: string;
  osPlatform: string;
  osRelease: string;
  networkOnline: boolean;
}

export interface JarvisConfig {
  version: string;
  assistantName: string;
  userSalutation: string;
  ai: {
    provider: 'auto' | 'openai-responses' | 'gemini';
    model: string;
    availableModels: string[];
    apiKeySecretName: string;
    geminiModel?: string;
    geminiAvailableModels?: string[];
    geminiApiKeySecretName?: string;
    temperature: number;
    maxToolIterations: number;
    requestTimeoutMs: number;
    enableResponsesRemoteMcpPassThrough: boolean;
  };
  mcp: {
    autoConnectOnStartup: boolean;
    connectTimeoutMs: number;
    toolCallTimeoutMs: number;
    healthCheckIntervalMs: number;
    networkCheckIntervalMs: number;
    reconnect: {
      enabled: boolean;
      initialDelayMs: number;
      maxDelayMs: number;
      backoffMultiplier: number;
      jitterRatio: number;
      maxRetries: number;
    };
    maxConcurrentToolCalls: number;
  };
  security: {
    requireApprovalForModerate: boolean;
    requireApprovalForHigh: boolean;
    treatToolDescriptionsAsUntrusted: boolean;
    allowUnregisteredServers: boolean;
    approvedFileRoots: string[];
    approvedDevRoots: string[];
    allowlistedApps: string[];
    allowedCommandPrefixes: string[];
  };
  voice: {
    wakeWord: string;
    wakeWords?: string[];
    autoStartWakeWord?: boolean;
    micSensitivity?: 'low' | 'normal' | 'high';
    language?: 'auto' | 'en-IN' | 'en-US' | 'hi-IN' | 'mr-IN';
    replyLanguage?: 'auto' | 'en' | 'hi' | 'mr' | 'hinglish';
    transcriptionModel?: 'gpt-4o-mini-transcribe' | 'whisper-1';
    ttsVoice?: string;
    ttsEnabled: boolean;
    ttsRate: number;
    ttsPitch: number;
    continuousConversation: boolean;
  };
  learning: {
    trackExperiences: boolean;
    autoGenerateRecommendations: boolean;
    maxExperienceRecords: number;
  };
  updates?: {
    enabled: boolean;
    githubRepo: string;
    checkOnStartup: boolean;
  };
}

export interface SecretStatus {
  name: string;
  configured: boolean;
  source: 'windows_credential_manager' | 'env' | 'memory' | 'none';
  updatedAt?: string;
}

export interface ConnectionLogEvent {
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  scope: string;
  message: string;
  serverId?: string;
}

export interface PendingCaptchaState {
  taskId: string;
  query: string;
  maxResults: number;
  pageUrl: string;
  reason: string;
  originalCommand: string;
  detectedAt: string;
}

export interface JarvisSnapshot {
  version: string;
  mode: 'openai-responses' | 'gemini' | 'local-offline';
  aiModel: string;
  openaiConfigured: boolean;
  geminiConfigured: boolean;
  voiceTranscriptionReady: boolean;
  emergencyStopActive: boolean;
  autoStartEnabled?: boolean;
  coreState: 'idle' | 'listening' | 'understanding' | 'planning' | 'thinking' | 'executing' | 'verifying' | 'awaiting_approval' | 'error' | 'stopped';
  networkOnline: boolean;
  config: JarvisConfig;
  servers: McpServerStatus[];
  activeTask: ActiveTask | null;
  recentTasks: ActiveTask[];
  toolHistory: ToolExecutionRecord[];
  pendingApprovals: ApprovalRequest[];
  pendingCaptcha?: PendingCaptchaState | null;
  recommendations: ImprovementRecommendation[];
  proposals: ImprovementProposal[];
  experiences: ExperienceRecord[];
  promptVersions: { activeVersion: string; versions: PromptVersionMeta[] };
  secrets: SecretStatus[];
  connectionLogs: ConnectionLogEvent[];
  telemetry: SystemTelemetry | null;
  auditIntegrity: { valid: boolean; totalEntries: number; checkedAt: string };
}

export interface AgentResponseResult {
  taskId: string;
  mode: 'openai-responses' | 'gemini' | 'local-offline';
  reply: string;
  serversUsed: string[];
  toolsUsed: string[];
  status: ActiveTask['status'];
  pendingApproval?: ApprovalRequest | null;
  error?: string;
}
