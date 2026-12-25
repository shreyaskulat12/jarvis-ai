import OpenAI from 'openai';
import type {
  JarvisConfig,
  McpServerStatus,
  McpToolDescriptor,
  OrchestrationStep,
} from '../shared/types.js';
import { normalizeSchemaForOpenAI } from '../shared/validation.js';
import type { ToolCallExecutionResult } from '../mcp/host.js';
import { selectRelevantTools } from './tool-selector.js';

export interface BrainToolExecutor {
  getActiveTools(): McpToolDescriptor[];
  getServerStatuses(): McpServerStatus[];
  executeTool(params: {
    serverId: string;
    toolName: string;
    args: Record<string, unknown>;
    taskId: string;
    signal?: AbortSignal;
  }): Promise<ToolCallExecutionResult>;
}

export interface ResponsesApiClientLike {
  responses: {
    create: (params: Record<string, unknown>, options?: { signal?: AbortSignal }) => Promise<{
      id: string;
      output_text?: string;
      output?: Array<Record<string, unknown>>;
    }>;
  };
}

export interface BrainRunResult {
  mode: 'openai-responses' | 'local-offline';
  reply: string;
  serversUsed: string[];
  toolsUsed: string[];
  steps: OrchestrationStep[];
  responseId?: string;
  error?: string;
}

export class OpenAIBrain {
  private previousResponseId: string | null = null;
  private injectedClient: ResponsesApiClientLike | null = null;

  constructor(injectedClient?: ResponsesApiClientLike) {
    if (injectedClient) {
      this.injectedClient = injectedClient;
    }
  }

  resetConversation(): void {
    this.previousResponseId = null;
  }

  private buildFunctionTools(activeTools: McpToolDescriptor[]): Array<Record<string, unknown>> {
    return activeTools.map((tool) => ({
      type: 'function',
      name: tool.qualifiedName,
      description: `[MCP server: ${tool.serverId} | risk: ${tool.riskLevel}] ${tool.sanitizedDescription}`,
      parameters: normalizeSchemaForOpenAI(tool.inputSchema),
      strict: false,
    }));
  }

  private buildDynamicInstructions(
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
        : replyLanguage === 'hinglish'
          ? 'MANDATORY REPLY LANGUAGE: Always reply in natural Hinglish (Hindi written in Roman/Latin script mixed with technical English terms).'
          : replyLanguage === 'en'
            ? 'MANDATORY REPLY LANGUAGE: Always reply in clear, concise English.'
            : 'REPLY LANGUAGE: Match the user’s language naturally (Hindi Devanagari -> Hindi, Hinglish -> Hinglish, English -> English).';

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
    apiKey: string | null;
    executor: BrainToolExecutor;
    signal?: AbortSignal;
    onStep?: (step: OrchestrationStep) => void;
  }): Promise<BrainRunResult> {
    const activeTools = params.executor.getActiveTools();
    const servers = params.executor.getServerStatuses();
    const useOpenAI = Boolean(this.injectedClient || params.apiKey);

    if (!useOpenAI) {
      return this.runLocalOffline(params, activeTools, servers);
    }

    const client: ResponsesApiClientLike =
      this.injectedClient ??
      (new OpenAI({
        apiKey: params.apiKey!,
        timeout: params.config.ai.requestTimeoutMs,
      }) as unknown as ResponsesApiClientLike);

    const instructions = this.buildDynamicInstructions(
      params.systemPrompt,
      servers,
      params.memoryHint ?? '',
      params.config.voice?.replyLanguage ?? 'auto'
    );
    const functionTools = this.buildFunctionTools(selectRelevantTools(params.userMessage, activeTools));
    const toolByQualifiedName = new Map(activeTools.map((t) => [t.qualifiedName, t]));

    // Optionally pass through Responses-native remote MCP tools ONLY when user explicitly opted in
    const remoteMcpTools: Array<Record<string, unknown>> = [];
    if (params.config.ai.enableResponsesRemoteMcpPassThrough) {
      for (const s of servers) {
        if (s.transport === 'streamable_http' && s.enabled && s.trustStatus === 'trusted' && s.endpointLabel.startsWith('https://')) {
          remoteMcpTools.push({
            type: 'mcp',
            server_label: s.id,
            server_url: s.endpointLabel,
            require_approval: s.maxAllowedRisk === 'low' ? 'never' : 'always',
          });
        }
      }
    }

    const serversUsed = new Set<string>();
    const toolsUsed: string[] = [];
    const steps: OrchestrationStep[] = [];
    let currentInput: unknown = params.userMessage;
    let prevId: string | null = this.previousResponseId;
    let finalReply = '';

    for (let iter = 0; iter < params.config.ai.maxToolIterations; iter++) {
      if (params.signal?.aborted) {
        return {
          mode: 'openai-responses',
          reply: 'Task cancelled, Sir.',
          serversUsed: Array.from(serversUsed),
          toolsUsed,
          steps,
          error: 'cancelled',
        };
      }

      const requestBody: Record<string, unknown> = {
        model: params.config.ai.model,
        instructions,
        input: currentInput,
        tools: [...functionTools, ...remoteMcpTools],
      };
      if (prevId) {
        requestBody.previous_response_id = prevId;
      }
      if (!/^o\d/i.test(params.config.ai.model)) {
        requestBody.temperature = params.config.ai.temperature;
      }

      const response = await client.responses.create(requestBody, { signal: params.signal });
      prevId = response.id;
      this.previousResponseId = response.id;

      const outputItems = Array.isArray(response.output) ? response.output : [];
      const functionCalls = outputItems.filter((item) => item && item.type === 'function_call');

      if (functionCalls.length === 0) {
        finalReply =
          response.output_text ||
          outputItems
            .filter((item) => item.type === 'message')
            .flatMap((msg) => (Array.isArray(msg.content) ? msg.content : []))
            .map((c) => (typeof (c as { text?: string }).text === 'string' ? (c as { text: string }).text : ''))
            .join('\n')
            .trim() ||
          'Completed, Sir.';
        break;
      }

      // Partition calls: independent LOW-risk reads may execute in parallel (capped); mutating/high-risk execute sequentially!
      const parsedCalls = functionCalls.map((fc, idx) => {
        const name = String(fc.name ?? '');
        const callId = String(fc.call_id ?? fc.id ?? `call_${iter}_${idx}`);
        let args: Record<string, unknown> = {};
        if (typeof fc.arguments === 'string' && fc.arguments.trim()) {
          try {
            args = JSON.parse(fc.arguments) as Record<string, unknown>;
          } catch {
            args = {};
          }
        } else if (fc.arguments && typeof fc.arguments === 'object') {
          args = fc.arguments as Record<string, unknown>;
        }
        const tool = toolByQualifiedName.get(name);
        return { name, callId, args, tool };
      });

      const parallelBatch = parsedCalls.filter((c) => c.tool?.riskLevel === 'low');
      const sequentialBatch = parsedCalls.filter((c) => c.tool?.riskLevel !== 'low');
      const outputs: Array<{ type: 'function_call_output'; call_id: string; output: string }> = [];

      const runOne = async (
        call: (typeof parsedCalls)[number],
        parallelGroup?: string
      ): Promise<{ type: 'function_call_output'; call_id: string; output: string }> => {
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
          step.error = `Tool "${call.name}" is not available or not connected.`;
          params.onStep?.(step);
          return {
            type: 'function_call_output',
            call_id: call.callId,
            output: `ERROR: Tool "${call.name}" is unavailable. Only call currently connected MCP tools.`,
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
          type: 'function_call_output',
          call_id: call.callId,
          output: execRes.wrappedText,
        };
      };

      // Run low-risk independent reads in parallel chunks
      const concurrency = Math.max(1, params.config.mcp.maxConcurrentToolCalls);
      for (let i = 0; i < parallelBatch.length; i += concurrency) {
        const chunk = parallelBatch.slice(i, i + concurrency);
        const groupName = chunk.length > 1 ? `parallel_${iter}_${i}` : undefined;
        const batchResults = await Promise.all(chunk.map((c) => runOne(c, groupName)));
        outputs.push(...batchResults);
      }

      // Run moderate/high-risk or unknown tool calls strictly sequentially
      for (const call of sequentialBatch) {
        outputs.push(await runOne(call));
      }

      currentInput = outputs;
    }

    if (!finalReply) {
      finalReply = 'Reached the maximum tool iteration limit for this turn, Sir. Please review the executed steps above.';
    }

    return {
      mode: 'openai-responses',
      reply: finalReply,
      serversUsed: Array.from(serversUsed),
      toolsUsed,
      steps,
      responseId: prevId ?? undefined,
    };
  }

  /**
   * Honest local-offline mode when `OPENAI_API_KEY` is not yet stored.
   * Executes real MCP calls for direct recognized intents without fabricating AI answers.
   */
  private async runLocalOffline(
    params: {
      taskId: string;
      userMessage: string;
      executor: BrainToolExecutor;
      signal?: AbortSignal;
      onStep?: (step: OrchestrationStep) => void;
    },
    activeTools: McpToolDescriptor[],
    servers: McpServerStatus[]
  ): Promise<BrainRunResult> {
    const msg = params.userMessage.trim();
    const lower = msg.toLowerCase();
    const replyLang = (params as { config?: JarvisConfig }).config?.voice?.replyLanguage ?? 'auto';
    const isHindi =
      replyLang === 'hi' ||
      (replyLang === 'auto' && /[\u0900-\u097F]/.test(msg));
    const steps: OrchestrationStep[] = [];
    const serversUsed: string[] = [];
    const toolsUsed: string[] = [];

    const runLocalTool = async (serverId: string, toolName: string, args: Record<string, unknown> = {}) => {
      const step: OrchestrationStep = {
        id: `stp_local_${steps.length + 1}`,
        index: steps.length + 1,
        label: `${serverId}.${toolName}`,
        serverId,
        toolName,
        status: 'running',
        startedAt: new Date().toISOString(),
      };
      steps.push(step);
      params.onStep?.(step);
      const res = await params.executor.executeTool({
        serverId,
        toolName,
        args,
        taskId: params.taskId,
        signal: params.signal,
      });
      step.completedAt = new Date().toISOString();
      step.durationMs = res.record.durationMs;
      step.status = res.isError ? 'failed' : 'completed';
      step.summary = res.rawText.slice(0, 140);
      if (res.isError) step.error = res.record.error;
      params.onStep?.(step);
      serversUsed.push(serverId);
      toolsUsed.push(`${serverId}.${toolName}`);
      return res;
    };

    // Detect missing external integrations honestly (English + Hindi + Hinglish)
    if (/\b(email|inbox|gmail|outlook|send mail|mail)\b|ईमेल|मेल|इनबॉक्स/.test(lower)) {
      const emailServer = servers.find((s) => s.id === 'email');
      if (!emailServer || emailServer.state !== 'connected') {
        return {
          mode: 'local-offline',
          reply: isHindi
            ? 'Email MCP Server अभी कनेक्ट या कॉन्फ़िगर नहीं है। आपकी सुरक्षा के लिए मैं ईमेल एक्सेस का दिखावा नहीं करता। कृपया **Security → Secret Vault** में `EMAIL_MCP_TOKEN` जोड़ें और **MCP Engine** में एक विश्वसनीय Email MCP एंडपॉइंट को ट्रस्ट करें।'
            : 'The Email MCP Server is not currently connected or configured. To keep your data safe, I never simulate email access. Please configure a trusted Email MCP endpoint and store `EMAIL_MCP_TOKEN` in **Security → Secret Vault**, then approve trust in **MCP Engine**.',
          serversUsed: [],
          toolsUsed: [],
          steps,
        };
      }
    }

    if (/\b(calendar|meeting|schedule|appointment|reminder)\b|कैलेंडर|मीटिंग|रिमाइंडर|शेड्यूल/.test(lower)) {
      const calServer = servers.find((s) => s.id === 'calendar');
      if (!calServer || calServer.state !== 'connected') {
        return {
          mode: 'local-offline',
          reply: isHindi
            ? 'Calendar MCP Server अभी कनेक्ट या कॉन्फ़िगर नहीं है। कृपया **MCP Engine** में एक विश्वसनीय Calendar MCP एंडपॉइंट और `CALENDAR_MCP_TOKEN` कॉन्फ़िगर करें।'
            : 'The Calendar MCP Server is not currently connected or configured. Please configure a trusted Calendar MCP endpoint and `CALENDAR_MCP_TOKEN` in **MCP Engine** and **Security → Secret Vault**, then approve trust.',
          serversUsed: [],
          toolsUsed: [],
          steps,
        };
      }
    }

    // Explicit direct MCP tool execution syntax: `/call server.tool {"arg": 1}`
    const callMatch = msg.match(/^\/call\s+([a-z0-9_-]+)\.([a-z0-9_-]+)(?:\s+([\s\S]+))?$/i);
    if (callMatch) {
      const [, srv, tool, rawJson] = callMatch;
      let parsedArgs: Record<string, unknown> = {};
      if (rawJson?.trim()) {
        try {
          parsedArgs = JSON.parse(rawJson.trim()) as Record<string, unknown>;
        } catch {
          return {
            mode: 'local-offline',
            reply: `Invalid JSON arguments for /call ${srv}.${tool}.`,
            serversUsed,
            toolsUsed,
            steps,
            error: 'validation_error',
          };
        }
      }
      const res = await runLocalTool(srv, tool, parsedArgs);
      return {
        mode: 'local-offline',
        reply: `[${srv}.${tool}]\n${res.rawText}`,
        serversUsed,
        toolsUsed,
        steps,
        ...(res.isError ? { error: res.record.error } : {}),
      };
    }

    // Natural greetings in English, Hindi & Hinglish
    if (
      /^(?:hello|hi|hey|good morning|good afternoon|good evening|namaste|namaskar|hola|kaise ho|kya haal hai)(?:\s+jarvis)?[\s!.,?]*$/i.test(lower) ||
      /^jarvis[\s!.,?]*$/i.test(lower) ||
      /^(?:नमस्ते|नमस्कार|हेलो|हैलो|कैसे हो|क्या हाल है)(?:\s+(?:जार्विस|jarvis|सर))?[\s!।.,?]*$/i.test(msg) ||
      /^जार्विस[\s!।.,?]*$/.test(msg)
    ) {
      const connectedCount = servers.filter((s) => s.state === 'connected').length;
      return {
        mode: 'local-offline',
        reply: isHindi
          ? `नमस्ते सर, मैं आपकी सेवा में हाज़िर हूँ। इस समय **${connectedCount} MCP सर्वर** कनेक्ट हैं और **${activeTools.length} टूल्स** तैयार हैं।\nआप पूछ सकते हैं: *"सिस्टम स्टेटस"*, *"फाइलें दिखाओ"*, *"डेटाबेस टेबल"*, *"मेमोरी दिखाओ"*, या *"एमसीपी स्टेटस"*।`
          : `At your service, Sir! **${connectedCount} MCP servers** are connected right now with **${activeTools.length} permitted tools** ready.\nTry *"system status"*, *"list files"*, *"list tables"*, *"list memory"*, or *"mcp status"* — in English or Hindi (हिन्दी).`,
        serversUsed: [],
        toolsUsed: [],
        steps,
      };
    }

    // Natural app launcher in local-offline mode (English + Hindi + Hinglish)
    const openEn = msg.match(/^(?:open|launch|start)\s+(.+)$/i);
    const openHi = msg.match(/^(.+?)\s+(?:खोलो|ओपन करो|चालू करो|शुरू करो)$/);
    if (openEn || openHi) {
      const targetApp = (openEn?.[1] ?? openHi?.[1] ?? '').trim().replace(/[.?!।]+$/, '');
      if (targetApp) {
        const res = await runLocalTool('windows', 'open_app', { appName: targetApp });
        return {
          mode: 'local-offline',
          reply: isHindi
            ? `Windows MCP (\`windows.open_app\`): ${res.rawText}`
            : `Windows MCP (\`windows.open_app\`): ${res.rawText}`,
          serversUsed,
          toolsUsed,
          steps,
          ...(res.isError ? { error: res.record.error } : {}),
        };
      }
    }

    if (/\b(cpu|ram|memory usage|resource|system status|system info|battery|laptop)\b|सिस्टम|सीपीयू|रैम|बैटरी|लैपटॉप/.test(lower)) {
      const [sysRes, usageRes, batRes] = await Promise.all([
        runLocalTool('windows', 'get_system_info'),
        runLocalTool('windows', 'get_resource_usage', { topProcesses: 3 }),
        runLocalTool('windows', 'get_battery_status'),
      ]);
      const reply = isHindi
        ? [
            'जी सर, **Windows MCP** से लाइव सिस्टम जानकारी प्राप्त हुई:',
            `• System Info: ${sysRes.rawText.slice(0, 320)}`,
            `• CPU / RAM: ${usageRes.rawText.slice(0, 320)}`,
            `• Battery: ${batRes.rawText.slice(0, 220)}`,
            '',
            '_(लोकल-ऑफ़लाइन मोड सक्रिय है। पूर्ण AI रीज़निंग व हिंदी वॉइस ट्रांसक्रिप्शन के लिए `OPENAI_API_KEY` जोड़ें।)_',
          ].join('\n')
        : [
            'At your service, Sir. Live telemetry retrieved via **Windows MCP**:',
            `• System Info: ${sysRes.rawText.slice(0, 320)}`,
            `• CPU / RAM: ${usageRes.rawText.slice(0, 320)}`,
            `• Battery: ${batRes.rawText.slice(0, 220)}`,
            '',
            '_(Running in local-offline routing mode. Add `OPENAI_API_KEY` in Security → Secret Vault to activate full OpenAI Responses API reasoning & Hindi/English Whisper voice.)_',
          ].join('\n');
      return { mode: 'local-offline', reply, serversUsed: Array.from(new Set(serversUsed)), toolsUsed, steps };
    }

    if (/\b(list files|show files|files in sandbox|directory|files dikhao|file dikhao)\b|फाइल|फ़ाइल|फोल्डर|फ़ोल्डर|डायरेक्टरी/.test(lower)) {
      const res = await runLocalTool('files', 'list_directory', { dirPath: '.' });
      return {
        mode: 'local-offline',
        reply: isHindi
          ? `Files MCP (\`files.list_directory\`) का परिणाम:\n${res.rawText}`
          : `Files MCP (\`files.list_directory\`) returned:\n${res.rawText}`,
        serversUsed,
        toolsUsed,
        steps,
      };
    }

    if (/\b(list tables|database|sqlite|tables|table dikhao)\b|डेटाबेस|डाटाबेस|टेबल|तालिका/.test(lower)) {
      const res = await runLocalTool('database', 'list_tables', {});
      return {
        mode: 'local-offline',
        reply: isHindi
          ? `Database MCP (\`database.list_tables\`) का परिणाम:\n${res.rawText}`
          : `Database MCP (\`database.list_tables\`) returned:\n${res.rawText}`,
        serversUsed,
        toolsUsed,
        steps,
      };
    }

    if (/\b(memories|what do you remember|list memory|preferences|yaad)\b|मेमोरी|याद|पसंद/.test(lower)) {
      const res = await runLocalTool('memory', 'list_memories', { limit: 15 });
      return {
        mode: 'local-offline',
        reply: isHindi
          ? `Memory MCP (\`memory.list_memories\`) का परिणाम:\n${res.rawText}`
          : `Memory MCP (\`memory.list_memories\`) returned:\n${res.rawText}`,
        serversUsed,
        toolsUsed,
        steps,
      };
    }

    if (/\b(mcp status|connected servers|tools available|server status)\b|एमसीपी|सर्वर|कनेक्ट/.test(lower)) {
      const lines = servers.map(
        (s) => `• **${s.id}** (${s.transport}) — \`${s.state}\` | trust: \`${s.trustStatus}\` | ${s.permittedToolCount}/${s.toolCount} tools`
      );
      return {
        mode: 'local-offline',
        reply: isHindi
          ? `सक्रिय MCP इकोसिस्टम (${servers.filter((s) => s.state === 'connected').length} कनेक्टेड सर्वर, ${activeTools.length} टूल्स):\n${lines.join('\n')}`
          : `Active MCP Ecosystem (${activeTools.length} permitted tools across ${servers.filter((s) => s.state === 'connected').length} connected servers):\n${lines.join('\n')}`,
        serversUsed: [],
        toolsUsed: [],
        steps,
      };
    }

    const connectedCount = servers.filter((s) => s.state === 'connected').length;
    return {
      mode: 'local-offline',
      reply: isHindi
        ? [
            `JARVIS V3.0 **लोकल-ऑफ़लाइन मोड** में ऑनलाइन है (${connectedCount} MCP सर्वर कनेक्टेड, ${activeTools.length} टूल्स उपलब्ध)।`,
            'पूर्ण हिंदी/अंग्रेज़ी AI बातचीत और इलेक्ट्रॉन में सटीक **Whisper वॉइस ट्रांसक्रिप्शन** चालू करने के लिए **Security → Secret Vault** में `OPENAI_API_KEY` जोड़ें।',
            '',
            'अभी आप ये कमांड चला सकते हैं:',
            '• *"सिस्टम स्टेटस"* / *"सीपीयू"* / *"बैटरी"* → Windows MCP',
            '• *"फाइलें दिखाओ"* → Files MCP',
            '• *"डेटाबेस टेबल"* → Database MCP',
            '• *"मेमोरी दिखाओ"* → Memory MCP',
            '• *"एमसीपी स्टेटस"* → लाइव MCP स्थिति',
            '• `/call <server>.<tool> {json}` → सीधा MCP टूल कॉल',
          ].join('\n')
        : [
            `JARVIS V3.0 is online in **local-offline mode** (${connectedCount} MCP servers connected, ${activeTools.length} permitted tools discovered).`,
            'To enable autonomous multi-step planning and **Hindi + English voice transcription** inside Electron, store your `OPENAI_API_KEY` in **Security → Secret Vault** (backed by Windows Credential Manager).',
            '',
            'You can already run direct real MCP commands right now:',
            '• *"system status"* / *"cpu"* / *"battery"* (or *"सिस्टम स्टेटस"*, *"बैटरी"*) → Windows MCP',
            '• *"list files"* (or *"फाइलें दिखाओ"*) → Files MCP',
            '• *"list tables"* (or *"डेटाबेस टेबल"*) → Database MCP',
            '• *"list memory"* (or *"मेमोरी दिखाओ"*) → Memory MCP',
            '• *"mcp status"* (or *"एमसीपी स्टेटस"*) → Live MCP Engine snapshot',
            '• `/call <server>.<tool> {json}` → Direct guarded MCP tool invocation',
          ].join('\n'),
      serversUsed: [],
      toolsUsed: [],
      steps,
    };
  }
}
