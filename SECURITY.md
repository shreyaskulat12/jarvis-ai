# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :--- |
| 6.0.x (Windows x64) | Yes |
| < 6.0.0 | No |

## Security Architecture

- **BYOK Credential Isolation:** Users supply their own `GEMINI_API_KEY` or `OPENAI_API_KEY`. Keys are stored per Windows user in **Windows Credential Manager** via stdin (`advapi32.dll`), never written to plain-text JSON, never logged, and stripped from child MCP server environments.
- **Electron Hardening:** `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, strict Content-Security-Policy, and scoped microphone permissions restricted to the local app origin.
- **MCP Zero Auto-Trust:** Newly registered external MCP servers start as `pending_review` and disabled. Tool schemas are validated with AJV before execution; descriptions and external outputs are treated as untrusted data against prompt injection.
- **Least-Privilege & Approvals:** Actions are classified `low`, `moderate`, or `high`. Destructive actions (`delete`, `close_app`, power actions, unallowlisted commands, SQL drops) require explicit user approval. Emergency Stop halts active tasks and cancels pending approvals.
- **CAPTCHA Integrity:** Browser automation pauses immediately on CAPTCHA / human-verification challenges and never bypasses or solves them.
- **Update Integrity:** Update checks query GitHub Releases over HTTPS only, restrict URLs to `github.com` / `*.githubusercontent.com`, expose SHA-256 digests, and require explicit user approval before opening the download.
- **Tamper-Evident Logging:** `%APPDATA%\JARVIS AI\data\audit.jsonl` maintains a SHA-256 hash chain with automatic secret redaction.

## Known Dependency Advisory

- `zod@3.25.76` (pinned by `@modelcontextprotocol/sdk` compatibility; `npm audit --omit=dev` flags 1 high advisory regarding oversized constrained collections). **Mitigation:** JARVIS enforces explicit string/argument bounds and AJV schema checks before MCP execution. Planned upgrade to `zod@4.x` after validating full SDK tool schema parity.

## Windows Code Signing

Unsigned local builds trigger a Windows SmartScreen warning ("Unknown publisher"). Official public releases should be signed via `CSC_LINK` and `CSC_KEY_PASSWORD` secrets in `.github/workflows/release.yml` (or Azure Trusted Signing).

## Reporting a Vulnerability

Please do **not** open public GitHub issues for security vulnerabilities. Report privately via GitHub Security Advisories (`Security → Advisories → Report a vulnerability`) or to the repository maintainer contact listed on the release page. Include reproduction steps, JARVIS version, and affected component.
