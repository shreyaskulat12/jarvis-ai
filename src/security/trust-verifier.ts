import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { McpServerConfig, TrustCheckResult } from '../shared/types.js';
import { containsSecretPattern } from '../shared/validation.js';

const DANGEROUS_COMMAND_EXECUTABLES = new Set(['curl', 'wget', 'nc', 'ncat', 'bitsadmin', 'certutil', 'mshta', 'rundll32', 'regsvr32']);
const ALLOWED_STDIO_RUNNERS = new Set(['node', 'node.exe', 'python', 'python3', 'python.exe', 'py', 'uvx', 'npx', 'npx.cmd']);

export function computeFileSha256(filePath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

export function verifyServerTrust(server: McpServerConfig, projectRoot: string): TrustCheckResult {
  const checks: TrustCheckResult['checks'] = [];

  // Check 1: Plain-text secret leakage check in env / args / url
  const serialized = JSON.stringify({ args: server.args ?? [], env: server.env ?? {}, url: server.url ?? '' });
  const leakedSecret = containsSecretPattern(serialized);
  checks.push({
    name: 'No Plaintext Credentials',
    passed: !leakedSecret,
    severity: leakedSecret ? 'error' : 'info',
    detail: leakedSecret
      ? `Detected secret pattern (${leakedSecret}) in server configuration. Move credentials to Windows Credential Manager.`
      : 'No plaintext API keys or tokens detected in configuration.',
  });

  // Check 2: Explicit trust status check
  const trustOk = server.trustStatus === 'trusted';
  checks.push({
    name: 'Explicit Trust Approval',
    passed: trustOk,
    severity: trustOk ? 'info' : server.trustStatus === 'blocked' ? 'error' : 'warning',
    detail: trustOk
      ? `Server explicitly trusted (${server.trustedBy ?? 'user'}).`
      : `Trust status is "${server.trustStatus}". User review and approval required before auto-connecting.`,
  });

  // Check 3: Transport-specific checks
  if (server.transport === 'stdio') {
    const cmd = (server.command ?? '').trim();
    const cmdBase = path.basename(cmd).toLowerCase();
    const hasCommand = cmd.length > 0;
    const isDangerous = DANGEROUS_COMMAND_EXECUTABLES.has(cmdBase);
    const isKnownRunner = ALLOWED_STDIO_RUNNERS.has(cmdBase) || Boolean(server.builtIn);

    checks.push({
      name: 'STDIO Command Safety',
      passed: hasCommand && !isDangerous,
      severity: !hasCommand || isDangerous ? 'error' : isKnownRunner ? 'info' : 'warning',
      detail: !hasCommand
        ? 'Missing STDIO command.'
        : isDangerous
          ? `Command "${cmdBase}" is disallowed for automatic STDIO MCP execution.`
          : isKnownRunner
            ? `Uses recognized runner "${cmdBase}".`
            : `Custom executable "${cmdBase}" requires careful review.`,
    });

    if (server.builtIn && server.args?.[0]) {
      const targetScript = path.resolve(projectRoot, server.args[0]);
      const exists = fs.existsSync(targetScript);
      checks.push({
        name: 'Built-in Script Present',
        passed: exists,
        severity: exists ? 'info' : 'error',
        detail: exists ? `Verified script exists at ${server.args[0]}.` : `Built-in script missing: ${server.args[0]}. Run npm run build.`,
      });

      if (exists && server.expectedSha256) {
        const actual = computeFileSha256(targetScript);
        const match = actual === server.expectedSha256;
        checks.push({
          name: 'SHA-256 Integrity Pin',
          passed: match,
          severity: match ? 'info' : 'error',
          detail: match ? 'Script hash matches pinned checksum.' : 'Script hash mismatch against pinned checksum!',
        });
      }
    }

    // Check against inline shell evaluation flags (-e, -c, /c)
    const args = server.args ?? [];
    const usesInlineEval = args.some((a) => a === '-e' || a === '--eval' || a === '-c' || a.toLowerCase() === '/c' || a.toLowerCase() === '-encodedcommand');
    checks.push({
      name: 'No Inline Shell Eval Args',
      passed: !usesInlineEval,
      severity: usesInlineEval ? 'error' : 'info',
      detail: usesInlineEval
        ? 'Inline shell/code evaluation flags detected in args.'
        : 'Server launches a target script/package without inline eval flags.',
    });
  } else if (server.transport === 'streamable_http') {
    const rawUrl = (server.url ?? '').trim();
    let parsed: URL | null = null;
    try {
      parsed = new URL(rawUrl);
    } catch {
      parsed = null;
    }

    if (!parsed) {
      checks.push({
        name: 'Valid Endpoint URL',
        passed: false,
        severity: 'error',
        detail: `Invalid Streamable HTTP URL: "${rawUrl}".`,
      });
    } else {
      const isPlaceholder = parsed.hostname.endsWith('.invalid') || parsed.hostname === 'example.com';
      const isLoopback = ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname);
      const isHttps = parsed.protocol === 'https:';
      checks.push({
        name: 'Valid Endpoint URL',
        passed: !isPlaceholder,
        severity: isPlaceholder ? 'error' : 'info',
        detail: isPlaceholder ? 'Endpoint uses a placeholder URL and must be configured first.' : `Endpoint host: ${parsed.host}`,
      });
      checks.push({
        name: 'Encrypted Transport (HTTPS / Loopback)',
        passed: isHttps || isLoopback,
        severity: isHttps || isLoopback ? 'info' : 'error',
        detail: isHttps
          ? 'Uses encrypted HTTPS transport.'
          : isLoopback
            ? 'Uses local loopback HTTP transport.'
            : 'Unencrypted remote HTTP is blocked for security. Use HTTPS or a local secure tunnel.',
      });
    }
  }

  // Check 4: Permission level sanity
  const elevatedWarning = server.permissionLevel === 'elevated' && !server.builtIn;
  checks.push({
    name: 'Least-Privilege Scope',
    passed: !elevatedWarning,
    severity: elevatedWarning ? 'warning' : 'info',
    detail: elevatedWarning
      ? 'External server requests elevated permissions. Prefer read_only or restricted.'
      : `Permission level set to "${server.permissionLevel}" (max risk: "${server.maxAllowedRisk}").`,
  });

  const hardFailures = checks.filter((c) => !c.passed && c.severity === 'error');
  const warnings = checks.filter((c) => !c.passed && c.severity === 'warning');
  const score = Math.max(0, 100 - hardFailures.length * 40 - warnings.length * 15);
  const passed = hardFailures.length === 0 && server.trustStatus === 'trusted';

  return {
    passed,
    score,
    checks,
    summary: passed
      ? 'All trust and security checks passed.'
      : hardFailures.length > 0
        ? `Blocked: ${hardFailures.map((f) => f.detail).join(' ')}`
        : 'Pending explicit user trust approval.',
  };
}
