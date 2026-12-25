import fs from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, session, shell } from 'electron';
import OpenAI, { toFile } from 'openai';
import { JarvisRuntime } from '../brain/jarvis-runtime.js';
import { transcribeAudioWithGemini } from '../brain/gemini-brain.js';
import { NeuralTtsEngine } from '../brain/neural-tts.js';
import { validateApiSecret } from '../security/key-validator.js';
import { checkForUpdates, isTrustedReleaseUrl } from '../security/update-checker.js';

// Allow AudioContext and wake-word mic listening immediately on launch with zero clicks required
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
import type { AddServerInput } from '../mcp/registry.js';
import type { JarvisConfig, McpServerConfig } from '../shared/types.js';

let mainWindow: BrowserWindow | null = null;
let runtime: JarvisRuntime | null = null;
let pushTimer: NodeJS.Timeout | null = null;
const neuralTts = new NeuralTtsEngine();

// Set explicit writable Windows user-data directory for packaged installs (%APPDATA%\JARVIS AI)
if (app.isPackaged) {
  app.setName('JARVIS AI');
  process.env.JARVIS_USER_DATA = app.getPath('userData');
}

function appendAppLog(level: 'INFO' | 'WARN' | 'ERROR', message: string): void {
  try {
    const baseDir = runtime?.paths.dataDir ?? path.join(app.getPath('userData'), 'data');
    fs.mkdirSync(baseDir, { recursive: true });
    const logPath = path.join(baseDir, 'app.log');
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] [${level}] ${message}\n`, 'utf8');
  } catch {
    // avoid recursive failure during crash logging
  }
}

process.on('uncaughtException', (err) => {
  appendAppLog('ERROR', `uncaughtException: ${err.stack || err.message}`);
});
process.on('unhandledRejection', (reason) => {
  appendAppLog('ERROR', `unhandledRejection: ${reason instanceof Error ? reason.stack || reason.message : String(reason)}`);
});

// Single-instance lock prevents duplicate windows on double-click or Windows login startup
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

function scheduleSnapshotPush(): void {
  if (!mainWindow || mainWindow.isDestroyed() || !runtime) return;
  if (pushTimer) return;
  pushTimer = setTimeout(async () => {
    pushTimer = null;
    if (!mainWindow || mainWindow.isDestroyed() || !runtime) return;
    try {
      const snap = await runtime.getSnapshot();
      mainWindow.webContents.send('jarvis:snapshot', snap);
    } catch {
      // ignore transient close errors
    }
  }, 120);
}

function registerIpcHandlers(rt: JarvisRuntime): void {
  ipcMain.handle('jarvis:get-snapshot', () => rt.getSnapshot());
  ipcMain.handle('jarvis:send-message', (_e, message: string) => rt.orchestrator.handleUserMessage(String(message ?? '')));
  ipcMain.handle('jarvis:cancel-task', () => rt.orchestrator.cancelActiveTask('Cancelled from desktop HUD'));
  ipcMain.handle('jarvis:pause-task', () => rt.orchestrator.pauseActiveTask());
  ipcMain.handle('jarvis:resume-task', () => rt.orchestrator.resumeActiveTask());
  ipcMain.handle('jarvis:resume-captcha', (_e, waitSeconds = 0) =>
    rt.orchestrator.resumePendingCaptcha(Math.max(0, Math.min(180, Number(waitSeconds) || 0)))
  );
  ipcMain.handle('jarvis:dismiss-captcha', () => rt.orchestrator.dismissPendingCaptcha());
  ipcMain.handle('window:minimize', () => { mainWindow?.minimize(); return true; });
  ipcMain.handle('window:toggle-maximize', () => {
    if (!mainWindow) return false;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
    return mainWindow.isMaximized();
  });
  ipcMain.handle('window:close', () => { mainWindow?.close(); return true; });
  ipcMain.handle('system:get-autostart', () => ({ openAtLogin: app.getLoginItemSettings({ args: ['--autostart'] }).openAtLogin }));
  ipcMain.handle('system:set-autostart', (_e, enabled: boolean) => {
    app.setLoginItemSettings({
      openAtLogin: Boolean(enabled),
      args: ['--autostart'],
    });
    const status = app.getLoginItemSettings({ args: ['--autostart'] }).openAtLogin;
    appendAppLog('INFO', `Windows auto-startup set to ${status}`);
    return { openAtLogin: status };
  });
  ipcMain.handle('jarvis:reset-conversation', () => {
    rt.orchestrator.resetConversation();
    rt.saveConversations([]);
    return true;
  });
  ipcMain.handle('jarvis:get-conversations', () => rt.getConversations());
  ipcMain.handle('jarvis:save-conversations', (_e, messages) => rt.saveConversations(messages));
  ipcMain.handle(
    'jarvis:call-tool',
    (_e, payload: { serverId: string; toolName: string; args: Record<string, unknown> }) =>
      rt.host.executeTool({
        serverId: payload.serverId,
        toolName: payload.toolName,
        args: payload.args ?? {},
      })
  );

  // MCP Engine
  ipcMain.handle('mcp:enable', (_e, id: string) => rt.host.enableServer(id));
  ipcMain.handle('mcp:disable', (_e, id: string) => rt.host.disableServer(id));
  ipcMain.handle('mcp:reconnect', (_e, id: string) => rt.host.reconnectServer(id));
  ipcMain.handle('mcp:disconnect', (_e, id: string) => rt.host.disconnectServer(id));
  ipcMain.handle('mcp:refresh-tools', (_e, id: string) => rt.host.connections.refreshCapabilities(id));
  ipcMain.handle('mcp:add', (_e, input: AddServerInput) => rt.registerServerWithCheck(input));
  ipcMain.handle('mcp:remove', (_e, id: string) => rt.host.removeServer(id));
  ipcMain.handle('mcp:inspect-trust', (_e, id: string) => rt.host.inspectTrust(id));
  ipcMain.handle('mcp:approve-trust', (_e, p: { serverId: string; enableNow: boolean }) =>
    rt.host.approveTrustAndEnable(p.serverId, p.enableNow)
  );
  ipcMain.handle(
    'mcp:update-permissions',
    (
      _e,
      p: {
        serverId: string;
        permissionLevel: McpServerConfig['permissionLevel'];
        maxAllowedRisk: McpServerConfig['maxAllowedRisk'];
        allowedTools: string[];
        deniedTools: string[];
      }
    ) =>
      rt.host.updatePermissions(p.serverId, {
        permissionLevel: p.permissionLevel,
        maxAllowedRisk: p.maxAllowedRisk,
        allowedTools: p.allowedTools,
        deniedTools: p.deniedTools,
      })
  );

  // Security & Secret Vault
  ipcMain.handle('security:resolve-approval', (_e, p: { approvalId: string; approved: boolean }) =>
    rt.permissionManager.resolveApproval(p.approvalId, Boolean(p.approved), 'desktop-user')
  );
  ipcMain.handle('security:emergency-stop', (_e, reason?: string) => {
    rt.permissionManager.triggerEmergencyStop(reason || 'Desktop Emergency Stop');
    return true;
  });
  ipcMain.handle('security:reset-emergency-stop', () => {
    rt.permissionManager.resetEmergencyStop();
    return true;
  });
  ipcMain.handle('security:set-secret', async (_e, p: { name: string; value: string }) => {
    const status = await rt.secretStore.setSecret(p.name, p.value);
    rt.auditLog.append({
      event: 'secret_updated',
      actor: 'user',
      severity: 'warning',
      details: { secretName: status.name, source: status.source },
    });
    scheduleSnapshotPush();
    return status;
  });
  ipcMain.handle('security:delete-secret', async (_e, name: string) => {
    await rt.secretStore.deleteSecret(name);
    rt.auditLog.append({
      event: 'secret_deleted',
      actor: 'user',
      severity: 'warning',
      details: { secretName: name },
    });
    scheduleSnapshotPush();
    return true;
  });
  ipcMain.handle('security:validate-secret', async (_e, name: string) => {
    const val = await rt.secretStore.getSecret(String(name ?? ''));
    if (!val) {
      return { ok: false, secretName: String(name ?? ''), provider: 'generic', detail: 'Secret is not configured yet.' };
    }
    return validateApiSecret(String(name ?? ''), val);
  });
  ipcMain.handle('updates:check', async () => {
    const cfg = rt.getConfig();
    return checkForUpdates(cfg.version, cfg.updates?.githubRepo ?? '');
  });
  ipcMain.handle('updates:open-release', async (_e, url: string) => {
    if (!isTrustedReleaseUrl(String(url ?? ''))) {
      throw new Error('Blocked untrusted update URL. Only HTTPS GitHub release URLs are permitted.');
    }
    await shell.openExternal(String(url));
    return true;
  });
  ipcMain.handle('security:get-audit-log', (_e, limit: number) => ({
    entries: rt.auditLog.readRecent(limit || 120),
    integrity: rt.auditLog.verifyIntegrity(),
  }));

  // Config & Network
  ipcMain.handle('config:update', (_e, patch: Partial<JarvisConfig>) => rt.updateConfig(patch));
  ipcMain.handle('system:network-status', (_e, online: boolean) => {
    rt.host.connections.setNetworkOnline(Boolean(online));
    return true;
  });

  // Bilingual Hindi + English Audio Transcription (Gemini multimodal or OpenAI Whisper)
  ipcMain.handle(
    'voice:transcribe',
    async (
      _e,
      payload: { audioBytes: ArrayBuffer | Uint8Array; mimeType?: string; language?: string }
    ) => {
      const cfg = rt.getConfig();
      const geminiKey = await rt.secretStore.getSecret(cfg.ai.geminiApiKeySecretName || 'GEMINI_API_KEY');
      const openaiKey = await rt.secretStore.getSecret(cfg.ai.apiKeySecretName);
      if (!geminiKey && !openaiKey) {
        return {
          ok: false,
          error: 'missing_api_key',
          message:
            'Add GEMINI_API_KEY or OPENAI_API_KEY in Security → Secret Vault to enable Hindi & English voice transcription inside Electron.',
        };
      }
      try {
        const bytes =
          payload.audioBytes instanceof Uint8Array
            ? payload.audioBytes
            : new Uint8Array(payload.audioBytes);
        if (!bytes || bytes.byteLength < 200) {
          return { ok: false, error: 'empty_audio', message: 'Recording was too short or empty.' };
        }
        const mimeType = payload.mimeType || 'audio/webm';
        const lang = payload.language || cfg.voice.language || 'auto';

        // Prefer Gemini multimodal transcription when GEMINI_API_KEY is configured
        if (geminiKey && (cfg.ai.provider !== 'openai-responses' || !openaiKey)) {
          const result = await transcribeAudioWithGemini({
            apiKey: geminiKey,
            model: cfg.ai.geminiModel || 'gemini-3.5-flash-lite',
            audioBytes: bytes,
            mimeType,
            language: lang,
          });
          return {
            ok: true,
            text: result.text,
            confidence: result.confidence,
            noise: result.noise,
            provider: 'gemini',
          };
        }

        const ext = mimeType.includes('wav')
          ? 'wav'
          : mimeType.includes('ogg')
            ? 'ogg'
            : mimeType.includes('mp4')
              ? 'mp4'
              : 'webm';
        const file = await toFile(Buffer.from(bytes), `jarvis-voice.${ext}`, { type: mimeType });
        const client = new OpenAI({ apiKey: openaiKey!, timeout: 30000 });
        const langCode = lang.startsWith('hi') ? 'hi' : lang.startsWith('mr') ? 'mr' : lang.startsWith('en') ? 'en' : undefined;
        const model = cfg.voice.transcriptionModel || 'gpt-4o-mini-transcribe';
        const result = await client.audio.transcriptions.create({
          model,
          file,
          prompt:
            'JARVIS, जार्विस, English, Hindi, हिन्दी, Marathi, मराठी, Hinglish, Windows, MCP, Chrome, Antigravity, battery, files',
          ...(langCode ? { language: langCode } : {}),
        });
        const text = (result.text ?? '').trim();
        return { ok: true, text, confidence: 'high', noise: !text, provider: 'openai' };
      } catch (err) {
        return {
          ok: false,
          error: 'transcription_failed',
          message: err instanceof Error ? err.message : String(err),
        };
      }
    }
  );

  ipcMain.handle('system:open-mic-settings', async () => {
    if (process.platform === 'win32') {
      await shell.openExternal('ms-settings:privacy-microphone');
      return true;
    }
    return false;
  });

  ipcMain.handle('system:open-language-settings', async () => {
    if (process.platform === 'win32') {
      await shell.openExternal('ms-settings:regionlanguage');
      return true;
    }
    return false;
  });

  // Human-like Neural TTS primary (free Microsoft Edge Neural voices: Hindi/Marathi/British JARVIS/Indian EN),
  // with OpenAI gpt-4o-mini-tts fallback when OPENAI_API_KEY is configured.
  ipcMain.handle('voice:tts', async (_e, payload: { text: string; language?: string; voice?: string }) => {
    const cfg = rt.getConfig();
    const text = String(payload.text || '').slice(0, 600);
    const language = payload.language || cfg.voice.replyLanguage || 'auto';
    const voice = payload.voice || cfg.voice.ttsVoice || 'auto';

    // 1. Primary: Human-like Microsoft Edge Neural voices (zero API key required)
    try {
      const neural = await neuralTts.synthesize({ text, language, voice });
      return {
        ok: true,
        audioBase64: neural.audioBase64,
        mimeType: neural.mimeType,
        provider: 'edge-neural',
        voice: neural.voice,
        cached: neural.cached,
      };
    } catch (edgeErr) {
      // 2. Secondary fallback: OpenAI gpt-4o-mini-tts if key is configured
      const openaiKey = await rt.secretStore.getSecret(cfg.ai.apiKeySecretName);
      if (openaiKey) {
        try {
          const client = new OpenAI({ apiKey: openaiKey, timeout: 20000 });
          const speech = await client.audio.speech.create({
            model: 'gpt-4o-mini-tts',
            voice: 'ash',
            input: text,
          });
          const buf = Buffer.from(await speech.arrayBuffer());
          return {
            ok: true,
            audioBase64: buf.toString('base64'),
            mimeType: 'audio/mpeg',
            provider: 'openai',
            voice: 'ash',
          };
        } catch (err) {
          return {
            ok: false,
            reason: 'tts_failed',
            message: err instanceof Error ? err.message : String(err),
          };
        }
      }
      return {
        ok: false,
        reason: 'edge_tts_failed',
        message: edgeErr instanceof Error ? edgeErr.message : String(edgeErr),
      };
    }
  });

  // Experience Learning & Controlled Self-Improvement
  ipcMain.handle(
    'learning:submit-feedback',
    (_e, p: { experienceId: string; rating: 'positive' | 'negative' | 'correction'; comment: string }) => {
      const res = rt.experienceEngine.submitFeedback(p.experienceId, p.rating, p.comment);
      rt.experienceEngine.analyzeAndGenerateRecommendations(rt.host.getStatuses());
      scheduleSnapshotPush();
      return res;
    }
  );
  ipcMain.handle('learning:refresh-recommendations', () => {
    const recs = rt.experienceEngine.analyzeAndGenerateRecommendations(rt.host.getStatuses());
    scheduleSnapshotPush();
    return recs;
  });
  ipcMain.handle('improve:get-prompt-content', (_e, version: string) => rt.promptManager.getPromptContent(version));
  ipcMain.handle('improve:activate-prompt', (_e, version: string) => {
    const meta = rt.promptManager.activateVersion(version);
    rt.auditLog.append({
      event: 'prompt_version_activated',
      actor: 'user',
      severity: 'warning',
      details: { version: meta.version },
    });
    scheduleSnapshotPush();
    return meta;
  });
  ipcMain.handle(
    'improve:propose-prompt',
    (_e, p: { title: string; description: string; newPromptContent: string }) => {
      const prop = rt.selfImprovement.proposePromptUpdate(p);
      scheduleSnapshotPush();
      return prop;
    }
  );
  ipcMain.handle('improve:generate-scaffold', (_e, p: { serverId: string; serverName: string }) => {
    const prop = rt.selfImprovement.generateCustomMcpScaffold(p.serverId, p.serverName);
    scheduleSnapshotPush();
    return prop;
  });
  ipcMain.handle('improve:sandbox-test', async (_e, proposalId: string) => {
    const prop = await rt.selfImprovement.runSandboxTest(proposalId);
    scheduleSnapshotPush();
    return prop;
  });
  ipcMain.handle('improve:approve-proposal', (_e, proposalId: string) => {
    const res = rt.selfImprovement.approveProposal(proposalId);
    scheduleSnapshotPush();
    return res;
  });
  ipcMain.handle('improve:reject-proposal', (_e, proposalId: string) => {
    const prop = rt.selfImprovement.rejectProposal(proposalId);
    scheduleSnapshotPush();
    return prop;
  });
}

async function createWindow(): Promise<void> {
  const dataRoot = app.isPackaged ? app.getPath('userData') : undefined;
  runtime = new JarvisRuntime(dataRoot ? { dataRoot } : {});
  appendAppLog('INFO', `Starting JARVIS AI v${runtime.getConfig().version} (packaged=${app.isPackaged}, root=${runtime.paths.root}, dataRoot=${runtime.paths.dataRoot})`);
  registerIpcHandlers(runtime);

  runtime.on('state_changed', scheduleSnapshotPush);
  runtime.on('telemetry', scheduleSnapshotPush);
  runtime.on('log', scheduleSnapshotPush);
  runtime.on('approval_requested', (req) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('jarvis:approval-requested', req);
    }
  });
  runtime.on('auth_required', (evt) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('jarvis:auth-required', evt);
    }
  });

  // Explicitly grant microphone/media permissions ONLY to the local JARVIS renderer
  const allowedMediaPermissions = new Set(['media', 'microphone', 'audioCapture', 'speaker-selection']);
  const isLocalJarvisOrigin = (requestingUrl: string): boolean =>
    !requestingUrl || requestingUrl.startsWith('file://');

  session.defaultSession.setPermissionCheckHandler((_wc, permission, requestingOrigin) => {
    if (allowedMediaPermissions.has(permission) && isLocalJarvisOrigin(requestingOrigin)) {
      return true;
    }
    return false;
  });
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback) => {
    const url = wc?.getURL() ?? '';
    if (allowedMediaPermissions.has(permission) && isLocalJarvisOrigin(url)) {
      callback(true);
      return;
    }
    callback(false);
  });

  const iconPath = path.join(runtime.paths.root, 'assets', 'icon.ico');
  mainWindow = new BrowserWindow({
    width: 1460,
    height: 920,
    minWidth: 1080,
    minHeight: 720,
    frame: false,
    backgroundColor: '#080604',
    title: 'JARVIS AI',
    ...(fs.existsSync(iconPath) ? { icon: iconPath } : {}),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(runtime.paths.root, 'dist', 'src', 'desktop', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    appendAppLog('ERROR', `render-process-gone: ${details.reason} (exitCode=${details.exitCode})`);
    if (details.reason !== 'clean-exit' && mainWindow && !mainWindow.isDestroyed()) {
      void dialog
        .showMessageBox(mainWindow, {
          type: 'error',
          title: 'JARVIS AI',
          message: 'The HUD renderer crashed unexpectedly. Reload window?',
          buttons: ['Reload', 'Close'],
          defaultId: 0,
        })
        .then(({ response }) => {
          if (response === 0) mainWindow?.reload();
          else mainWindow?.close();
        });
    }
  });

  const htmlPath = path.join(runtime.paths.root, 'src', 'desktop', 'renderer', 'index.html');
  await mainWindow.loadFile(htmlPath);

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // Start automatic MCP connection sequence asynchronously so the HUD opens instantaneously
  void runtime.start({ enableTelemetryLoop: true }).then(() => {
    scheduleSnapshotPush();
  });
}

if (gotSingleInstanceLock) {
  app.whenReady().then(() => {
    void createWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) void createWindow();
    });
  });
}

app.on('before-quit', async (e) => {
  neuralTts.close();
  if (runtime) {
    e.preventDefault();
    const rt = runtime;
    runtime = null;
    await rt.shutdown();
    app.exit(0);
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
