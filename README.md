# JARVIS V6.0 — Real Autonomous AI Computer Operator

JARVIS V6.0 is an MCP-first autonomous AI computer operator for Windows featuring a **Three-Layer Computer Control Engine**, **Universal Windows Application Registry**, **DPI-aware UI Automation**, **Visual Computer-Use Fallback (Gemini Vision)**, **Persistent Playwright Browser Intelligence**, **Structured Task Planning & Real Verification**, **Voice-First Bilingual/Trilingual HUD** (English, Hindi, Marathi), **Experience Learning**, **Controlled Self-Improvement**, and **Windows Auto-Startup**.

## 🌐 Official Website

**Explore J.A.R.V.I.S AI:** https://shreyaskulat05.xyz/

Meet J.A.R.V.I.S AI — an intelligent Windows desktop assistant designed to automate everyday computer tasks using AI, voice commands, and MCP-powered tools.

- 🌍 Official Website: https://shreyaskulat05.xyz/
- 💻 GitHub Repository: https://github.com/shreyaskulat12/jarvis-ai
- 📥 Download: Visit the official website for project information and download availability.

## Three-Layer Control Priority

1. **MCP & Application APIs first** (`browser_*` semantic Playwright tools, `files_*`, `terminal_*`, `developer_*`, `database_*`, `memory_*`).
2. **Native Windows UI Automation second** (`windows.get_app_registry`, `windows.open_app` with duplicate-instance detection & window verification, `windows.list_ui_elements`, `windows.click_ui_element`, `windows.set_ui_text` / `read_ui_text`, warm `type_text` / `press_hotkey`, DPI-aware `move_mouse` / `drag_and_drop`).
3. **Visual Computer-Use fallback third** (`screen.capture_screenshot` + `screen.analyze_screen` WinRT OCR + Gemini Vision `locateVisualTarget` only when UIA/API trees cannot expose a control — never invents coordinates).

## Included Local MCP Servers (Official `@modelcontextprotocol/sdk`)

| Server | Transport | Startup State | Capabilities |
| :--- | :--- | :--- | :--- |
| `windows` | STDIO | Enabled & Trusted | Universal App Registry, duplicate-safe `open_app` with window verification, DPI-aware mouse/drag, persistent UIA tree/click/set/read text, warm clipboard typing & hotkeys, volume, brightness, theme, settings, power actions |
| `files` | STDIO | Enabled & Trusted | Sandboxed search, PDF/DOCX/text read & summarize, create, folder, rename, move, copy, duplicate scan, organize (`dryRun=true`), gated delete |
| `browser` | STDIO | Enabled & Trusted | Persistent Playwright Chrome profile (`sandbox/browser-profile`), semantic ARIA `getByRole` click/fill, `browser_inspect_page`, tab management, `browser_click_and_download` with size verification, Google/YouTube search (never bypasses CAPTCHAs) |
| `developer` | STDIO | Enabled & Trusted | Project scaffold, source read/write, run scripts/tests, dep inspection, git status/diff/log/commit, optional GitHub REST API |
| `screen` | STDIO | Enabled & Trusted | On-demand desktop/active-window PNG capture with optional recent-layout caching + offline Windows WinRT OCR |
| `terminal` | STDIO | Enabled & Trusted | Validated PowerShell, CMD, Python, Node.js, C/C++ (`gcc`/`g++`), pip, npm execution with timeouts & exit codes |
| `memory` | STDIO | Enabled & Trusted | Approved persistent memories, preferences, search, delete (blocks secrets) |
| `database` | STDIO | Enabled & Trusted | Pure WASM SQLite (`sql.js`): schema inspect, read-only queries, gated writes, dataset analytics |
| `email` | Streamable HTTP | `pending_review` (disabled) | Template slot; configure real endpoint + `EMAIL_MCP_TOKEN` and approve trust to enable |
| `calendar` | Streamable HTTP | `pending_review` (disabled) | Template slot; configure real endpoint + `CALENDAR_MCP_TOKEN` and approve trust to enable |

## Quick Start

```powershell
# 1. Build TypeScript and run all unit + integration tests
npm test

# 2. Launch the V6.0 Voice-First Electron Desktop HUD
npm start

# 3. Launch the Terminal CLI
npm run start:cli

# 4. Build the Windows Desktop Installer (release/JARVIS AI Setup.exe)
npm run build:win
```

## Windows Desktop Installation

Run `release/JARVIS AI Setup.exe` to install **JARVIS AI** with Start Menu shortcut, Desktop shortcut, custom installation directory selection, and uninstaller.
- Persistent user data (settings, MCP registry, memories, conversation history, SQLite DB, logs, and browser profile) is stored in **`%APPDATA%\JARVIS AI\`** so updates and reinstalls never overwrite your data.
- API keys (`GEMINI_API_KEY`, `OPENAI_API_KEY`, etc.) remain strictly inside **Windows Credential Manager**.
- Enable or disable **Auto-Start JARVIS with Windows** in **Security → AI & Security Policy**.
- Single-instance lock prevents duplicate windows on double-click or Windows login startup.

## Security & Configuration

- Secrets (`GEMINI_API_KEY`, `OPENAI_API_KEY`, `GITHUB_TOKEN`, etc.) are stored exclusively in **Windows Credential Manager** via stdin — never in plain-text config files or logs.
- `Jarvis/` repository root is protected from `files` / `developer` tools (only `Jarvis/sandbox/` is writable inside the repo; `Desktop`, `Documents`, and `Downloads` are approved user roots).
- High-risk operations (deletes, `close_app`, power actions, destructive/unallowlisted commands, external sends) always require explicit user approval.
- Enable or disable **Auto-Start JARVIS with Windows** in **Security → AI & Security Policy**.
- System prompt v3 (`prompts/jarvis-system.v3.md`) is active by default; v1 and v2 remain available for instant rollback in the **Learning** tab.
