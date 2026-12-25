# Privacy Policy — JARVIS AI

**Effective date:** December 25, 2026  
**Applies to:** JARVIS AI Desktop Application for Windows (v6.0.0)

## 1. Local-First, Zero Shared Backend
JARVIS AI is a **free, Bring-Your-Own-Key (BYOK)** Windows desktop application. There is **no developer-operated backend server**, no shared AI API key, no account registration, and no usage telemetry sent to the developer.

## 2. Data Stored Locally on Your Computer
All writable application data is stored solely inside your Windows user profile at `%APPDATA%\JARVIS AI\` (and per-user credentials in **Windows Credential Manager**):
- Settings and preferences (`config/jarvis.config.json`)
- MCP server registry (`config/mcp-registry.json`)
- Approved AI memories (`data/memory.json`)
- Conversation history (`data/conversations.json`, secret-redacted, max 100 entries)
- Experience analytics (`data/experience.json`)
- Local SQLite workspace database (`data/jarvis-workspace.sqlite`)
- Tamper-evident audit log and crash logs (`data/audit.jsonl`, `data/app.log`)
- Persistent Playwright browser session (`sandbox/browser-profile/`)
- On-demand screenshots (`sandbox/screenshots/`) — captured only when requested; never continuously recorded

## 3. Third-Party Services Called Directly From Your Device
Because you use your own API keys and internet services, requests go **directly from your PC** to:
- **Google Gemini API** (when `GEMINI_API_KEY` is configured): prompts, tool metadata, optional voice audio for transcription, and optional on-demand screenshots for visual fallback. Governed by Google's API Privacy Policy and billed directly to your Google account.
- **OpenAI API** (when `OPENAI_API_KEY` is configured): prompts, optional audio transcription, and optional fallback TTS. Governed by OpenAI's API Privacy Policy and billed directly to your OpenAI account.
- **Microsoft Edge Read Aloud Neural TTS** (default free human voice): spoken reply text is transmitted over HTTPS/WSS to Microsoft's speech service. Disable anytime with **TTS: Off**.
- **Public Websites / Search Engines** (when you invoke Browser MCP tools): visited directly through Playwright Chrome or HTTP fetch.
- **GitHub Releases API** (only when you click **Check for Updates** and configure a repo).

## 4. Deleting Your Data
- Delete individual secrets in **Security → Secret Vault → Delete**.
- Reset conversation history via **Reset Context**.
- To remove all local data, uninstall **JARVIS AI** and delete `%APPDATA%\JARVIS AI\`.
