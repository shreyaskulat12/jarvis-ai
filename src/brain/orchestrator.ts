import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import type {
  ActiveTask,
  AgentResponseResult,
  JarvisConfig,
  OrchestrationStep,
  PendingCaptchaState,
} from '../shared/types.js';
import type { McpHost } from '../mcp/host.js';
import type { SecretStore } from '../security/secret-store.js';
import type { PromptManager } from './prompt-manager.js';
import type { ExperienceLearningEngine } from '../learning/experience-engine.js';
import { OpenAIBrain, type ResponsesApiClientLike } from './openai-brain.js';
import { GeminiBrain, type GeminiClientLike } from './gemini-brain.js';
import { matchFastCommand } from './fast-router.js';
import { ContextTracker } from './context-tracker.js';
import { classifyTaskComplexity, buildTaskPlan, verifyToolOutcome } from './verification-engine.js';
import { locateVisualTarget } from './visual-operator.js';

export class TaskOrchestrator extends EventEmitter {
  private readonly host: McpHost;
  private readonly brain: OpenAIBrain;
  private readonly geminiBrain: GeminiBrain;
  private readonly promptManager: PromptManager;
  private readonly secretStore: SecretStore;
  private readonly experienceEngine: ExperienceLearningEngine;
  private readonly contextTracker = new ContextTracker();
  private config: JarvisConfig;
  private activeTask: ActiveTask | null = null;
  private activeAbort: AbortController | null = null;
  private pausePromise: Promise<void> | null = null;
  private resumeResolver: (() => void) | null = null;
  private pendingCaptcha: PendingCaptchaState | null = null;
  private readonly recentTasks: ActiveTask[] = [];

  constructor(deps: {
    host: McpHost;
    promptManager: PromptManager;
    secretStore: SecretStore;
    experienceEngine: ExperienceLearningEngine;
    config: JarvisConfig;
    injectedOpenAiClient?: ResponsesApiClientLike;
    injectedGeminiClient?: GeminiClientLike;
  }) {
    super();
    this.host = deps.host;
    this.promptManager = deps.promptManager;
    this.secretStore = deps.secretStore;
    this.experienceEngine = deps.experienceEngine;
    this.config = deps.config;
    this.brain = new OpenAIBrain(deps.injectedOpenAiClient);
    this.geminiBrain = new GeminiBrain(deps.injectedGeminiClient);
  }

  updateConfig(config: JarvisConfig): void {
    this.config = config;
  }

  resetConversation(): void {
    this.brain.resetConversation();
    this.geminiBrain.resetConversation();
    this.contextTracker.reset();
  }

  getPendingCaptcha(): PendingCaptchaState | null {
    return this.pendingCaptcha ? { ...this.pendingCaptcha } : null;
  }

  dismissPendingCaptcha(): boolean {
    if (!this.pendingCaptcha) return false;
    this.pendingCaptcha = null;
    this.emit('captcha_updated', null);
    return true;
  }

  async resumePendingCaptcha(waitSeconds = 0): Promise<AgentResponseResult> {
    if (!this.pendingCaptcha) {
      return {
        taskId: 'none',
        mode: 'local-offline',
        reply: 'No paused CAPTCHA verification task to resume, Sir.',
        serversUsed: [],
        toolsUsed: [],
        status: 'completed',
      };
    }
    const pending = this.pendingCaptcha;
    const isHindi = this.config.voice?.replyLanguage === 'hi';
    const started = Date.now();
    const res = await this.host.executeTool({
      serverId: 'browser',
      toolName: 'browser_resume_search',
      args: { query: pending.query, maxResults: pending.maxResults, waitSeconds },
      taskId: pending.taskId,
    });
    const check = verifyToolOutcome('browser', 'browser_resume_search', { query: pending.query }, res.rawText, res.isError);
    res.record.verified = check.verified;
    let parsed: {
      status?: string;
      pageUrl?: string;
      reason?: string;
      message?: string;
      count?: number;
      results?: Array<{ title: string; url: string }>;
    } | null = null;
    try { parsed = JSON.parse(res.rawText); } catch { /* ignore */ }

    if (parsed?.status === 'captcha_required') {
      this.pendingCaptcha = {
        ...pending,
        pageUrl: parsed.pageUrl || pending.pageUrl,
        reason: parsed.reason || pending.reason,
      };
      this.emit('captcha_updated', this.getPendingCaptcha());
      return {
        taskId: pending.taskId,
        mode: 'local-offline',
        reply: isHindi
          ? 'सर, Chrome में CAPTCHA वेरिफिकेशन अभी बाकी है। कृपया उसे मैनुअल रूप से पूरा करें और फिर "Resume Search" दबाएँ।'
          : (parsed.message || 'CAPTCHA verification is still active in Chrome. Complete it manually, then click "Resume Search".'),
        serversUsed: ['browser'],
        toolsUsed: ['browser.browser_resume_search'],
        status: 'paused',
      };
    }

    if (res.isError || !check.verified || !parsed?.results?.length) {
      return {
        taskId: pending.taskId,
        mode: 'local-offline',
        reply: isHindi
          ? `सर, सर्च परिणाम अभी सत्यापित नहीं हो सके: ${check.reason}`
          : `Could not verify search results yet: ${check.reason}`,
        serversUsed: ['browser'],
        toolsUsed: ['browser.browser_resume_search'],
        status: 'failed',
        error: check.reason,
      };
    }

    this.pendingCaptcha = null;
    this.emit('captcha_updated', null);
    const topTitles = parsed.results.slice(0, 5).map((r, i) => `${i + 1}. ${r.title}`).join('\n');
    const url = parsed.pageUrl || 'https://www.google.com';
    const reply = isHindi
      ? `जी सर, सत्यापन पूरा हो गया! Google पर "${pending.query}" के ${parsed.results.length} परिणाम मिले (${url}):\n${topTitles}`
      : `Verification complete! Verified Google search for "${pending.query}" (${parsed.results.length} results at ${url}):\n${topTitles}`;
    if (this.config.learning.trackExperiences) {
      this.experienceEngine.record({
        taskType: 'browser_ops',
        userPrompt: pending.originalCommand,
        toolsUsed: ['browser.browser_resume_search'],
        serversUsed: ['browser'],
        success: true,
        errorCategory: null,
        durationMs: Date.now() - started,
        stepsCount: 1,
      });
    }
    return {
      taskId: pending.taskId,
      mode: 'local-offline',
      reply,
      serversUsed: ['browser'],
      toolsUsed: ['browser.browser_resume_search'],
      status: 'completed',
    };
  }

  getActiveTask(): ActiveTask | null {
    return this.activeTask ? { ...this.activeTask, steps: this.activeTask.steps.map((s) => ({ ...s })) } : null;
  }

  getRecentTasks(limit = 20): ActiveTask[] {
    return this.recentTasks.slice(-limit).reverse();
  }

  pauseActiveTask(): boolean {
    if (!this.activeTask || this.activeTask.paused) return false;
    this.activeTask.paused = true;
    this.activeTask.status = 'paused';
    this.pausePromise = new Promise<void>((resolve) => {
      this.resumeResolver = resolve;
    });
    this.emit('task_updated', this.getActiveTask());
    return true;
  }

  resumeActiveTask(): boolean {
    if (!this.activeTask || !this.activeTask.paused) return false;
    this.activeTask.paused = false;
    this.activeTask.status = 'running';
    const r = this.resumeResolver;
    this.resumeResolver = null;
    this.pausePromise = null;
    r?.();
    this.emit('task_updated', this.getActiveTask());
    return true;
  }

  private async waitIfPaused(): Promise<void> {
    if (this.pausePromise) {
      await this.pausePromise;
    }
  }

  cancelActiveTask(reason = 'Cancelled by user'): boolean {
    if (!this.activeAbort || !this.activeTask) return false;
    if (this.resumeResolver) {
      const r = this.resumeResolver;
      this.resumeResolver = null;
      this.pausePromise = null;
      r();
    }
    this.activeAbort.abort(reason);
    this.activeTask.status = 'cancelled';
    this.activeTask.error = reason;
    this.activeTask.completedAt = new Date().toISOString();
    this.emit('task_updated', this.getActiveTask());
    return true;
  }

  private async lookupMemoryHint(userMessage: string): Promise<string> {
    const memStatus = this.host.connections.getServerStatus('memory');
    if (!memStatus || memStatus.state !== 'connected') return '';
    // Skip empty IPC round-trip unless we haven't checked recently
    try {
      const keywords = userMessage
        .split(/\s+/)
        .filter((w) => w.length >= 4)
        .slice(0, 2)
        .join(' ');
      const res = await this.host.executeTool({
        serverId: 'memory',
        toolName: 'search_memories',
        args: { query: keywords || '', category: 'preference', limit: 5 },
      });
      if (res.isError) return '';
      const parsed = JSON.parse(res.rawText) as { memories?: Array<{ key: string; value: string; category: string }> };
      if (!parsed.memories || parsed.memories.length === 0) return '';
      return parsed.memories.map((m) => `- [${m.category}] ${m.key}: ${m.value}`).join('\n');
    } catch {
      return '';
    }
  }

  private inferTaskType(message: string, toolsUsed: string[]): string {
    const lower = message.toLowerCase();
    if (toolsUsed.some((t) => t.startsWith('browser.')) || /\b(research|search|compare)\b/.test(lower)) return 'research';
    if (toolsUsed.some((t) => t.startsWith('developer.')) || /\b(code|git|project|debug)\b/.test(lower)) return 'developer';
    if (toolsUsed.some((t) => t.startsWith('files.'))) return 'file_ops';
    if (toolsUsed.some((t) => t.startsWith('database.'))) return 'database_analytics';
    if (toolsUsed.some((t) => t.startsWith('windows.'))) return 'system_ops';
    if (toolsUsed.some((t) => t.startsWith('memory.'))) return 'memory';
    return 'general';
  }

  async handleUserMessage(userMessage: string): Promise<AgentResponseResult> {
    if (this.host.permissionManager.isEmergencyStopActive()) {
      return {
        taskId: 'blocked',
        mode: 'local-offline',
        reply: 'Emergency Stop is currently active. Reset Emergency Stop in the Security panel before running tasks.',
        serversUsed: [],
        toolsUsed: [],
        status: 'cancelled',
        error: 'emergency_stop_active',
      };
    }

    // Direct voice/text resume when paused on manual Google CAPTCHA verification
    if (
      this.pendingCaptcha &&
      /^(?:(?:hey\s+|ok\s+)?jarvis[,:\s]+)?(?:resume(?:\s+search)?|continue(?:\s+search)?|captcha\s+done|verification\s+(?:done|complete|completed)|done\s+captcha)[.?!।]*$/i.test(userMessage.trim())
    ) {
      return this.resumePendingCaptcha(0);
    }

    const taskId = `tsk_${crypto.randomBytes(5).toString('hex')}`;
    const started = Date.now();
    // Resolve conversational references first and check zero-LLM fast path BEFORE spawning PowerShell Credential Manager reads!
    const resolvedMessage = this.contextTracker.resolveReferenceMessage(userMessage);
    this.contextTracker.recordCommand(resolvedMessage);
    const complexity = classifyTaskComplexity(resolvedMessage);

    const ctx = this.contextTracker.get();
    const contextualSearch =
      ctx.lastApp?.toLowerCase().includes('chrome') &&
      /^search\s+(?:for\s+)?(.+)$/i.test(resolvedMessage)
        ? `open google and search for ${resolvedMessage.match(/^search\s+(?:for\s+)?(.+)$/i)![1]}`
        : resolvedMessage;

    const fast = matchFastCommand(contextualSearch, this.config);

    const pref = this.config.ai.provider;
    let openaiKey: string | null = null;
    let geminiKey: string | null = null;
    let mode: ActiveTask['mode'];

    if (fast) {
      const openaiConfigured = (await this.secretStore.getStatus(this.config.ai.apiKeySecretName)).configured;
      const geminiConfigured = (await this.secretStore.getStatus(this.config.ai.geminiApiKeySecretName || 'GEMINI_API_KEY')).configured;
      mode =
        pref === 'gemini'
          ? geminiConfigured ? 'gemini' : 'local-offline'
          : pref === 'openai-responses'
            ? openaiConfigured ? 'openai-responses' : 'local-offline'
            : geminiConfigured
              ? 'gemini'
              : openaiConfigured
                ? 'openai-responses'
                : 'local-offline';
    } else {
      openaiKey = await this.secretStore.getSecret(this.config.ai.apiKeySecretName);
      geminiKey = await this.secretStore.getSecret(this.config.ai.geminiApiKeySecretName || 'GEMINI_API_KEY');
      mode =
        pref === 'gemini'
          ? geminiKey ? 'gemini' : 'local-offline'
          : pref === 'openai-responses'
            ? openaiKey ? 'openai-responses' : 'local-offline'
            : geminiKey
              ? 'gemini'
              : openaiKey
                ? 'openai-responses'
                : 'local-offline';
    }

    const plan = buildTaskPlan(
      resolvedMessage,
      fast ? fast.calls.map((c) => `${c.serverId}.${c.toolName}`) : undefined
    );
    const task: ActiveTask = {
      id: taskId,
      userMessage: userMessage.slice(0, 300),
      interpretation: resolvedMessage !== userMessage.trim() ? resolvedMessage : undefined,
      activeApp: ctx.lastApp,
      plan,
      mode,
      status: 'understanding',
      startedAt: new Date().toISOString(),
      steps: [],
      serversUsed: [],
      toolsUsed: [],
    };
    this.activeTask = task;
    this.activeAbort = new AbortController();
    this.emit('task_updated', this.getActiveTask());

    try {
      task.status = complexity === 'simple' ? 'running' : 'planning';
      this.emit('task_updated', this.getActiveTask());

      // ZERO-LLM FAST PATH for clear single-step laptop commands (bypasses LLM + cold Credential Manager spawn!)
      if (fast) {
        const isHindi =
          this.config.voice?.replyLanguage === 'hi' ||
          ((this.config.voice?.replyLanguage ?? 'auto') === 'auto' && /[\u0900-\u097F]/.test(userMessage));
        const rawResults: Array<{ rawText: string; isError: boolean }> = [];
        for (const call of fast.calls) {
          await this.waitIfPaused();
          if (this.activeAbort.signal.aborted) break;
          const step: OrchestrationStep = {
            id: `stp_fast_${task.steps.length + 1}`,
            index: task.steps.length + 1,
            label: `${call.serverId}.${call.toolName}`,
            serverId: call.serverId,
            toolName: call.toolName,
            status: 'running',
            startedAt: new Date().toISOString(),
          };
          task.steps.push(step);
          this.emit('task_updated', this.getActiveTask());

          let execToolName = call.toolName;
          let execRes = await this.host.executeTool({
            serverId: call.serverId,
            toolName: call.toolName,
            args: call.args,
            taskId,
            signal: this.activeAbort.signal,
          });

          // V6.0 Visual Computer-Use fallback when UI Automation cannot find a button/control
          if (
            call.serverId === 'windows' &&
            call.toolName === 'click_ui_element' &&
            execRes.isError &&
            /not found/i.test(execRes.rawText)
          ) {
            const vKey = await this.secretStore.getSecret(this.config.ai.geminiApiKeySecretName || 'GEMINI_API_KEY');
            if (vKey) {
              const [shotRes, dispRes] = await Promise.all([
                this.host.executeTool({ serverId: 'screen', toolName: 'capture_screenshot', args: { mode: 'desktop' }, taskId }),
                this.host.executeTool({ serverId: 'windows', toolName: 'get_display_info', args: {}, taskId }),
              ]);
              if (!shotRes.isError && !dispRes.isError) {
                try {
                  const shotJson = JSON.parse(shotRes.rawText) as { path?: string; width?: number; height?: number };
                  const dispJson = JSON.parse(dispRes.rawText) as { monitors?: Array<{ primary?: boolean; x: number; y: number; width: number; height: number }> };
                  const primary = dispJson.monitors?.find((m) => m.primary) ?? dispJson.monitors?.[0];
                  if (shotJson.path && primary) {
                    const located = await locateVisualTarget({
                      apiKey: vKey,
                      model: this.config.ai.geminiModel || 'gemini-3.5-flash-lite',
                      screenshotPath: shotJson.path,
                      targetDescription: String(call.args.name ?? ''),
                      screenWidth: primary.width,
                      screenHeight: primary.height,
                      originX: primary.x,
                      originY: primary.y,
                    });
                    if (located.found && located.x !== null && located.y !== null) {
                      execToolName = 'mouse_click';
                      execRes = await this.host.executeTool({
                        serverId: 'windows',
                        toolName: 'mouse_click',
                        args: { button: call.args.button ?? 'left', x: located.x, y: located.y },
                        taskId,
                        signal: this.activeAbort.signal,
                      });
                    }
                  }
                } catch {
                  // keep original UIA error
                }
              }
            }
          }

          step.completedAt = new Date().toISOString();
          step.durationMs = execRes.record.durationMs;
          step.status = execRes.isError ? 'failed' : 'completed';
          step.summary = execRes.rawText.slice(0, 140);
          if (execRes.isError) step.error = execRes.record.error;
          this.emit('task_updated', this.getActiveTask());

          task.serversUsed.push(call.serverId);
          task.toolsUsed.push(`${call.serverId}.${execToolName}`);
          const check = verifyToolOutcome(call.serverId, execToolName, call.args, execRes.rawText, execRes.isError);
          execRes.record.verified = check.verified;
          let isCaptchaPaused = false;
          if (call.serverId === 'browser' && execToolName === 'browser_search_google' && !execRes.isError) {
            try {
              const p = JSON.parse(execRes.rawText) as { status?: string; query?: string; maxResults?: number; pageUrl?: string; reason?: string };
              if (p.status === 'captcha_required') {
                isCaptchaPaused = true;
                this.pendingCaptcha = {
                  taskId,
                  query: String(p.query ?? call.args.query ?? ''),
                  maxResults: Number(p.maxResults ?? call.args.maxResults ?? 6),
                  pageUrl: String(p.pageUrl ?? 'https://www.google.com'),
                  reason: String(p.reason ?? 'Google requested manual human verification (CAPTCHA).'),
                  originalCommand: userMessage,
                  detectedAt: new Date().toISOString(),
                };
                this.emit('captcha_updated', this.getPendingCaptcha());
              }
            } catch { /* ignore */ }
          }
          if (!check.verified) {
            step.status = isCaptchaPaused ? 'awaiting_approval' : 'failed';
            step.error = check.reason;
          } else {
            step.summary = check.reason;
          }
          task.verificationSummary = check.reason;
          this.contextTracker.recordToolOutcome(call.serverId, call.toolName, call.args, execRes.rawText, execRes.isError || !check.verified);
          task.activeApp = this.contextTracker.get().lastApp;
          rawResults.push({ rawText: isCaptchaPaused || check.verified ? execRes.rawText : check.reason, isError: execRes.isError || (!check.verified && !isCaptchaPaused) });
        }

        task.status = 'verifying';
        this.emit('task_updated', this.getActiveTask());
        const fastReply = fast.formatReply(rawResults, isHindi);
        task.finalResponse = fastReply;
        task.completedAt = new Date().toISOString();
        const pausedForCaptcha = Boolean(this.pendingCaptcha && this.pendingCaptcha.taskId === taskId);
        task.status = pausedForCaptcha
          ? 'paused'
          : rawResults.some((r) => r.isError) ? 'failed' : 'completed';
        if (this.config.learning.trackExperiences) {
          this.experienceEngine.record({
            taskType: fast.taskType,
            userPrompt: userMessage,
            toolsUsed: task.toolsUsed,
            serversUsed: task.serversUsed,
            success: task.status === 'completed',
            errorCategory: task.status === 'completed' ? null : 'transient',
            durationMs: Date.now() - started,
            stepsCount: task.steps.length,
          });
        }
        this.recentTasks.push({ ...task, steps: task.steps.map((s) => ({ ...s })) });
        if (this.recentTasks.length > 30) this.recentTasks.splice(0, this.recentTasks.length - 30);
        this.activeTask = null;
        this.activeAbort = null;
        this.emit('task_completed', task);
        this.emit('task_updated', null);

        return {
          taskId,
          mode,
          reply: fastReply,
          serversUsed: Array.from(new Set(task.serversUsed)),
          toolsUsed: task.toolsUsed,
          status: task.status,
        };
      }

      const memoryHintBase = mode !== 'local-offline' ? await this.lookupMemoryHint(resolvedMessage) : '';
      const ctxHint = this.contextTracker.formatForPrompt();
      const memoryHint = [memoryHintBase, ctxHint ? `Recent session references:\n${ctxHint}` : ''].filter(Boolean).join('\n\n');
      const systemPrompt = this.promptManager.getActivePrompt();
      const executor = {
        getActiveTools: () => this.host.getActiveTools(),
        getServerStatuses: () => this.host.getStatuses(),
        executeTool: async (p: { serverId: string; toolName: string; args: Record<string, unknown>; taskId: string; signal?: AbortSignal }) => {
          await this.waitIfPaused();
          const out = await this.host.executeTool(p);
          const check = verifyToolOutcome(p.serverId, p.toolName, p.args, out.rawText, out.isError);
          task.verificationSummary = check.reason;
          if (p.serverId === 'browser' && p.toolName === 'browser_search_google' && !out.isError) {
            try {
              const parsed = JSON.parse(out.rawText) as { status?: string; query?: string; maxResults?: number; pageUrl?: string; reason?: string };
              if (parsed.status === 'captcha_required') {
                this.pendingCaptcha = {
                  taskId: p.taskId,
                  query: String(parsed.query ?? p.args.query ?? ''),
                  maxResults: Number(parsed.maxResults ?? p.args.maxResults ?? 6),
                  pageUrl: String(parsed.pageUrl ?? 'https://www.google.com'),
                  reason: String(parsed.reason ?? 'Google requested manual human verification (CAPTCHA).'),
                  originalCommand: userMessage,
                  detectedAt: new Date().toISOString(),
                };
                this.emit('captcha_updated', this.getPendingCaptcha());
              }
            } catch { /* ignore */ }
          }
          this.contextTracker.recordToolOutcome(p.serverId, p.toolName, p.args, out.rawText, out.isError || !check.verified);
          task.activeApp = this.contextTracker.get().lastApp;
          if (!out.isError && !check.verified) {
            return {
              ...out,
              isError: true,
              rawText: `${out.rawText}\n[VERIFICATION_FAILED: ${check.reason}]`,
              record: {
                ...out.record,
                status: 'failed' as const,
                error: check.reason,
              },
            };
          }
          return out;
        },
      };
      const onStep = (step: OrchestrationStep) => {
        const existingIdx = task.steps.findIndex((s) => s.id === step.id);
        if (existingIdx >= 0) task.steps[existingIdx] = { ...step };
        else task.steps.push({ ...step });
        this.emit('task_updated', this.getActiveTask());
      };

      const result =
        mode === 'gemini' && geminiKey
          ? await this.geminiBrain.run({
              taskId,
              userMessage: resolvedMessage,
              systemPrompt,
              memoryHint,
              config: this.config,
              apiKey: geminiKey,
              signal: this.activeAbort.signal,
              executor,
              onStep,
            })
          : await this.brain.run({
              taskId,
              userMessage: resolvedMessage,
              systemPrompt,
              memoryHint,
              config: this.config,
              apiKey: mode === 'openai-responses' ? openaiKey : null,
              signal: this.activeAbort.signal,
              executor,
              onStep,
            });

      task.mode = result.mode;
      task.serversUsed = result.serversUsed;
      task.toolsUsed = result.toolsUsed;
      task.finalResponse = result.reply;
      task.completedAt = new Date().toISOString();
      task.status =
        result.error === 'cancelled'
          ? 'cancelled'
          : result.error
            ? 'failed'
            : 'completed';
      if (result.error) task.error = result.error;

      if (this.config.learning.trackExperiences) {
        this.experienceEngine.record({
          taskType: this.inferTaskType(userMessage, result.toolsUsed),
          userPrompt: userMessage,
          toolsUsed: result.toolsUsed,
          serversUsed: result.serversUsed,
          success: task.status === 'completed',
          errorCategory: task.status === 'cancelled' ? 'cancelled' : result.error ? 'transient' : null,
          durationMs: Date.now() - started,
          stepsCount: task.steps.length,
        });
        if (this.config.learning.autoGenerateRecommendations) {
          this.experienceEngine.analyzeAndGenerateRecommendations(this.host.getStatuses());
        }
      }

      this.recentTasks.push({ ...task, steps: task.steps.map((s) => ({ ...s })) });
      if (this.recentTasks.length > 30) this.recentTasks.splice(0, this.recentTasks.length - 30);
      this.activeTask = null;
      this.activeAbort = null;
      this.emit('task_completed', task);
      this.emit('task_updated', null);

      return {
        taskId,
        mode: result.mode,
        reply: result.reply,
        serversUsed: result.serversUsed,
        toolsUsed: result.toolsUsed,
        status: task.status,
        error: result.error,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      task.status = this.activeAbort?.signal.aborted ? 'cancelled' : 'failed';
      task.error = msg;
      task.completedAt = new Date().toISOString();
      this.recentTasks.push({ ...task });
      this.activeTask = null;
      this.activeAbort = null;
      this.emit('task_completed', task);
      this.emit('task_updated', null);

      return {
        taskId,
        mode,
        reply: `I encountered an error, Sir: ${msg}`,
        serversUsed: task.serversUsed,
        toolsUsed: task.toolsUsed,
        status: task.status,
        error: msg,
      };
    }
  }
}
