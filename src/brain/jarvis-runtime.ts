import os from 'node:os';
import { EventEmitter } from 'node:events';
import si from 'systeminformation';
import type {
  JarvisConfig,
  JarvisSnapshot,
  SystemTelemetry,
} from '../shared/types.js';
import { atomicWriteJson, ensureDir, getJarvisPaths, readJsonFile, type JarvisPaths } from '../shared/paths.js';
import { redactSecretsInString } from '../shared/validation.js';
import { JarvisLogger } from '../shared/logger.js';
import { AuditLog } from '../security/audit-log.js';
import { SecretStore } from '../security/secret-store.js';
import { PermissionManager } from '../security/permission-manager.js';
import { McpHost } from '../mcp/host.js';
import { PromptManager } from './prompt-manager.js';
import { ExperienceLearningEngine } from '../learning/experience-engine.js';
import { SelfImprovementEngine } from '../learning/self-improvement.js';
import { TaskOrchestrator } from './orchestrator.js';
import type { AddServerInput } from '../mcp/registry.js';

export class JarvisRuntime extends EventEmitter {
  readonly paths: JarvisPaths;
  readonly logger: JarvisLogger;
  readonly auditLog: AuditLog;
  readonly secretStore: SecretStore;
  readonly permissionManager: PermissionManager;
  readonly host: McpHost;
  readonly promptManager: PromptManager;
  readonly experienceEngine: ExperienceLearningEngine;
  readonly selfImprovement: SelfImprovementEngine;
  readonly orchestrator: TaskOrchestrator;
  private config: JarvisConfig;
  private lastTelemetry: SystemTelemetry | null = null;
  private telemetryTimer: NodeJS.Timeout | null = null;
  private coreState: JarvisSnapshot['coreState'] = 'idle';

  constructor(options: { projectRoot?: string; dataRoot?: string; useOsVault?: boolean } = {}) {
    super();
    this.paths = getJarvisPaths(options.projectRoot, options.dataRoot);
    ensureDir(this.paths.dataDir);
    ensureDir(this.paths.sandboxDir);

    this.config = readJsonFile<JarvisConfig>(this.paths.configFile, {
      version: '3.0.0',
      assistantName: 'JARVIS',
      userSalutation: 'Sir',
      ai: {
        provider: 'openai-responses',
        model: 'gpt-4.1',
        availableModels: ['gpt-4.1', 'gpt-4.1-mini', 'gpt-4.1-nano', 'o4-mini'],
        apiKeySecretName: 'OPENAI_API_KEY',
        temperature: 0.2,
        maxToolIterations: 10,
        requestTimeoutMs: 60000,
        enableResponsesRemoteMcpPassThrough: false,
      },
      mcp: {
        autoConnectOnStartup: true,
        connectTimeoutMs: 15000,
        toolCallTimeoutMs: 30000,
        healthCheckIntervalMs: 30000,
        networkCheckIntervalMs: 20000,
        reconnect: {
          enabled: true,
          initialDelayMs: 2000,
          maxDelayMs: 60000,
          backoffMultiplier: 2,
          jitterRatio: 0.2,
          maxRetries: 5,
        },
        maxConcurrentToolCalls: 4,
      },
      security: {
        requireApprovalForModerate: false,
        requireApprovalForHigh: true,
        treatToolDescriptionsAsUntrusted: true,
        allowUnregisteredServers: false,
        approvedFileRoots: ['./sandbox'],
        approvedDevRoots: ['./sandbox'],
        allowlistedApps: ['notepad', 'calc', 'explorer', 'code', 'wt', 'chrome', 'msedge'],
        allowedCommandPrefixes: ['Get-Date', 'Get-Process', 'whoami', 'hostname', 'node --version'],
      },
      voice: {
        wakeWord: 'jarvis',
        ttsEnabled: true,
        ttsRate: 1.0,
        ttsPitch: 0.95,
        continuousConversation: false,
      },
      learning: {
        trackExperiences: true,
        autoGenerateRecommendations: true,
        maxExperienceRecords: 500,
      },
    });

    this.logger = new JarvisLogger(300);
    this.auditLog = new AuditLog(this.paths.auditLogFile);
    this.secretStore = new SecretStore({ useOsVault: options.useOsVault });
    this.permissionManager = new PermissionManager(this.config, this.auditLog);
    this.host = new McpHost({
      projectRoot: this.paths.root,
      dataRoot: this.paths.dataRoot,
      registryFile: this.paths.registryFile,
      stateFile: this.paths.mcpStateFile,
      config: this.config,
      secretStore: this.secretStore,
      permissionManager: this.permissionManager,
      auditLog: this.auditLog,
      logger: this.logger,
    });
    this.promptManager = new PromptManager(this.paths.promptsDir, this.paths.promptVersionsFile);
    this.experienceEngine = new ExperienceLearningEngine(
      this.paths.experienceFile,
      this.config.learning.maxExperienceRecords
    );
    this.selfImprovement = new SelfImprovementEngine({
      projectRoot: this.paths.root,
      proposalsFile: this.paths.proposalsFile,
      generatedDir: this.paths.generatedServersDir,
      promptManager: this.promptManager,
      auditLog: this.auditLog,
    });
    this.orchestrator = new TaskOrchestrator({
      host: this.host,
      promptManager: this.promptManager,
      secretStore: this.secretStore,
      experienceEngine: this.experienceEngine,
      config: this.config,
    });

    this.wireEvents();
  }

  private wireEvents(): void {
    this.host.on('server_status', () => this.emit('state_changed'));
    this.host.on('tools_updated', () => this.emit('state_changed'));
    this.host.on('tool_executed', () => this.emit('state_changed'));
    this.host.on('auth_required', (evt) => this.emit('auth_required', evt));
    this.logger.on('log', (entry) => this.emit('log', entry));

    this.permissionManager.on('approval_requested', (req) => {
      this.coreState = 'awaiting_approval';
      this.emit('approval_requested', req);
      this.emit('state_changed');
    });
    this.permissionManager.on('approval_updated', () => {
      if (this.permissionManager.getPendingApprovals().length === 0 && !this.permissionManager.isEmergencyStopActive()) {
        this.coreState = this.orchestrator.getActiveTask() ? 'executing' : 'idle';
      }
      this.emit('state_changed');
    });
    this.permissionManager.on('emergency_stop', (evt: { active: boolean }) => {
      if (evt.active) {
        this.orchestrator.cancelActiveTask('Emergency stop activated');
        this.coreState = 'stopped';
      } else {
        this.coreState = 'idle';
      }
      this.emit('state_changed');
    });

    this.orchestrator.on('captcha_updated', () => this.emit('state_changed'));
    this.orchestrator.on('task_updated', (task) => {
      if (this.permissionManager.isEmergencyStopActive()) {
        this.coreState = 'stopped';
      } else if (this.permissionManager.getPendingApprovals().length > 0) {
        this.coreState = 'awaiting_approval';
      } else if (task) {
        if (task.status === 'understanding') this.coreState = 'understanding';
        else if (task.status === 'planning') this.coreState = 'planning';
        else if (task.status === 'verifying') this.coreState = 'verifying';
        else this.coreState = task.steps.some((s: { status: string }) => s.status === 'running') ? 'executing' : 'thinking';
      } else {
        this.coreState = 'idle';
      }
      this.emit('state_changed');
    });
  }

  async start(opts: { enableTelemetryLoop?: boolean } = {}): Promise<void> {
    this.auditLog.append({
      event: 'jarvis_startup',
      actor: 'system',
      severity: 'info',
      details: { version: this.config.version },
    });
    await this.host.initialize();
    this.experienceEngine.analyzeAndGenerateRecommendations(this.host.getStatuses());
    await this.sampleTelemetry();
    if (opts.enableTelemetryLoop !== false) {
      this.telemetryTimer = setInterval(() => {
        void this.sampleTelemetry().then(() => this.emit('telemetry', this.lastTelemetry));
      }, 4000);
      this.telemetryTimer.unref?.();
    }
    this.emit('state_changed');
  }

  async shutdown(): Promise<void> {
    if (this.telemetryTimer) {
      clearInterval(this.telemetryTimer);
      this.telemetryTimer = null;
    }
    this.orchestrator.cancelActiveTask('JARVIS shutting down');
    await this.host.shutdown();
    this.auditLog.append({
      event: 'jarvis_shutdown',
      actor: 'system',
      severity: 'info',
      details: {},
    });
  }

  getConfig(): JarvisConfig {
    return JSON.parse(JSON.stringify(this.config)) as JarvisConfig;
  }

  updateConfig(patch: Partial<JarvisConfig>): JarvisConfig {
    this.config = {
      ...this.config,
      ...patch,
      ai: { ...this.config.ai, ...(patch.ai ?? {}) },
      mcp: {
        ...this.config.mcp,
        ...(patch.mcp ?? {}),
        reconnect: { ...this.config.mcp.reconnect, ...(patch.mcp?.reconnect ?? {}) },
      },
      security: { ...this.config.security, ...(patch.security ?? {}) },
      voice: { ...this.config.voice, ...(patch.voice ?? {}) },
      learning: { ...this.config.learning, ...(patch.learning ?? {}) },
      updates: {
        enabled: this.config.updates?.enabled ?? true,
        githubRepo: this.config.updates?.githubRepo ?? '',
        checkOnStartup: this.config.updates?.checkOnStartup ?? false,
        ...(patch.updates ?? {}),
      },
    };
    atomicWriteJson(this.paths.configFile, this.config);
    this.host.updateConfig(this.config);
    this.orchestrator.updateConfig(this.config);
    this.auditLog.append({
      event: 'config_updated',
      actor: 'user',
      severity: 'info',
      details: { aiModel: this.config.ai.model },
    });
    this.emit('state_changed');
    return this.getConfig();
  }

  async sampleTelemetry(): Promise<SystemTelemetry> {
    try {
      const [load, mem, batteryRaw, cpu] = await Promise.all([
        si.currentLoad().catch(() => ({ currentLoad: 0 })),
        si.mem().catch(() => ({ total: os.totalmem(), active: os.totalmem() - os.freemem(), used: os.totalmem() - os.freemem() })),
        si.battery().catch(() => []),
        si.cpu().catch(() => ({ brand: os.cpus()[0]?.model ?? 'CPU', cores: os.cpus().length })),
      ]);
      const battery = Array.isArray(batteryRaw) ? batteryRaw[0] : batteryRaw;
      const hasBattery = Boolean(battery && typeof battery.percent === 'number');
      this.lastTelemetry = {
        timestamp: new Date().toISOString(),
        cpuLoadPercent: Number((load.currentLoad ?? 0).toFixed(1)),
        cpuCores: cpu.cores ?? os.cpus().length,
        cpuModel: cpu.brand || os.cpus()[0]?.model || 'CPU',
        memUsedGb: Number((((mem.active ?? mem.used) || 0) / 1024 ** 3).toFixed(1)),
        memTotalGb: Number(((mem.total || os.totalmem()) / 1024 ** 3).toFixed(1)),
        memUsedPercent: Number((((mem.active ?? mem.used) || 0) / Math.max(1, mem.total || os.totalmem()) * 100).toFixed(1)),
        batteryPercent: hasBattery ? battery!.percent : null,
        batteryCharging: hasBattery ? Boolean(battery!.isCharging) : null,
        hasBattery,
        uptimeHours: Number((os.uptime() / 3600).toFixed(1)),
        hostname: os.hostname(),
        osPlatform: process.platform,
        osRelease: os.release(),
        networkOnline: this.host.connections.isNetworkOnline(),
      };
    } catch {
      this.lastTelemetry = null;
    }
    return this.lastTelemetry!;
  }

  async getSnapshot(): Promise<JarvisSnapshot> {
    const openaiKey = await this.secretStore.getSecret(this.config.ai.apiKeySecretName);
    const geminiKey = await this.secretStore.getSecret(this.config.ai.geminiApiKeySecretName || 'GEMINI_API_KEY');
    const serverSecretKeys = this.host.registry
      .list()
      .map((s) => s.auth.secretName)
      .filter((k): k is string => Boolean(k));
    const secrets = await this.secretStore.listStatuses([
      'GEMINI_API_KEY',
      'OPENAI_API_KEY',
      ...serverSecretKeys,
    ]);
    const integrity = this.auditLog.verifyIntegrity();

    const pref = this.config.ai.provider;
    const mode: JarvisSnapshot['mode'] =
      pref === 'gemini'
        ? geminiKey ? 'gemini' : 'local-offline'
        : pref === 'openai-responses'
          ? openaiKey ? 'openai-responses' : 'local-offline'
          : geminiKey
            ? 'gemini'
            : openaiKey
              ? 'openai-responses'
              : 'local-offline';
    const aiModel =
      mode === 'gemini'
        ? this.config.ai.geminiModel || 'gemini-3.5-flash-lite'
        : this.config.ai.model;

    return {
      version: this.config.version,
      mode,
      aiModel,
      openaiConfigured: Boolean(openaiKey),
      geminiConfigured: Boolean(geminiKey),
      voiceTranscriptionReady: Boolean(geminiKey || openaiKey),
      emergencyStopActive: this.permissionManager.isEmergencyStopActive(),
      coreState: this.coreState,
      networkOnline: this.host.connections.isNetworkOnline(),
      config: this.getConfig(),
      servers: this.host.getStatuses(),
      activeTask: this.orchestrator.getActiveTask(),
      recentTasks: this.orchestrator.getRecentTasks(15),
      toolHistory: this.host.getToolHistory(60),
      pendingApprovals: this.permissionManager.getPendingApprovals(),
      pendingCaptcha: this.orchestrator.getPendingCaptcha(),
      recommendations: this.experienceEngine.getRecommendations(),
      proposals: this.selfImprovement.listProposals(),
      experiences: this.experienceEngine.getExperiences(40),
      promptVersions: this.promptManager.getVersions(),
      secrets,
      connectionLogs: this.logger.getRecent(100),
      telemetry: this.lastTelemetry,
      auditIntegrity: {
        valid: integrity.valid,
        totalEntries: integrity.totalEntries,
        checkedAt: integrity.checkedAt,
      },
    };
  }

  getConversations(): Array<{
    role: 'user' | 'assistant' | 'system';
    content: string;
    timestamp: string;
    mode?: string;
    serversUsed?: string[];
    toolsUsed?: string[];
  }> {
    const raw = readJsonFile<unknown[]>(this.paths.conversationsFile, []);
    return Array.isArray(raw)
      ? (raw as Array<{
          role: 'user' | 'assistant' | 'system';
          content: string;
          timestamp: string;
          mode?: string;
          serversUsed?: string[];
          toolsUsed?: string[];
        }>).slice(-100)
      : [];
  }

  saveConversations(
    messages: Array<{
      role: 'user' | 'assistant' | 'system';
      content: string;
      timestamp: string;
      mode?: string;
      serversUsed?: string[];
      toolsUsed?: string[];
    }>
  ): boolean {
    if (!Array.isArray(messages)) return false;
    const sanitized = messages.slice(-100).map((m) => ({
      role: m.role === 'user' || m.role === 'system' ? m.role : 'assistant',
      content: redactSecretsInString(String(m.content ?? '')).slice(0, 4000),
      timestamp: String(m.timestamp ?? new Date().toISOString()),
      ...(m.mode ? { mode: String(m.mode) } : {}),
      ...(Array.isArray(m.serversUsed) ? { serversUsed: m.serversUsed.map(String) } : {}),
      ...(Array.isArray(m.toolsUsed) ? { toolsUsed: m.toolsUsed.map(String) } : {}),
    }));
    atomicWriteJson(this.paths.conversationsFile, sanitized);
    return true;
  }

  async registerServerWithCheck(input: AddServerInput) {
    return this.host.addServer(input);
  }
}
