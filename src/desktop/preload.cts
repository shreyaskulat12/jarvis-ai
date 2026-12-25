const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('jarvisAPI', {
  getSnapshot: () => ipcRenderer.invoke('jarvis:get-snapshot'),
  sendMessage: (message: string) => ipcRenderer.invoke('jarvis:send-message', message),
  cancelTask: () => ipcRenderer.invoke('jarvis:cancel-task'),
  pauseTask: () => ipcRenderer.invoke('jarvis:pause-task'),
  resumeTask: () => ipcRenderer.invoke('jarvis:resume-task'),
  resumeCaptcha: (waitSeconds = 0) => ipcRenderer.invoke('jarvis:resume-captcha', waitSeconds),
  dismissCaptcha: () => ipcRenderer.invoke('jarvis:dismiss-captcha'),
  windowMinimize: () => ipcRenderer.invoke('window:minimize'),
  windowToggleMaximize: () => ipcRenderer.invoke('window:toggle-maximize'),
  windowClose: () => ipcRenderer.invoke('window:close'),
  getAutoStart: () => ipcRenderer.invoke('system:get-autostart'),
  setAutoStart: (enabled: boolean) => ipcRenderer.invoke('system:set-autostart', enabled),
  resetConversation: () => ipcRenderer.invoke('jarvis:reset-conversation'),
  getConversations: () => ipcRenderer.invoke('jarvis:get-conversations'),
  saveConversations: (messages: unknown[]) => ipcRenderer.invoke('jarvis:save-conversations', messages),
  callToolDirect: (payload: { serverId: string; toolName: string; args: Record<string, unknown> }) =>
    ipcRenderer.invoke('jarvis:call-tool', payload),

  // MCP Engine controls
  mcpEnable: (serverId: string) => ipcRenderer.invoke('mcp:enable', serverId),
  mcpDisable: (serverId: string) => ipcRenderer.invoke('mcp:disable', serverId),
  mcpReconnect: (serverId: string) => ipcRenderer.invoke('mcp:reconnect', serverId),
  mcpDisconnect: (serverId: string) => ipcRenderer.invoke('mcp:disconnect', serverId),
  mcpRefreshTools: (serverId: string) => ipcRenderer.invoke('mcp:refresh-tools', serverId),
  mcpAddServer: (input: Record<string, unknown>) => ipcRenderer.invoke('mcp:add', input),
  mcpRemoveServer: (serverId: string) => ipcRenderer.invoke('mcp:remove', serverId),
  mcpInspectTrust: (serverId: string) => ipcRenderer.invoke('mcp:inspect-trust', serverId),
  mcpApproveTrust: (serverId: string, enableNow = true) =>
    ipcRenderer.invoke('mcp:approve-trust', { serverId, enableNow }),
  mcpUpdatePermissions: (payload: {
    serverId: string;
    permissionLevel: string;
    maxAllowedRisk: string;
    allowedTools: string[];
    deniedTools: string[];
  }) => ipcRenderer.invoke('mcp:update-permissions', payload),

  // Security & Secret Vault
  resolveApproval: (approvalId: string, approved: boolean) =>
    ipcRenderer.invoke('security:resolve-approval', { approvalId, approved }),
  triggerEmergencyStop: (reason?: string) => ipcRenderer.invoke('security:emergency-stop', reason),
  resetEmergencyStop: () => ipcRenderer.invoke('security:reset-emergency-stop'),
  setSecret: (name: string, value: string) => ipcRenderer.invoke('security:set-secret', { name, value }),
  deleteSecret: (name: string) => ipcRenderer.invoke('security:delete-secret', name),
  validateSecret: (name: string) => ipcRenderer.invoke('security:validate-secret', name),
  checkForUpdates: () => ipcRenderer.invoke('updates:check'),
  openReleaseUrl: (url: string) => ipcRenderer.invoke('updates:open-release', url),
  getAuditLog: (limit = 120) => ipcRenderer.invoke('security:get-audit-log', limit),

  // Config & Network
  updateConfig: (patch: Record<string, unknown>) => ipcRenderer.invoke('config:update', patch),
  notifyNetworkStatus: (online: boolean) => ipcRenderer.invoke('system:network-status', online),

  // Voice & Permissions (Hindi + English)
  transcribeAudio: (payload: { audioBytes: ArrayBuffer | Uint8Array; mimeType?: string; language?: string }) =>
    ipcRenderer.invoke('voice:transcribe', payload),
  synthesizeSpeech: (payload: { text: string; language?: string; voice?: string }) =>
    ipcRenderer.invoke('voice:tts', payload),
  openMicPrivacySettings: () => ipcRenderer.invoke('system:open-mic-settings'),
  openLanguageSettings: () => ipcRenderer.invoke('system:open-language-settings'),

  // Experience Learning & Controlled Self-Improvement
  submitFeedback: (payload: { experienceId: string; rating: string; comment: string }) =>
    ipcRenderer.invoke('learning:submit-feedback', payload),
  refreshRecommendations: () => ipcRenderer.invoke('learning:refresh-recommendations'),
  getPromptContent: (version: string) => ipcRenderer.invoke('improve:get-prompt-content', version),
  activatePromptVersion: (version: string) => ipcRenderer.invoke('improve:activate-prompt', version),
  proposePromptUpdate: (payload: { title: string; description: string; newPromptContent: string }) =>
    ipcRenderer.invoke('improve:propose-prompt', payload),
  generateMcpScaffold: (payload: { serverId: string; serverName: string }) =>
    ipcRenderer.invoke('improve:generate-scaffold', payload),
  runSandboxTest: (proposalId: string) => ipcRenderer.invoke('improve:sandbox-test', proposalId),
  approveProposal: (proposalId: string) => ipcRenderer.invoke('improve:approve-proposal', proposalId),
  rejectProposal: (proposalId: string) => ipcRenderer.invoke('improve:reject-proposal', proposalId),

  // Push event listeners
  onSnapshot: (cb: (snap: unknown) => void) => {
    const listener = (_e: unknown, snap: unknown) => cb(snap);
    ipcRenderer.on('jarvis:snapshot', listener);
    return () => ipcRenderer.removeListener('jarvis:snapshot', listener);
  },
  onApprovalRequested: (cb: (req: unknown) => void) => {
    const listener = (_e: unknown, req: unknown) => cb(req);
    ipcRenderer.on('jarvis:approval-requested', listener);
    return () => ipcRenderer.removeListener('jarvis:approval-requested', listener);
  },
  onAuthRequired: (cb: (evt: unknown) => void) => {
    const listener = (_e: unknown, evt: unknown) => cb(evt);
    ipcRenderer.on('jarvis:auth-required', listener);
    return () => ipcRenderer.removeListener('jarvis:auth-required', listener);
  },
});
