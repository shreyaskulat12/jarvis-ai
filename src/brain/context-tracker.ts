export interface ConversationalContext {
  lastApp: string | null;
  lastWindowQuery: string | null;
  lastFilePath: string | null;
  lastFolderPath: string | null;
  lastQuery: string | null;
  lastCommand: string | null;
}

export class ContextTracker {
  private state: ConversationalContext = {
    lastApp: null,
    lastWindowQuery: null,
    lastFilePath: null,
    lastFolderPath: null,
    lastQuery: null,
    lastCommand: null,
  };

  get(): ConversationalContext {
    return { ...this.state };
  }

  recordCommand(command: string): void {
    const lower = command.trim().toLowerCase();
    if (!/^(?:do the same(?: thing)? again|repeat(?: that)?|again)$/i.test(lower)) {
      this.state.lastCommand = command.trim();
    }
  }

  recordToolOutcome(serverId: string, toolName: string, args: Record<string, unknown>, rawText: string, isError: boolean): void {
    if (isError) return;
    if (serverId === 'windows' && (toolName === 'open_app' || toolName === 'restart_app')) {
      const app = typeof args.appName === 'string' ? args.appName : null;
      if (app) {
        this.state.lastApp = app;
        this.state.lastWindowQuery = app;
      }
    }
    if (serverId === 'windows' && ['focus_window', 'minimize_window', 'maximize_window', 'restore_window'].includes(toolName)) {
      if (typeof args.query === 'string') this.state.lastWindowQuery = args.query;
    }
    if (serverId === 'files' && ['create_folder', 'open_file_or_folder'].includes(toolName)) {
      if (typeof args.folderPath === 'string') this.state.lastFolderPath = args.folderPath;
      if (typeof args.targetPath === 'string') this.state.lastFolderPath = args.targetPath;
    }
    if (serverId === 'files' && ['create_file', 'read_document', 'find_latest_files', 'search_files'].includes(toolName)) {
      try {
        const parsed = JSON.parse(rawText) as { path?: string; files?: Array<{ path: string }>; matches?: Array<{ path: string }> };
        if (parsed.path) this.state.lastFilePath = parsed.path;
        else if (parsed.files?.[0]?.path) this.state.lastFilePath = parsed.files[0].path;
        else if (parsed.matches?.[0]?.path) this.state.lastFilePath = parsed.matches[0].path;
      } catch {
        // ignore non-JSON
      }
    }
    if (serverId === 'browser' && ['browser_search_google', 'browser_search_youtube', 'search_web'].includes(toolName)) {
      if (typeof args.query === 'string') this.state.lastQuery = args.query;
    }
  }

  resolveReferenceMessage(userMessage: string): string {
    const trimmed = userMessage.trim();
    const lower = trimmed.toLowerCase();

    if (/^(?:do the same(?: thing)? again|repeat(?: that)?|again)$/i.test(lower) && this.state.lastCommand) {
      return this.state.lastCommand;
    }
    if (/^close it$/i.test(lower) && this.state.lastApp) {
      return `close ${this.state.lastApp}`;
    }
    if (/^open it$/i.test(lower) && this.state.lastFilePath) {
      return `open file ${this.state.lastFilePath}`;
    }
    if (/^minimize it$/i.test(lower) && this.state.lastWindowQuery) {
      return `minimize ${this.state.lastWindowQuery}`;
    }
    if (/^maximize it$/i.test(lower) && this.state.lastWindowQuery) {
      return `maximize ${this.state.lastWindowQuery}`;
    }
    if (/^run this$/i.test(lower) && this.state.lastFilePath?.endsWith('.py')) {
      return `run python file ${this.state.lastFilePath}`;
    }
    return trimmed;
  }

  formatForPrompt(): string {
    const lines: string[] = [];
    if (this.state.lastApp) lines.push(`- Last opened/active app: ${this.state.lastApp}`);
    if (this.state.lastWindowQuery) lines.push(`- Last targeted window: ${this.state.lastWindowQuery}`);
    if (this.state.lastFilePath) lines.push(`- Last referenced file: ${this.state.lastFilePath}`);
    if (this.state.lastFolderPath) lines.push(`- Last referenced folder: ${this.state.lastFolderPath}`);
    if (this.state.lastQuery) lines.push(`- Last search query: ${this.state.lastQuery}`);
    return lines.join('\n');
  }

  reset(): void {
    this.state = {
      lastApp: null,
      lastWindowQuery: null,
      lastFilePath: null,
      lastFolderPath: null,
      lastQuery: null,
      lastCommand: null,
    };
  }
}
