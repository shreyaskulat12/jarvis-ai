# Contributing to JARVIS AI

Thank you for helping improve JARVIS AI!

## Local Development Setup

```powershell
npm install
npm test
npm start
```

Requirements: Windows 10/11 (x64), Node.js >= 22, optional Google Chrome or Edge for Playwright browser automation.

## Guidelines

1. **Never commit secrets or personal data:** Do not commit `.env`, API keys, `data/`, `sandbox/`, `release/`, or hardcoded user paths (`C:\Users\<name>\...`). Use `${USER_HOME}` or `os.homedir()`.
2. **Preserve MCP-first security:** Every external integration should be an MCP server with least-privilege permissions. Never auto-trust unknown servers or bypass approval gates.
3. **Never bypass anti-bot protections:** Browser automation must pause cleanly on CAPTCHAs for manual human verification.
4. **Tests required:** Run `npm test` and `node --check src/desktop/renderer/app.js` before opening a pull request. Add focused tests for new logic.
5. **Release workflow:** Version bumps update `package.json`, `config/jarvis.config.json`, `CHANGELOG.md`, and the website release link together.
