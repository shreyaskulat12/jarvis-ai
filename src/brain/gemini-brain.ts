import { GoogleGenAI, type Content, type FunctionDeclaration, type Part } from '@google/genai';
import type {
  JarvisConfig,
  McpServerStatus,
  McpToolDescriptor,
  OrchestrationStep,
} from '../shared/types.js';
import type { BrainRunResult, BrainToolExecutor } from './openai-brain.js';
import { selectRelevantTools } from './tool-selector.js';

export interface GeminiClientLike {
  models: {
    generateContent: (params: Record<string, unknown>) => Promise<{
      text?: string;
      functionCalls?: Array<{ name?: string; id?: string; args?: Record<string, unknown> }>;
      candidates?: Array<{ content?: Content }>;
    }>;
  };
}

function normalizeSchemaForGemini(schema: Record<string, unknown>): Record<string, unknown> {
  const clone: Record<string, unknown> = JSON.parse(JSON.stringify(schema ?? {}));
  delete clone.$schema;
  delete clone.additionalProperties;
  if (!clone.type) {
    clone.type = 'object';
  }
  if (clone.type === 'object' && !clone.properties) {
    clone.properties = {};
  }
  // Recursively remove unsupported draft metadata keys inside properties
  const cleanNode = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(cleanNode);
      return;
    }
    const obj = node as Record<string, unknown>;
    delete obj.$schema;
    delete obj.additionalProperties;
    delete obj.default;
    for (const val of Object.values(obj)) {
      cleanNode(val);
    }
  };
  cleanNode(clone.properties);
  return clone;
}

function withGeminiTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); }
    );
  });
}

export class GeminiBrain {
  private history: Content[] = [];
  private injectedClient: GeminiClientLike | null = null;
  private readonly maxHistoryTurns = 16;

  constructor(injectedClient?: GeminiClientLike) {
    if (injectedClient) {
      this.injectedClient = injectedClient;
    }
  }

  resetConversation(): void {
    this.history = [];
  }

  private buildFunctionDeclarations(activeTools: McpToolDescriptor[]): FunctionDeclaration[] {
    return activeTools.map((tool) => ({
      name: tool.qualifiedName,
      description: `[MCP server: ${tool.serverId} | risk: ${tool.riskLevel}] ${tool.sanitizedDescription}`.slice(0, 900),
      parametersJsonSchema: normalizeSchemaForGemini(tool.inputSchema),
    }));
  }

  private buildSystemInstruction(
    basePrompt: string,
    servers: McpServerStatus[],
    memoryHint: string,
    replyLanguage: JarvisConfig['voice']['replyLanguage'] = 'auto'
  ): string {
    const connected = servers.filter((s) => s.state === 'connected').map((s) => `${s.id} (${s.permittedToolCount} tools)`);
    const unavailable = servers
      .filter((s) => s.state !== 'connected')
      .map((s) => `${s.id} [${s.state}${s.enabled ? '' : ', disabled'}]`);

    const langDirective =
      replyLanguage === 'hi'
        ? 'MANDATORY REPLY LANGUAGE: Always reply in clear, natural Hindi (हिन्दी / Devanagari script), even if the user writes or speaks in English. Keep technical IDs, file paths, commands, and MCP tool names exact.'
        : replyLanguage === 'mr'
          ? 'MANDATORY REPLY LANGUAGE: Always reply in clear, natural Marathi (मराठी / Devanagari script), even if the user writes or speaks in English. Keep technical IDs, file paths, commands, and MCP tool names exact.'
          : replyLanguage === 'hinglish'
            ? 'MANDATORY REPLY LANGUAGE: Always reply in natural Hinglish (Hindi written in Roman/Latin script mixed with technical English terms), even if the user writes in English or Devanagari.'
            : replyLanguage === 'en'
              ? 'MANDATORY REPLY LANGUAGE: Always reply in clear, concise English.'
              : 'REPLY LANGUAGE: Match the user’s language naturally (Hindi -> Hindi, Marathi -> Marathi, Hinglish -> Hinglish, English -> English).';

    return [
      basePrompt.trim(),
      '',
      '## Reply Language Policy',
      langDirective,
      '',
      '## Live MCP Ecosystem Snapshot',
      `Connected & trusted servers: ${connected.length > 0 ? connected.join(', ') : 'none'}`,
      `Unavailable / unconfigured servers: ${unavailable.length > 0 ? unavailable.join(', ') : 'none'}`,
      memoryHint ? `\n## Relevant Approved Context\n${memoryHint}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  async run(params: {
    taskId: string;
    userMessage: string;
    systemPrompt: string;
    memoryHint?: string;
    config: JarvisConfig;
    apiKey: string;
    executor: BrainToolExecutor;
    signal?: AbortSignal;
    onStep?: (step: OrchestrationStep) => void;
  }): Promise<Omit<BrainRunResult, 'mode'> & { mode: 'gemini' }> {
    const activeTools = params.executor.getActiveTools();
    const focusedTools = selectRelevantTools(params.userMessage, activeTools);
    const servers = params.executor.getServerStatuses();
    const toolByQualifiedName = new Map(activeTools.map((t) => [t.qualifiedName, t]));

    const client: GeminiClientLike =
      this.injectedClient ??
      (new GoogleGenAI({ apiKey: params.apiKey }) as unknown as GeminiClientLike);

    const model = params.config.ai.geminiModel || 'gemini-3.5-flash-lite';
    const supportsZeroThinking = /3\.1-flash-lite|2\.5-flash-lite|2\.5-flash$/i.test(model);
    const systemInstruction = this.buildSystemInstruction(
      params.systemPrompt,
      servers,
      params.memoryHint ?? '',
      params.config.voice?.replyLanguage ?? 'auto'
    );
    const declarations = this.buildFunctionDeclarations(focusedTools);

    const serversUsed = new Set<string>();
    const toolsUsed: string[] = [];
    const steps: OrchestrationStep[] = [];

    // Clone prior history and append current user message
    const contents: Content[] = [
      ...this.history.slice(-this.maxHistoryTurns),
      { role: 'user', parts: [{ text: params.userMessage }] },
    ];

    let finalReply = '';

    for (let iter = 0; iter < params.config.ai.maxToolIterations; iter++) {
      if (params.signal?.aborted) {
        return {
          mode: 'gemini',
          reply: 'Task cancelled, Sir.',
          serversUsed: Array.from(serversUsed),
          toolsUsed,
          steps,
          error: 'cancelled',
        };
      }

      const response = await withGeminiTimeout(
        client.models.generateContent({
          model,
          contents,
          config: {
            systemInstruction,
            temperature: params.config.ai.temperature,
            ...(supportsZeroThinking ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
            ...(declarations.length > 0 ? { tools: [{ functionDeclarations: declarations }] } : {}),
          },
        }),
        Math.min(params.config.ai.requestTimeoutMs || 15000, 18000),
        `Gemini(${model})`
      );

      const functionCalls = Array.isArray(response.functionCalls) ? response.functionCalls : [];
      const modelContent = response.candidates?.[0]?.content;

      if (functionCalls.length === 0) {
        finalReply = (response.text ?? '').trim() || 'Completed, Sir.';
        contents.push(modelContent ?? { role: 'model', parts: [{ text: finalReply }] });
        break;
      }

      if (modelContent) {
        contents.push(modelContent);
      } else {
        contents.push({
          role: 'model',
          parts: functionCalls.map((fc) => ({
            functionCall: { name: fc.name ?? '', id: fc.id, args: fc.args ?? {} },
          })),
        });
      }

      const parsedCalls = functionCalls.map((fc, idx) => {
        const name = String(fc.name ?? '');
        const callId = fc.id ?? `gcall_${iter}_${idx}`;
        const args = (fc.args && typeof fc.args === 'object' ? fc.args : {}) as Record<string, unknown>;
        const tool = toolByQualifiedName.get(name);
        return { name, callId, args, tool };
      });

      const parallelBatch = parsedCalls.filter((c) => c.tool?.riskLevel === 'low');
      const sequentialBatch = parsedCalls.filter((c) => c.tool?.riskLevel !== 'low');
      const responseParts: Part[] = [];

      const runOne = async (
        call: (typeof parsedCalls)[number],
        parallelGroup?: string
      ): Promise<Part> => {
        const step: OrchestrationStep = {
          id: `stp_${iter}_${call.callId}`,
          index: steps.length + 1,
          label: call.tool ? `${call.tool.serverId}.${call.tool.name}` : call.name,
          serverId: call.tool?.serverId,
          toolName: call.tool?.name,
          status: 'running',
          parallelGroup,
          startedAt: new Date().toISOString(),
        };
        steps.push(step);
        params.onStep?.(step);

        if (!call.tool) {
          step.status = 'failed';
          step.completedAt = new Date().toISOString();
          step.error = `Tool "${call.name}" is unavailable or not connected.`;
          params.onStep?.(step);
          return {
            functionResponse: {
              name: call.name,
              id: call.callId,
              response: { error: step.error },
            },
          };
        }

        serversUsed.add(call.tool.serverId);
        toolsUsed.push(`${call.tool.serverId}.${call.tool.name}`);

        const execRes = await params.executor.executeTool({
          serverId: call.tool.serverId,
          toolName: call.tool.name,
          args: call.args,
          taskId: params.taskId,
          signal: params.signal,
        });

        step.completedAt = new Date().toISOString();
        step.durationMs = execRes.record.durationMs;
        if (execRes.isError) {
          step.status = execRes.record.errorCategory === 'cancelled' ? 'cancelled' : 'failed';
          step.error = execRes.record.error ?? 'Tool execution failed.';
        } else {
          step.status = 'completed';
          step.summary = execRes.rawText.slice(0, 140);
        }
        params.onStep?.(step);

        return {
          functionResponse: {
            name: call.name,
            id: call.callId,
            response: {
              ok: !execRes.isError,
              output: execRes.wrappedText,
            },
          },
        };
      };

      const concurrency = Math.max(1, params.config.mcp.maxConcurrentToolCalls);
      for (let i = 0; i < parallelBatch.length; i += concurrency) {
        const chunk = parallelBatch.slice(i, i + concurrency);
        const groupName = chunk.length > 1 ? `parallel_${iter}_${i}` : undefined;
        const parts = await Promise.all(chunk.map((c) => runOne(c, groupName)));
        responseParts.push(...parts);
      }
      for (const call of sequentialBatch) {
        responseParts.push(await runOne(call));
      }

      contents.push({ role: 'user', parts: responseParts });
    }

    if (!finalReply) {
      finalReply = 'Reached the maximum tool iteration limit for this turn, Sir. Please review the executed steps above.';
    }

    // Store trimmed conversational turns (user prompt + final model text) cleanly
    this.history.push(
      { role: 'user', parts: [{ text: params.userMessage }] },
      { role: 'model', parts: [{ text: finalReply }] }
    );
    if (this.history.length > this.maxHistoryTurns) {
      this.history.splice(0, this.history.length - this.maxHistoryTurns);
    }

    return {
      mode: 'gemini',
      reply: finalReply,
      serversUsed: Array.from(serversUsed),
      toolsUsed,
      steps,
    };
  }
}

export interface TranscriptionResult {
  text: string;
  confidence: 'high' | 'medium' | 'low';
  noise: boolean;
}

export async function transcribeAudioWithGemini(params: {
  apiKey: string;
  model?: string;
  audioBytes: Uint8Array;
  mimeType: string;
  language?: string;
}): Promise<TranscriptionResult> {
  const ai = new GoogleGenAI({ apiKey: params.apiKey });
  const base64Audio = Buffer.from(params.audioBytes).toString('base64');
  const langInstruction =
    params.language && params.language.startsWith('hi')
      ? 'The speaker mostly speaks Hindi (हिन्दी). Keep English brand/app/wake names (like "Hey Jarvis", "Jarvis", "Antigravity", "Chrome", "WhatsApp") in Latin script, and Hindi words in Devanagari.'
      : params.language && params.language.startsWith('mr')
        ? 'The speaker mostly speaks Marathi (मराठी). Keep English brand/app/wake names (like "Hey Jarvis", "Jarvis", "Chrome", "VS Code") in Latin script, and Marathi words in Devanagari.'
        : params.language && params.language.startsWith('en')
          ? 'The speaker is speaking English. Transcribe verbatim in English.'
          : 'The speaker may speak English, Hindi (हिन्दी), Marathi (मराठी), or Hinglish. Keep English words and app names (such as "Hey Jarvis", "Jarvis", "Antigravity", "Chrome", "WhatsApp") in English/Latin script and Hindi/Marathi words in Devanagari.';

  const model = params.model || 'gemini-3.5-flash-lite';
  const supportsZeroThinking = /3\.1-flash-lite|2\.5-flash-lite|2\.5-flash$/i.test(model);
  const res = await withGeminiTimeout(
    ai.models.generateContent({
      model,
      contents: [
        {
          role: 'user',
          parts: [
            {
              inlineData: {
                mimeType: params.mimeType.split(';')[0] || 'audio/wav',
                data: base64Audio,
              },
            },
            {
              text: `${langInstruction} Return ONLY strict JSON: {"text":"<transcript or empty>","confidence":"high|medium|low","noise":<true if only silence/background TV/noise else false>}.`,
            },
          ],
        },
      ],
      config: {
        temperature: 0,
        responseMimeType: 'application/json',
        ...(supportsZeroThinking ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
      },
    }),
    10000,
    `Transcribe(${model})`
  );

  const raw = (res.text ?? '').trim();
  if (!raw) return { text: '', confidence: 'low', noise: true };
  try {
    const parsed = JSON.parse(raw) as { text?: string; confidence?: string; noise?: boolean };
    const text = String(parsed.text ?? '').trim();
    const confidence =
      parsed.confidence === 'high' || parsed.confidence === 'medium' || parsed.confidence === 'low'
        ? parsed.confidence
        : text.length > 0 ? 'medium' : 'low';
    return { text, confidence, noise: Boolean(parsed.noise) || text.length === 0 };
  } catch {
    return { text: raw.replace(/^["']|["']$/g, '').trim(), confidence: 'medium', noise: false };
  }
}
