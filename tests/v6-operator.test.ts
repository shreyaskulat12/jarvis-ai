import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildAppRegistry, matchOpenWindow } from '../src/servers/app-registry.js';
import { buildTaskPlan, verifyToolOutcome } from '../src/brain/verification-engine.js';
import { matchFastCommand } from '../src/brain/fast-router.js';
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
    allowlistedApps: ['chrome', 'notepad', 'vscode'],
    allowedCommandPrefixes: ['Get-Date'],
  },
  voice: { wakeWord: 'jarvis', replyLanguage: 'en', micSensitivity: 'normal', ttsEnabled: true, ttsRate: 1, ttsPitch: 1, continuousConversation: false },
  learning: { trackExperiences: true, autoGenerateRecommendations: true, maxExperienceRecords: 50 },
};

describe('JARVIS V6.0 Autonomous Computer Operator Engine', () => {
  it('builds Universal Application Registry and detects already-running windows', () => {
    const startApps = [
      { Name: 'Google Chrome', AppID: 'Chrome' },
      { Name: 'Antigravity IDE', AppID: 'Google.AntigravityIDE' },
      { Name: 'Notepad', AppID: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App' },
    ];
    const openWindows = [
      { hwnd: '101', pid: 4444, processName: 'chrome', title: 'Google - Google Chrome' },
      { hwnd: '202', pid: 5555, processName: 'explorer', title: 'Program Manager' },
      { hwnd: '303', pid: 6666, processName: 'explorer', title: 'Downloads' },
    ];
    assert.equal(matchOpenWindow(openWindows, 'chrome')?.pid, 4444);
    assert.equal(matchOpenWindow(openWindows, 'explorer')?.title, 'Downloads');
    assert.equal(matchOpenWindow(openWindows, 'notepad'), null);

    const reg = buildAppRegistry(startApps, openWindows);
    const chrome = reg.find((a) => a.id === 'chrome');
    const notepad = reg.find((a) => a.id === 'notepad');
    assert.equal(chrome?.running, true);
    assert.equal(chrome?.pid, 4444);
    assert.equal(notepad?.running, false);
    assert.equal(notepad?.launchMethod, 'appsfolder');
  });

  it('builds structured task plans for simple, moderate, and complex tasks', () => {
    const p1 = buildTaskPlan('Open Chrome');
    assert.equal(p1.complexity, 'simple');
    assert.ok(p1.plannedSteps.length >= 3);

    const p2 = buildTaskPlan('Open Notepad and type Hello Jarvis', ['windows.open_app', 'windows.set_ui_text']);
    assert.equal(p2.complexity, 'moderate');
    assert.deepEqual(p2.plannedSteps, ['windows.open_app', 'windows.set_ui_text', 'Verify actual outcome']);

    const p3 = buildTaskPlan('Create a project and install packages and then run it and finally report');
    assert.equal(p3.complexity, 'complex');
  });

  it('verifies open_app windows, UI text delivery, and downloaded files strictly', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-v6-'));
    const goodFile = path.join(tmp, 'doc.pdf');
    const emptyFile = path.join(tmp, 'empty.pdf');
    fs.writeFileSync(goodFile, 'PDFDATA123');
    fs.writeFileSync(emptyFile, '');

    assert.equal(verifyToolOutcome('windows', 'open_app', { appName: 'notepad' }, JSON.stringify({ status: 'launched', opened: 'notepad', verified: false }), false).verified, false);
    assert.equal(verifyToolOutcome('windows', 'open_app', { appName: 'notepad' }, JSON.stringify({ status: 'launched', opened: 'Notepad', verified: true, windowTitle: 'Untitled - Notepad' }), false).verified, true);
    assert.equal(verifyToolOutcome('windows', 'set_ui_text', {}, JSON.stringify({ verified: true, method: 'uia_value_pattern' }), false).verified, true);
    assert.equal(verifyToolOutcome('browser', 'browser_click_and_download', {}, JSON.stringify({ path: goodFile }), false).verified, true);
    assert.equal(verifyToolOutcome('browser', 'browser_click_and_download', {}, JSON.stringify({ path: emptyFile }), false).verified, false);
    assert.equal(verifyToolOutcome('browser', 'browser_fill_input', {}, JSON.stringify({ verified: false }), false).verified, false);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('routes V6 wake greeting and Notepad+type combo directly', () => {
    const wake = matchFastCommand('Jarvis', cfg);
    assert.ok(wake);
    assert.equal(wake.formatReply([], false), "Yes, Sir. I'm listening. What do you need?");

    const combo = matchFastCommand('Open Notepad and type Hello Jarvis', cfg);
    assert.ok(combo);
    assert.equal(combo.calls.length, 2);
    assert.equal(combo.calls[0].toolName, 'open_app');
    assert.equal(combo.calls[1].toolName, 'set_ui_text');
    assert.equal(combo.calls[1].args.text, 'Hello Jarvis');

    const mk = matchFastCommand('Create a folder called JARVIS-Test on my desktop', cfg);
    assert.ok(mk);
    assert.equal(mk.calls[0].args.folderPath, path.join(os.homedir(), 'Desktop', 'JARVIS-Test'));
  });
});
