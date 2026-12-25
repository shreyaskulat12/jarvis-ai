# Changelog

All notable changes to **JARVIS AI** are documented here.

## [6.0.0] - 2026-12-25
### Added
- **Public Release Preparation:** Dynamic `${USER_HOME}` / `os.homedir()` paths for multi-user Windows support, clean `mcp-registry.json`, MIT `LICENSE`, `SECURITY.md`, `PRIVACY.md`, `CONTRIBUTING.md`, `.github/workflows/release.yml` (draft releases with `SHA256SUMS.txt`), and golden-orange public website in `website/`.
- **BYOK API Management:** Live key validation (`Validate` button for Gemini & OpenAI keys without exposing secrets), **Setup API Key** banner button, and clear per-user billing disclosure.
- **Secure Update Checker:** HTTPS-only GitHub Releases API check with semver comparison, SHA-256 digest display, release notes modal, and explicit user approval before opening any download URL.
- **Windows Desktop Installer:** `JARVIS AI Setup.exe` (NSIS x64, custom install dir, Start Menu & Desktop shortcuts, uninstaller preserving `%APPDATA%\JARVIS AI\`), multi-size golden arc-reactor icon, single-instance lock, persistent `app.log`, crash recovery dialog, and conversation history persistence.
- **Golden Holographic HUD:** Frameless dark-amber/gold Iron Man-inspired interface with 3D-projected `JarvisCore`, rotating concentric HUD rings, orbiting particle field, audio-reactive equalizer halo, live system/MCP/browser/task panels, bottom voice + text command dock, and live clock.
- **Human Neural Voices:** Free Microsoft Edge Neural TTS (`hi-IN-MadhurNeural`, `en-GB-RyanNeural`, `mr-IN-ManoharNeural`, `en-IN-PrabhatNeural`, etc.) with persistent client, phrase cache, and OpenAI TTS / local SAPI fallbacks.
- **Google Search Intent & CAPTCHA Pause/Resume:** Wake-prefix stripping, expanded search intents, persistent Playwright Chrome session, full CAPTCHA detection (`/sorry/`, DOM widgets, body text), immediate pause + visible Chrome window, and `browser_resume_search` after manual verification.
- **V6.0 Three-Layer Operator Engine:** Universal Windows App Registry (`get_app_registry`), duplicate-safe `open_app` with window verification, UIA tree/set/read text tools (`list_ui_elements`, `set_ui_text`, `read_ui_text`), warm clipboard typing/hotkeys, Gemini Vision fallback (`locateVisualTarget`), structured task plans with Pause/Resume, and Windows auto-startup toggle.

## [5.0.0] - 2026-12-22
- Added persistent DPI-aware Win32/UIA PowerShell bridge, `selectRelevantTools` schema filtering, `verifyToolOutcome` checks, Marathi voice options, confidence/noise JSON transcription, and Playwright tab reuse.

## [4.0.0] - 2026-12-22
- Added `screen` WinRT OCR MCP server, `terminal` toolchain MCP server, Playwright visible Chrome automation, PDF/DOCX parsing, and conversational `ContextTracker`.

## [3.0.0] - 2026-12-22
- Initial MCP-first autonomous AI agent architecture, Automatic MCP Connection Engine, Windows Credential Manager vault, SHA-256 audit log, Experience Learning, Controlled Self-Improvement, Electron HUD, and CLI.
