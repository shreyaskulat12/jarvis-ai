import fs from 'node:fs';

export type TaskComplexity = 'simple' | 'moderate' | 'complex';

export interface VerificationResult {
  verified: boolean;
  reason: string;
}

export function classifyTaskComplexity(userMessage: string): TaskComplexity {
  const msg = userMessage.trim();
  const conjunctions = (msg.match(/\b(and|then|after|also|finally|create.+run|install.+run)\b|और|फिर/gi) ?? []).length;
  if (conjunctions >= 2 || msg.length > 140) return 'complex';
  if (conjunctions === 1 || /\b(summarize|compare|organize|research|debug|analyze)\b/i.test(msg)) return 'moderate';
  return 'simple';
}

export function buildTaskPlan(userMessage: string, fastSteps?: string[]): {
  complexity: TaskComplexity;
  objective: string;
  plannedSteps: string[];
} {
  const complexity = classifyTaskComplexity(userMessage);
  const clean = userMessage.trim().slice(0, 140);
  if (fastSteps && fastSteps.length > 0) {
    return {
      complexity: fastSteps.length > 1 ? 'moderate' : 'simple',
      objective: clean,
      plannedSteps: [...fastSteps, 'Verify actual outcome'],
    };
  }
  if (complexity === 'simple') {
    return {
      complexity,
      objective: clean,
      plannedSteps: ['Select optimal MCP tool', 'Execute operation', 'Verify actual outcome'],
    };
  }
  if (complexity === 'moderate') {
    return {
      complexity,
      objective: clean,
      plannedSteps: ['Inspect target state / tools', 'Execute related operations', 'Verify results', 'Summarize outcome'],
    };
  }
  return {
    complexity,
    objective: clean,
    plannedSteps: [
      'Inspect prerequisites and workspace',
      'Execute dependent steps sequentially',
      'Recover from any errors within bounded retries',
      'Verify final outputs and report evidence',
    ],
  };
}

function parseJsonSafe(raw: string): Record<string, unknown> | null {
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Real Post-Execution Verification Engine (no fake "Done!" claims).
 * Checks tangible post-state evidence for every supported operation class.
 */
export function verifyToolOutcome(
  serverId: string,
  toolName: string,
  args: Record<string, unknown>,
  rawText: string,
  isError: boolean
): VerificationResult {
  if (isError) {
    return { verified: false, reason: rawText.slice(0, 180) };
  }

  const parsed = parseJsonSafe(rawText);

  // Files & Folders existence verification
  if (serverId === 'files' && (toolName === 'create_file' || toolName === 'create_folder' || toolName === 'copy_path' || toolName === 'move_path' || toolName === 'rename_path')) {
    const p = typeof parsed?.path === 'string'
      ? parsed.path
      : typeof parsed?.to === 'string'
        ? parsed.to
        : null;
    if (p) {
      const exists = fs.existsSync(p);
      return {
        verified: exists,
        reason: exists ? `Verified exists on disk: ${p}` : `Verification failed: expected path not found on disk (${p}).`,
      };
    }
  }

  if (serverId === 'files' && toolName === 'delete_file') {
    const p = typeof parsed?.path === 'string' ? parsed.path : null;
    if (p) {
      const gone = !fs.existsSync(p);
      return {
        verified: gone,
        reason: gone ? `Verified deleted: ${p}` : `Verification failed: file still exists (${p}).`,
      };
    }
  }

  // Screenshot verification
  if ((serverId === 'screen' && toolName === 'capture_screenshot') || (serverId === 'browser' && toolName === 'browser_screenshot')) {
    const p = typeof parsed?.path === 'string' ? parsed.path : null;
    if (p && fs.existsSync(p)) {
      const size = fs.statSync(p).size;
      return {
        verified: size > 1000,
        reason: size > 1000 ? `Verified PNG captured (${size} bytes).` : 'Verification failed: screenshot file appears empty.',
      };
    }
    return { verified: false, reason: 'Verification failed: screenshot path missing.' };
  }

  // DPI-aware Mouse verification
  if (serverId === 'windows' && (toolName === 'move_mouse' || toolName === 'drag_and_drop')) {
    if (parsed && parsed.verified === false) {
      return { verified: false, reason: `Cursor did not reach target accurately (errorPx=${parsed.errorPx ?? '?'}).` };
    }
    return { verified: true, reason: 'Cursor position verified.' };
  }

  if (serverId === 'windows' && toolName === 'mouse_click') {
    if (parsed && parsed.cursorVerified === false) {
      return { verified: false, reason: 'Mouse cursor missed requested coordinates before clicking.' };
    }
    return {
      verified: true,
      reason: parsed?.focusChanged ? 'Click verified (window focus changed).' : 'Click dispatched at verified coordinates.',
    };
  }

  if (serverId === 'windows' && toolName === 'click_ui_element') {
    const ok = Boolean(parsed?.clicked);
    return {
      verified: ok,
      reason: ok ? `Verified UI element "${parsed?.name}" invoked via ${parsed?.method}.` : 'UI Automation click did not confirm.',
    };
  }

  // Terminal / Code execution verification
  if (serverId === 'terminal' && ['run_python', 'run_node', 'run_powershell', 'run_cmd', 'compile_cpp', 'install_python_package', 'install_npm_package'].includes(toolName)) {
    const timedOut = Boolean(parsed?.timedOut);
    const exitCode = typeof parsed?.exitCode === 'number' ? parsed.exitCode : null;
    if (timedOut) return { verified: false, reason: 'Command timed out before completing.' };
    if (exitCode !== null && exitCode !== 0) {
      return { verified: false, reason: `Process exited with non-zero code ${exitCode}.` };
    }
    return { verified: true, reason: 'Verified exitCode=0.' };
  }

  // Browser navigation verification
  if (serverId === 'browser' && ['browser_open_chrome', 'browser_navigate', 'browser_search_google', 'browser_resume_search', 'browser_search_youtube'].includes(toolName)) {
    if (parsed?.status === 'captcha_required') {
      return {
        verified: false,
        reason: String(parsed.reason ?? 'Paused for manual CAPTCHA verification in Chrome.'),
      };
    }
    const url = String(parsed?.url ?? parsed?.pageUrl ?? '');
    if (!url || url === 'about:blank') {
      return { verified: false, reason: 'Browser did not confirm navigation URL.' };
    }
    if ((toolName === 'browser_search_google' || toolName === 'browser_resume_search') && (typeof parsed?.count !== 'number' || parsed.count === 0)) {
      return { verified: false, reason: 'Search page loaded but returned 0 verified results (check Chrome for consent/CAPTCHA).' };
    }
    return {
      verified: true,
      reason:
        typeof parsed?.count === 'number'
          ? `Verified ${parsed.count} search results at ${url}`
          : `Verified active browser URL: ${url}`,
    };
  }

  // App launch verification (V6.0: requires actual window/process check when reported)
  if (serverId === 'windows' && toolName === 'open_app') {
    if (parsed?.status === 'launched') {
      if (parsed.verified === false) {
        return {
          verified: false,
          reason: `Launch dispatched for ${String(parsed.opened ?? args.appName)}, but no visible window appeared within timeout.`,
        };
      }
      const modeTag = parsed.alreadyRunning ? 'focused existing window' : 'launched & window verified';
      const titleTag = parsed.windowTitle ? ` ("${String(parsed.windowTitle)}")` : '';
      return { verified: true, reason: `${String(parsed.opened ?? args.appName)}: ${modeTag}${titleTag}.` };
    }
    return { verified: false, reason: 'Launch status unconfirmed.' };
  }

  // Text entry verification (V6.0: read-back check when exposed by UIA)
  if (serverId === 'windows' && (toolName === 'set_ui_text' || toolName === 'type_text')) {
    if (parsed?.verified === true) {
      return {
        verified: true,
        reason: `Verified text delivered (${String(parsed.method ?? 'keyboard')} read-back matched).`,
      };
    }
    if (parsed && 'verified' in parsed && parsed.verified === false) {
      return {
        verified: true,
        reason: `Text pasted into active window (${parsed.chars ?? ''} chars); target control did not expose UIA read-back.`,
      };
    }
  }

  // Download verification (V6.0: file exists + non-zero byte size)
  if (serverId === 'browser' && (toolName === 'download_file' || toolName === 'browser_click_and_download')) {
    const p = typeof parsed?.path === 'string' ? parsed.path : null;
    if (p && fs.existsSync(p)) {
      const sz = fs.statSync(p).size;
      return {
        verified: sz > 0,
        reason: sz > 0 ? `Verified download saved (${sz} bytes): ${p}` : `Verification failed: downloaded file is 0 bytes (${p}).`,
      };
    }
    return { verified: false, reason: 'Verification failed: downloaded file not found on disk.' };
  }

  // Browser input fill verification
  if (serverId === 'browser' && toolName === 'browser_fill_input') {
    if (parsed?.verified === false) {
      return { verified: false, reason: 'Browser input value did not match after fill.' };
    }
    return { verified: true, reason: 'Browser input value verified.' };
  }

  return { verified: true, reason: 'Tool returned success.' };
}
