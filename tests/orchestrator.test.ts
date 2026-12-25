import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { OpenAIBrain, type BrainToolExecutor, type ResponsesApiClientLike } from '../src/brain/openai-brain.js';
import { GeminiBrain, type GeminiClientLike } from '../src/brain/gemini-brain.js';
import type { JarvisConfig, McpServerStatus, McpToolDescriptor } from '../src/shared/types.js';
import { wrapUntrustedToolOutput } from '../src/shared/validation.js';

const mockConfig: JarvisConfig = {
  version: '3.0.0',
  assistantName: 'JARVIS',
  userSalutation: 'Sir',
  ai: {
    provider: 'openai-responses',
    model: 'gpt-4.1',
    availableModels: ['gpt-4.1'],
    apiKeySecretName: 'OPENAI_API_KEY',
    temperature: 0.2,
    maxToolIterations: 5,
    requestTimeoutMs: 10000,
    enableResponsesRemoteMcpPassThrough: false,
  },
  mcp: {
    autoConnectOnStartup: true,
    connectTimeoutMs: 10000,
    toolCallTimeoutMs: 10000,
    healthCheckIntervalMs: 30000,
    networkCheckIntervalMs: 30000,
    reconnect: { enabled: true, initialDelayMs: 1000, maxDelayMs: 10000, backoffMultiplier: 2, jitterRatio: 0, maxRetries: 3 },
    maxConcurrentToolCalls: 3,
  },
  security: {
    requireApprovalForModerate: false,
    requireApprovalForHigh: true,
    treatToolDescriptionsAsUntrusted: true,
    allowUnregisteredServers: false,
    approvedFileRoots: ['./sandbox'],
    approvedDevRoots: ['./sandbox'],
    allowlistedApps: ['notepad'],
    allowedCommandPrefixes: ['Get-Date'],
  },
  voice: { wakeWord: 'jarvis', ttsEnabled: false, ttsRate: 1, ttsPitch: 1, continuousConversation: false },
  learning: { trackExperiences: true, autoGenerateRecommendations: true, maxExperienceRecords: 50 },
};

describe('OpenAI Responses API Brain & Multi-Step Orchestration', () => {
  it('chains previous_response_id, passes instructions every turn, and executes parallel low-risk reads', async () => {
    const capturedRequests: Array<Record<string, unknown>> = [];
    const executedOrder: string[] = [];

    const mockClient: ResponsesApiClientLike = {
      responses: {
        async create(params) {
          capturedRequests.push(params);
          if (capturedRequests.length === 1) {
            return {
              id: 'resp_turn_1',
              output: [
                { type: 'function_call', call_id: 'c1', name: 'windows__get_system_info', arguments: '{}' },
                { type: 'function_call', call_id: 'c2', name: 'windows__get_battery_status', arguments: '{}' },
              ],
            };
          }
          return {
            id: 'resp_turn_2',
            output_text: 'System and battery telemetry verified, Sir.',
          };
        },
      },
    };

    const tools: McpToolDescriptor[] = [
      {
        serverId: 'windows',
        serverName: 'Windows',
        name: 'get_system_info',
        qualifiedName: 'windows__get_system_info',
        description: 'System info',
        sanitizedDescription: 'System info',
        inputSchema: { type: 'object', properties: {} },
        riskLevel: 'low',
        permitted: true,
        schemaValid: true,
        schemaErrors: [],
        injectionFlags: [],
      },
      {
        serverId: 'windows',
        serverName: 'Windows',
        name: 'get_battery_status',
        qualifiedName: 'windows__get_battery_status',
        description: 'Battery info',
        sanitizedDescription: 'Battery info',
        inputSchema: { type: 'object', properties: {} },
        riskLevel: 'low',
        permitted: true,
        schemaValid: true,
        schemaErrors: [],
        injectionFlags: [],
      },
    ];

    const servers: McpServerStatus[] = [
      {
        id: 'windows',
        name: 'Windows',
        description: 'Win',
        category: 'windows',
        transport: 'stdio',
        endpointLabel: 'node windows',
        builtIn: true,
        enabled: true,
        trustStatus: 'trusted',
        permissionLevel: 'standard',
        maxAllowedRisk: 'high',
        state: 'connected',
        authStatus: 'not_required',
        authConfig: { type: 'none', required: false },
        lastConnectedAt: null,
        lastHealthCheckAt: null,
        lastError: null,
        lastErrorCategory: null,
        reconnectAttempts: 0,
        maxReconnectAttempts: 5,
        nextReconnectAt: null,
        autoReconnect: true,
        toolCount: 2,
        permittedToolCount: 2,
        resourceCount: 0,
        promptCount: 0,
        latencyMs: 5,
        tools,
        resources: [],
        prompts: [],
        recentToolDiff: null,
      },
    ];

    const executor: BrainToolExecutor = {
      getActiveTools: () => tools,
      getServerStatuses: () => servers,
      async executeTool(p) {
        executedOrder.push(p.toolName);
        return {
          record: {
            id: 'r1',
            timestamp: new Date().toISOString(),
            taskId: p.taskId,
            serverId: p.serverId,
            serverName: 'Windows',
            toolName: p.toolName,
            qualifiedName: `${p.serverId}__${p.toolName}`,
            riskLevel: 'low',
            argsPreview: {},
            success: true,
            durationMs: 12,
            verified: true,
          },
          rawText: '{"ok":true}',
          wrappedText: wrapUntrustedToolOutput(p.serverId, p.toolName, '{"ok":true}'),
          isError: false,
        };
      },
    };

    const brain = new OpenAIBrain(mockClient);
    const result = await brain.run({
      taskId: 'tsk_test',
      userMessage: 'Check system info and battery',
      systemPrompt: 'Base prompt',
      config: mockConfig,
      apiKey: 'mock-key',
      executor,
    });

    assert.equal(result.mode, 'openai-responses');
    assert.equal(result.reply, 'System and battery telemetry verified, Sir.');
    assert.equal(capturedRequests.length, 2);
    assert.equal(capturedRequests[1].previous_response_id, 'resp_turn_1');
    assert.ok(String(capturedRequests[1].instructions).includes('Base prompt'));
    assert.equal(executedOrder.length, 2);
    assert.ok(result.steps.every((s) => Boolean(s.parallelGroup)));
  });

  it('honestly reports unconfigured Email MCP in local-offline mode without fabricating access', async () => {
    const brain = new OpenAIBrain();
    const res = await brain.run({
      taskId: 'tsk_offline',
      userMessage: 'Read my latest email inbox',
      systemPrompt: 'Base',
      config: mockConfig,
      apiKey: null,
      executor: {
        getActiveTools: () => [],
        getServerStatuses: () => [],
        async executeTool() {
          throw new Error('should not execute');
        },
      },
    });
    assert.equal(res.mode, 'local-offline');
    assert.ok(res.reply.toLowerCase().includes('email mcp server is not currently connected'));
  });

  it('handles English and Hindi greetings and Hindi missing-server responses in local-offline mode', async () => {
    const brain = new OpenAIBrain();
    const emptyExec = {
      getActiveTools: () => [],
      getServerStatuses: () => [],
      async executeTool() {
        throw new Error('should not execute');
      },
    };
    const helloEn = await brain.run({
      taskId: 'tsk_hi_en',
      userMessage: 'Hello jarvis',
      systemPrompt: 'Base',
      config: mockConfig,
      apiKey: null,
      executor: emptyExec,
    });
    assert.ok(helloEn.reply.includes('At your service, Sir!'));

    const helloHi = await brain.run({
      taskId: 'tsk_hi_hi',
      userMessage: 'नमस्ते जार्विस',
      systemPrompt: 'Base',
      config: mockConfig,
      apiKey: null,
      executor: emptyExec,
    });
    assert.ok(helloHi.reply.includes('नमस्ते सर'));

    const emailHi = await brain.run({
      taskId: 'tsk_email_hi',
      userMessage: 'मेरा ईमेल चेक करो',
      systemPrompt: 'Base',
      config: mockConfig,
      apiKey: null,
      executor: emptyExec,
    });
    assert.ok(emailHi.reply.includes('Email MCP Server'));
    assert.ok(emailHi.reply.includes('कनेक्ट'));
  });

  it('orchestrates Gemini function calls with parallel low-risk execution and systemInstruction', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const mockGemini: GeminiClientLike = {
      models: {
        async generateContent(params) {
          calls.push(params);
          if (calls.length === 1) {
            return {
              functionCalls: [
                { id: 'gc1', name: 'windows__get_system_info', args: {} },
                { id: 'gc2', name: 'windows__get_battery_status', args: {} },
              ],
            };
          }
          return { text: 'सिस्टम और बैटरी की जानकारी तैयार है, सर।' };
        },
      },
    };
    const tools: McpToolDescriptor[] = [
      {
        serverId: 'windows',
        serverName: 'Windows',
        name: 'get_system_info',
        qualifiedName: 'windows__get_system_info',
        description: 'System info',
        sanitizedDescription: 'System info',
        inputSchema: { type: 'object', properties: {} },
        riskLevel: 'low',
        permitted: true,
        schemaValid: true,
        schemaErrors: [],
        injectionFlags: [],
      },
      {
        serverId: 'windows',
        serverName: 'Windows',
        name: 'get_battery_status',
        qualifiedName: 'windows__get_battery_status',
        description: 'Battery info',
        sanitizedDescription: 'Battery info',
        inputSchema: { type: 'object', properties: {} },
        riskLevel: 'low',
        permitted: true,
        schemaValid: true,
        schemaErrors: [],
        injectionFlags: [],
      },
    ];
    const brain = new GeminiBrain(mockGemini);
    const res = await brain.run({
      taskId: 'tsk_gem',
      userMessage: 'सिस्टम और बैटरी बताओ',
      systemPrompt: 'Bilingual JARVIS prompt',
      config: { ...mockConfig, ai: { ...mockConfig.ai, provider: 'gemini', geminiModel: 'gemini-3.5-flash-lite' } },
      apiKey: 'mock-gemini-key',
      executor: {
        getActiveTools: () => tools,
        getServerStatuses: () => [],
        async executeTool(p) {
          return {
            record: {
              id: 'r',
              timestamp: new Date().toISOString(),
              taskId: p.taskId,
              serverId: p.serverId,
              serverName: 'Windows',
              toolName: p.toolName,
              qualifiedName: `${p.serverId}__${p.toolName}`,
              riskLevel: 'low',
              argsPreview: {},
              success: true,
              durationMs: 10,
              verified: true,
            },
            rawText: '{"ok":true}',
            wrappedText: wrapUntrustedToolOutput(p.serverId, p.toolName, '{"ok":true}'),
            isError: false,
          };
        },
      },
    });
    assert.equal(res.mode, 'gemini');
    assert.ok(res.reply.includes('सिस्टम'));
    assert.equal(res.toolsUsed.length, 2);
    assert.equal(calls.length, 2);
    assert.ok(String((calls[0].config as Record<string, unknown>).systemInstruction).includes('Bilingual JARVIS prompt'));
  });

  it('forces Hindi replies when replyLanguage is set to hi even on English input', async () => {
    const captured: Array<Record<string, unknown>> = [];
    const mockGemini: GeminiClientLike = {
      models: {
        async generateContent(params) {
          captured.push(params);
          return { text: 'नमस्ते सर।' };
        },
      },
    };
    const hiConfig: JarvisConfig = {
      ...mockConfig,
      ai: { ...mockConfig.ai, provider: 'gemini', geminiModel: 'gemini-3.5-flash-lite' },
      voice: { ...mockConfig.voice, replyLanguage: 'hi' },
    };
    const gemBrain = new GeminiBrain(mockGemini);
    await gemBrain.run({
      taskId: 'tsk_force_hi',
      userMessage: 'Hello Jarvis',
      systemPrompt: 'Base',
      config: hiConfig,
      apiKey: 'mock-key',
      executor: {
        getActiveTools: () => [],
        getServerStatuses: () => [],
        async executeTool() {
          throw new Error('unexpected');
        },
      },
    });
    assert.ok(String((captured[0].config as Record<string, unknown>).systemInstruction).includes('MANDATORY REPLY LANGUAGE: Always reply in clear, natural Hindi'));

    const offlineBrain = new OpenAIBrain();
    const offlineHi = await offlineBrain.run({
      taskId: 'tsk_off_hi',
      userMessage: 'Hello Jarvis',
      systemPrompt: 'Base',
      config: hiConfig,
      apiKey: null,
      executor: {
        getActiveTools: () => [],
        getServerStatuses: () => [],
        async executeTool() {
          throw new Error('unexpected');
        },
      },
    });
    assert.ok(offlineHi.reply.includes('नमस्ते सर'));
  });
});
