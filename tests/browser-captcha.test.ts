import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { matchFastCommand } from '../src/brain/fast-router.js';
import { detectCaptchaFromSnapshot, formatSearchResultsReply } from '../src/servers/browser-captcha.js';
import { verifyToolOutcome } from '../src/brain/verification-engine.js';
import type { JarvisConfig } from '../src/shared/types.js';

const cfg: JarvisConfig = {
  version: '6.0.0',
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
    allowlistedApps: ['chrome', 'notepad'],
    allowedCommandPrefixes: ['Get-Date'],
  },
  voice: { wakeWord: 'jarvis', replyLanguage: 'en', micSensitivity: 'normal', ttsEnabled: true, ttsRate: 1, ttsPitch: 1, continuousConversation: false },
  learning: { trackExperiences: true, autoGenerateRecommendations: true, maxExperienceRecords: 50 },
};

describe('Browser Search Intent Detection & CAPTCHA Pause/Resume', () => {
  it('routes all required Jarvis Google commands to browser MCP tools instead of chat', () => {
    const c1 = matchFastCommand('Jarvis, search Google for Python.', cfg);
    assert.equal(c1?.calls[0].serverId, 'browser');
    assert.equal(c1?.calls[0].toolName, 'browser_search_google');
    assert.equal(c1?.calls[0].args.query, 'Python');

    const c2 = matchFastCommand('Jarvis, search for the latest AI news.', cfg);
    assert.equal(c2?.calls[0].serverId, 'browser');
    assert.equal(c2?.calls[0].toolName, 'browser_search_google');
    assert.equal(c2?.calls[0].args.query, 'the latest AI news');

    const c3 = matchFastCommand('Jarvis, open Google.', cfg);
    assert.equal(c3?.calls[0].serverId, 'browser');
    assert.equal(c3?.calls[0].toolName, 'browser_open_chrome');
    assert.equal(c3?.calls[0].args.url, 'https://www.google.com');

    const c4 = matchFastCommand('Jarvis, search for machine learning courses.', cfg);
    assert.equal(c4?.calls[0].serverId, 'browser');
    assert.equal(c4?.calls[0].toolName, 'browser_search_google');
    assert.equal(c4?.calls[0].args.query, 'machine learning courses');

    const c5 = matchFastCommand('Find the latest AI news.', cfg);
    assert.equal(c5?.calls[0].serverId, 'browser');
    assert.equal(c5?.calls[0].toolName, 'browser_search_google');

    const c6 = matchFastCommand('Open Google and search for machine learning.', cfg);
    assert.equal(c6?.calls[0].serverId, 'browser');
    assert.equal(c6?.calls[0].toolName, 'browser_search_google');
    assert.equal(c6?.calls[0].args.query, 'machine learning');

    // Local file searches must NOT be hijacked as Google searches
    const pdf = matchFastCommand('find my latest pdf', cfg);
    assert.equal(pdf?.calls[0].serverId, 'files');
    assert.equal(pdf?.calls[0].toolName, 'find_latest_files');
  });

  it('detects Google /sorry/, DOM widgets, and anti-bot challenges accurately', () => {
    assert.equal(detectCaptchaFromSnapshot({ url: 'https://www.google.com/sorry/index?continue=x' }).isCaptcha, true);
    assert.equal(detectCaptchaFromSnapshot({ url: 'https://www.google.com/search?q=x', hasCaptchaElement: true }).isCaptcha, true);
    assert.equal(detectCaptchaFromSnapshot({ url: 'https://www.google.com/search?q=x', bodyText: 'Our systems have detected unusual traffic from your computer network.' }).isCaptcha, true);
    assert.equal(detectCaptchaFromSnapshot({ url: 'https://www.google.com/search?q=python', title: 'python - Google Search', bodyText: 'Python.org Learn Python' }).isCaptcha, false);
  });

  it('never marks CAPTCHA-paused or empty searches as verified success', () => {
    const capCheck = verifyToolOutcome(
      'browser',
      'browser_search_google',
      { query: 'Python' },
      JSON.stringify({ status: 'captcha_required', verified: false, pageUrl: 'https://www.google.com/sorry/index', reason: 'Google redirected to /sorry/' }),
      false
    );
    assert.equal(capCheck.verified, false);

    const resumeStillBlocked = verifyToolOutcome(
      'browser',
      'browser_resume_search',
      { query: 'Python' },
      JSON.stringify({ status: 'captcha_required', verified: false, pageUrl: 'https://www.google.com/sorry/index' }),
      false
    );
    assert.equal(resumeStillBlocked.verified, false);

    const resumeVerified = verifyToolOutcome(
      'browser',
      'browser_resume_search',
      { query: 'Python' },
      JSON.stringify({ status: 'completed', verified: true, pageUrl: 'https://www.google.com/search?q=Python', count: 3, results: [{ title: 'Python.org', url: 'https://www.python.org' }] }),
      false
    );
    assert.equal(resumeVerified.verified, true);

    const formatted = formatSearchResultsReply('Python', 'https://www.google.com/search?q=Python', [{ title: 'Welcome to Python.org', url: 'https://www.python.org' }], false);
    assert.ok(formatted.includes('Welcome to Python.org'));
    assert.ok(formatted.includes('https://www.google.com/search?q=Python'));
  });
});
