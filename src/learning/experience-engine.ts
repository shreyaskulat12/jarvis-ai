import crypto from 'node:crypto';
import type {
  ErrorCategory,
  ExperienceRecord,
  ImprovementRecommendation,
  McpServerStatus,
} from '../shared/types.js';
import { atomicWriteJson, readJsonFile } from '../shared/paths.js';
import { redactSecretsInString } from '../shared/validation.js';

export class ExperienceLearningEngine {
  private readonly filePath: string;
  private readonly maxRecords: number;
  private records: ExperienceRecord[] = [];
  private recommendations: ImprovementRecommendation[] = [];

  constructor(filePath: string, maxRecords = 500) {
    this.filePath = filePath;
    this.maxRecords = maxRecords;
    this.load();
  }

  private load(): void {
    const data = readJsonFile<{ records: ExperienceRecord[]; recommendations: ImprovementRecommendation[] }>(
      this.filePath,
      { records: [], recommendations: [] }
    );
    this.records = Array.isArray(data.records) ? data.records : [];
    this.recommendations = Array.isArray(data.recommendations) ? data.recommendations : [];
  }

  private save(): void {
    if (this.records.length > this.maxRecords) {
      this.records = this.records.slice(-this.maxRecords);
    }
    atomicWriteJson(this.filePath, {
      records: this.records,
      recommendations: this.recommendations,
    });
  }

  record(input: {
    taskType: string;
    userPrompt: string;
    toolsUsed: string[];
    serversUsed: string[];
    success: boolean;
    errorCategory?: ErrorCategory | null;
    recoveryMethod?: string | null;
    durationMs: number;
    stepsCount: number;
  }): ExperienceRecord {
    const summary = redactSecretsInString(input.userPrompt).slice(0, 180);
    const entry: ExperienceRecord = {
      id: `exp_${crypto.randomBytes(5).toString('hex')}`,
      timestamp: new Date().toISOString(),
      taskType: input.taskType,
      userPromptSummary: summary,
      toolsUsed: Array.from(new Set(input.toolsUsed)),
      serversUsed: Array.from(new Set(input.serversUsed)),
      success: input.success,
      errorCategory: input.errorCategory ?? null,
      recoveryMethod: input.recoveryMethod ?? null,
      userFeedback: null,
      durationMs: Math.max(0, Math.round(input.durationMs)),
      stepsCount: input.stepsCount,
    };
    this.records.push(entry);
    this.save();
    return entry;
  }

  classifyCorrection(comment: string): 'preference' | 'knowledge' | 'tool' {
    const lower = comment.toLowerCase();
    if (/\b(prefer|always|never|tone|style|shorter|longer|format|concise|brief|address me|call me)\b/.test(lower)) {
      return 'preference';
    }
    if (/\b(tool|server|error|timeout|broken|wrong tool|failed|permission|mcp|connect)\b/.test(lower)) {
      return 'tool';
    }
    return 'knowledge';
  }

  submitFeedback(
    experienceId: string,
    rating: 'positive' | 'negative' | 'correction',
    comment: string
  ): { record: ExperienceRecord; issueType?: 'preference' | 'knowledge' | 'tool'; recommendedAction: string } {
    const target = this.records.find((r) => r.id === experienceId) ?? this.records[this.records.length - 1];
    if (!target) {
      throw new Error('No experience record found to attach feedback.');
    }

    const safeComment = redactSecretsInString(comment).slice(0, 500);
    const issueType = rating === 'correction' ? this.classifyCorrection(safeComment) : undefined;
    const recommendedAction =
      issueType === 'preference'
        ? 'Store as user-approved preference in Memory MCP.'
        : issueType === 'tool'
          ? 'Review MCP tool schema/selection and consider reliability proposal.'
          : issueType === 'knowledge'
            ? 'Capture verified note in Memory MCP or refine prompt instructions.'
            : rating === 'positive'
              ? 'Reinforce this workflow pattern.'
              : 'Inspect execution logs and propose workflow adjustment.';

    target.userFeedback = {
      rating,
      comment: safeComment,
      issueType,
      appliedAction: recommendedAction,
      timestamp: new Date().toISOString(),
    };
    this.save();
    return { record: { ...target }, issueType, recommendedAction };
  }

  getExperiences(limit = 100): ExperienceRecord[] {
    return this.records.slice(-limit).reverse();
  }

  getRecommendations(): ImprovementRecommendation[] {
    return [...this.recommendations];
  }

  analyzeAndGenerateRecommendations(servers: McpServerStatus[]): ImprovementRecommendation[] {
    const recs: ImprovementRecommendation[] = [];
    const now = new Date().toISOString();

    // 1. Check failed / auth-required / disconnected enabled servers
    for (const s of servers) {
      if (s.state === 'auth_required') {
        recs.push({
          id: `rec_auth_${s.id}`,
          createdAt: now,
          category: 'integration',
          priority: 'high',
          title: `Configure credentials for ${s.name}`,
          rationale: `Server "${s.id}" requires authentication before automatic connection can complete.`,
          suggestedAction: `Add secret "${s.authConfig.secretName ?? 'TOKEN'}" in Security -> Secret Vault.`,
          metric: 'state=auth_required',
        });
      } else if (s.enabled && s.state === 'error') {
        recs.push({
          id: `rec_err_${s.id}`,
          createdAt: now,
          category: 'reliability',
          priority: 'high',
          title: `Resolve connection failure on ${s.name}`,
          rationale: s.lastError ?? 'Server failed to connect during health checks.',
          suggestedAction: `Inspect server logs and click Reconnect in MCP Engine dashboard.`,
          metric: `retries=${s.reconnectAttempts}/${s.maxReconnectAttempts}`,
        });
      }
    }

    // 2. Analyze failure rate by tool
    const toolStats = new Map<string, { runs: number; fails: number; totalMs: number }>();
    const serverUsage = new Map<string, number>();

    for (const rec of this.records) {
      for (const s of rec.serversUsed) {
        serverUsage.set(s, (serverUsage.get(s) ?? 0) + 1);
      }
      for (const t of rec.toolsUsed) {
        const cur = toolStats.get(t) ?? { runs: 0, fails: 0, totalMs: 0 };
        cur.runs += 1;
        if (!rec.success) cur.fails += 1;
        cur.totalMs += rec.durationMs;
        toolStats.set(t, cur);
      }
    }

    for (const [tool, stat] of toolStats.entries()) {
      const failRate = stat.fails / Math.max(1, stat.runs);
      const avgMs = Math.round(stat.totalMs / Math.max(1, stat.runs));
      if (stat.runs >= 3 && failRate >= 0.35) {
        recs.push({
          id: `rec_fail_${tool}`,
          createdAt: now,
          category: 'reliability',
          priority: 'high',
          title: `High failure rate for ${tool}`,
          rationale: `${tool} participated in ${stat.fails}/${stat.runs} failed tasks (${Math.round(failRate * 100)}%).`,
          suggestedAction: 'Validate arguments, inspect recent audit errors, or update workflow guidance.',
          metric: `${Math.round(failRate * 100)}% failures`,
        });
      } else if (stat.runs >= 3 && avgMs >= 5000) {
        recs.push({
          id: `rec_slow_${tool}`,
          createdAt: now,
          category: 'performance',
          priority: 'medium',
          title: `Optimize latency on workflow using ${tool}`,
          rationale: `Average execution time is ${avgMs}ms across ${stat.runs} tasks.`,
          suggestedAction: 'Consider parallelizing independent read-only steps or tightening timeout/scope.',
          metric: `${avgMs}ms avg`,
        });
      }
    }

    // 3. Feedback corrections clustering
    const corrections = this.records.filter((r) => r.userFeedback?.rating === 'correction');
    if (corrections.length >= 2) {
      recs.push({
        id: 'rec_feedback_prompt',
        createdAt: now,
        category: 'prompt',
        priority: 'medium',
        title: `Incorporate ${corrections.length} user corrections into prompt v+1`,
        rationale: 'Multiple user corrections were logged; distilling them into a draft prompt update can improve accuracy.',
        suggestedAction: 'Create a controlled prompt_update proposal in Learning -> Self-Improvement and run sandbox tests.',
        metric: `${corrections.length} corrections`,
      });
    }

    // 4. Suggest enabling external MCP integrations if still unconfigured
    const unconfigured = servers.filter((s) => !s.builtIn && !s.enabled && s.trustStatus === 'pending_review');
    if (unconfigured.length > 0) {
      recs.push({
        id: 'rec_expand_ecosystem',
        createdAt: now,
        category: 'integration',
        priority: 'low',
        title: `Optional external MCP slots ready (${unconfigured.map((u) => u.id).join(', ')})`,
        rationale: 'Email and Calendar integrations are registered as untrusted templates awaiting real endpoints.',
        suggestedAction: 'Configure trusted endpoints & credentials in MCP Engine when ready, then approve trust.',
        metric: `${unconfigured.length} pending`,
      });
    }

    // 5. Frequent workflow insight
    const topServer = Array.from(serverUsage.entries()).sort((a, b) => b[1] - a[1])[0];
    if (topServer && topServer[1] >= 5) {
      recs.push({
        id: `rec_workflow_${topServer[0]}`,
        createdAt: now,
        category: 'workflow',
        priority: 'low',
        title: `Most active server: ${topServer[0]}`,
        rationale: `Used in ${topServer[1]} recorded workflows.`,
        suggestedAction: 'Review its least-privilege permission scope and consider dedicated prompt shortcuts.',
        metric: `${topServer[1]} runs`,
      });
    }

    this.recommendations = recs;
    this.save();
    return recs;
  }

  getSummaryMetrics(): {
    totalExperiences: number;
    successRate: number;
    correctionCount: number;
    avgDurationMs: number;
    topServers: Array<{ serverId: string; count: number }>;
  } {
    const total = this.records.length;
    if (total === 0) {
      return { totalExperiences: 0, successRate: 100, correctionCount: 0, avgDurationMs: 0, topServers: [] };
    }
    const successes = this.records.filter((r) => r.success).length;
    const corrections = this.records.filter((r) => r.userFeedback?.rating === 'correction').length;
    const avgMs = Math.round(this.records.reduce((s, r) => s + r.durationMs, 0) / total);
    const counts = new Map<string, number>();
    for (const r of this.records) {
      for (const s of r.serversUsed) counts.set(s, (counts.get(s) ?? 0) + 1);
    }
    const topServers = Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([serverId, count]) => ({ serverId, count }));
    return {
      totalExperiences: total,
      successRate: Math.round((successes / total) * 100),
      correctionCount: corrections,
      avgDurationMs: avgMs,
      topServers,
    };
  }
}
