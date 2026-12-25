import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { selectRelevantTools } from '../src/brain/tool-selector.js';
import { classifyTaskComplexity, verifyToolOutcome } from '../src/brain/verification-engine.js';
import { matchFastCommand } from '../src/brain/fast-router.js';
import type { JarvisConfig, McpToolDescriptor } from '../src/shared/types.js';

const mkTool = (serverId: string, name: string): McpToolDescriptor => ({
  serverId,
  serverName: serverId,
  name,
  qualifiedName: `${serverId}__${name}`,
  description: `Tool ${name} on ${serverId}`,
  sanitizedDescription: `Tool ${name} on ${serverId}`,
  inputSchema: { type: 'object', properties: {} },
  riskLevel: 'low',
  permitted: true,
  schemaValid: true,
  schemaErrors: [],
  injectionFlags: [],
});

const cfg: JarvisConfig = {
  version: '5.0.0',
  assistantName: 'JARVIS',
  userSalutation: 'Sir',
  ai: {
    provider: 'gemini',
    model: 'gpt-4.1',
    availableModels: ['gpt-4.1'],
    apiKeySecretName: 'OPENAI_API_KEY',
    geminiModel: 'gemini-3.5-flash-lite',
    geminiApiKeySecretName: 'GEMINI_API_KEY',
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
    maxConcurrentToolCalls: 2,
  },
  security: {
    requireApprovalForModerate: false,
    requireApprovalForHigh: true,
    treatToolDescriptionsAsUntrusted: true,
    allowUnregisteredServers: false,
    approvedFileRoots: ['./sandbox'],
    approvedDevRoots: ['./sandbox'],
    allowlistedApps: ['chrome'],
    allowedCommandPrefixes: ['Get-Date'],
  },
  voice: { wakeWord: 'jarvis', replyLanguage: 'hi', micSensitivity: 'normal', ttsEnabled: true, ttsRate: 1, ttsPitch: 1, continuousConversation: false },
  learning: { trackExperiences: true, autoGenerateRecommendations: true, maxExperienceRecords: 50 },
};

describe('JARVIS V5.0 Performance, Selection & Verification Engine', () => {
  it('selects relevant MCP tool subset to cut LLM token overhead', () => {
    const tools: McpToolDescriptor[] = [
      ...Array.from({ length: 25 }, (_, i) => mkTool('windows', `win_${i}`)),
      ...Array.from({ length: 15 }, (_, i) => mkTool('files', `file_${i}`)),
      ...Array.from({ length: 15 }, (_, i) => mkTool('browser', `br_${i}`)),
      ...Array.from({ length: 15 }, (_, i) => mkTool('database', `db_${i}`)),
      ...Array.from({ length: 15 }, (_, i) => mkTool('developer', `dev_${i}`)),
      ...Array.from({ length: 10 }, (_, i) => mkTool('terminal', `term_${i}`)),
      ...Array.from({ length: 5 }, (_, i) => mkTool('screen', `scr_${i}`)),
    ];
    const selected = selectRelevantTools('find my latest pdf on desktop', tools);
    assert.ok(selected.length < tools.length * 0.5);
    assert.ok(selected.some((t) => t.serverId === 'files'));
    assert.ok(!selected.some((t) => t.serverId === 'database'));
  });

  it('classifies task complexity accurately', () => {
    assert.equal(classifyTaskComplexity('Open Chrome'), 'simple');
    assert.equal(classifyTaskComplexity('Open Chrome and search AI news'), 'moderate');
    assert.equal(classifyTaskComplexity('Create a project and install packages and then run tests and finally summarize'), 'complex');
  });

  it('verifies actual outcomes instead of blindly claiming success', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-v5-'));
    const existing = path.join(tmp, 'real.txt');
    fs.writeFileSync(existing, 'hello');

    assert.equal(verifyToolOutcome('files', 'create_file', {}, JSON.stringify({ path: existing }), false).verified, true);
    assert.equal(verifyToolOutcome('files', 'create_file', {}, JSON.stringify({ path: path.join(tmp, 'missing.txt') }), false).verified, false);
    assert.equal(verifyToolOutcome('terminal', 'run_python', {}, JSON.stringify({ exitCode: 1, timedOut: false }), false).verified, false);
    assert.equal(verifyToolOutcome('terminal', 'run_python', {}, JSON.stringify({ exitCode: 0, timedOut: false }), false).verified, true);
    assert.equal(verifyToolOutcome('windows', 'move_mouse', {}, JSON.stringify({ verified: false, errorPx: 42 }), false).verified, false);
    assert.equal(verifyToolOutcome('windows', 'mouse_click', {}, JSON.stringify({ cursorVerified: true, focusChanged: true }), false).verified, true);
    assert.equal(verifyToolOutcome('browser', 'browser_search_google', {}, JSON.stringify({ pageUrl: 'https://google.com/search?q=x', count: 0 }), false).verified, false);
    assert.equal(verifyToolOutcome('browser', 'browser_search_google', {}, JSON.stringify({ pageUrl: 'https://google.com/search?q=x', count: 5 }), false).verified, true);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('routes V5 mouse/UI/browser shortcuts without calling LLM', () => {
    assert.equal(matchFastCommand('scroll down', cfg)?.calls[0].toolName, 'scroll_mouse');
    assert.equal(matchFastCommand('scroll up', cfg)?.calls[0].args.direction, 'up');
    assert.equal(matchFastCommand('go back', cfg)?.calls[0].toolName, 'browser_go_back');
    assert.equal(matchFastCommand('click Search button', cfg)?.calls[0].toolName, 'click_ui_element');
    assert.equal(matchFastCommand('click Search button', cfg)?.calls[0].args.name, 'Search');
    assert.equal(matchFastCommand('open my browser', cfg)?.calls[0].args.appName, 'chrome');
  });
});
