import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { matchFastCommand } from '../src/brain/fast-router.js';
import type { JarvisConfig } from '../src/shared/types.js';

const cfg: JarvisConfig = {
  version: '3.0.0',
  assistantName: 'JARVIS',
  userSalutation: 'Sir',
  ai: {
    provider: 'gemini',
    model: 'gpt-4.1',
    availableModels: ['gpt-4.1'],
    apiKeySecretName: 'OPENAI_API_KEY',
    geminiModel: 'gemini-3.1-flash-lite',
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
    allowlistedApps: ['antigravity', 'whatsapp'],
    allowedCommandPrefixes: ['Get-Date'],
  },
  voice: { wakeWord: 'jarvis', replyLanguage: 'hi', ttsEnabled: true, ttsRate: 1, ttsPitch: 1, continuousConversation: false },
  learning: { trackExperiences: true, autoGenerateRecommendations: true, maxExperienceRecords: 50 },
};

describe('Instant Zero-LLM Fast Command Router', () => {
  it('routes greetings instantaneously with zero LLM latency', () => {
    const g1 = matchFastCommand('Hey Jarvis', cfg);
    assert.ok(g1);
    assert.equal(g1.calls.length, 0);
    assert.ok(g1.formatReply([], true).includes('जी सर'));

    const g2 = matchFastCommand('जार्विस', cfg);
    assert.ok(g2);
    assert.equal(g2.calls.length, 0);
  });

  it('routes English and Hindi app launches directly to windows.open_app', () => {
    const r1 = matchFastCommand('open antigravity', cfg);
    assert.equal(r1?.calls[0].toolName, 'open_app');
    assert.equal(r1?.calls[0].args.appName, 'antigravity');
    assert.ok(r1?.formatReply([{ rawText: '{}', isError: false }], true).includes('Antigravity'));

    const r2 = matchFastCommand('व्हाट्सऐप खोलो', cfg);
    assert.equal(r2?.calls[0].toolName, 'open_app');
    assert.equal(r2?.calls[0].args.appName, 'whatsapp');
  });

  it('routes battery, cpu, volume, brightness, theme, settings, and lock laptop', () => {
    assert.equal(matchFastCommand('battery status', cfg)?.calls[0].toolName, 'get_battery_status');
    assert.equal(matchFastCommand('बैटरी कितनी है', cfg)?.calls[0].toolName, 'get_battery_status');
    assert.equal(matchFastCommand('system status', cfg)?.calls[0].toolName, 'get_resource_usage');
    assert.equal(matchFastCommand('mute', cfg)?.calls[0].args.action, 'mute');
    assert.equal(matchFastCommand('volume 45', cfg)?.calls[0].args.level, 45);
    assert.equal(matchFastCommand('ब्राइटनेस 70', cfg)?.calls[0].args.level, 70);
    assert.equal(matchFastCommand('डार्क मोड', cfg)?.calls[0].args.mode, 'dark');
    assert.equal(matchFastCommand('open bluetooth settings', cfg)?.calls[0].args.page, 'bluetooth');
    assert.equal(matchFastCommand('lock my laptop', cfg)?.calls[0].args.action, 'lock');
  });

  it('routes V4 laptop commands: screenshot, disk, python, pdf, folder, youtube, google, windows', () => {
    assert.equal(matchFastCommand('take a screenshot', cfg)?.calls[0].toolName, 'capture_screenshot');
    assert.equal(matchFastCommand('disk space', cfg)?.calls[0].toolName, 'get_disk_usage');
    assert.equal(matchFastCommand('check python version', cfg)?.calls[0].toolName, 'check_toolchain');
    assert.equal(matchFastCommand('find my latest pdf', cfg)?.calls[0].toolName, 'find_latest_files');
    assert.equal(matchFastCommand('open downloads', cfg)?.calls[0].toolName, 'open_file_or_folder');
    assert.equal(matchFastCommand('create folder AI Projects on desktop', cfg)?.calls[0].toolName, 'create_folder');
    assert.equal(matchFastCommand('search youtube for python tutorials', cfg)?.calls[0].toolName, 'browser_search_youtube');
    assert.equal(matchFastCommand('open google and search for python tutorials', cfg)?.calls[0].toolName, 'browser_search_google');
    assert.equal(matchFastCommand('list open windows', cfg)?.calls[0].toolName, 'list_open_windows');
    assert.equal(matchFastCommand('minimize chrome', cfg)?.calls[0].toolName, 'minimize_window');
  });

  it('does NOT hijack compound multi-step commands or conversational queries', () => {
    assert.equal(matchFastCommand('open antigravity and check my desktop files', cfg), null);
    assert.equal(matchFastCommand('open whatsapp and call Gajanan', cfg), null);
    assert.equal(matchFastCommand('what is quantum computing', cfg), null);
  });
});
