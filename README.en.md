# agy-codex-mcp · SideDesk (`v0.2.0`)

[中文](./README.md) | **English**

A lightweight 1v1 side-panel plugin built natively on Google Antigravity's **MCP App (`aux_pane`)** specification. Connect your local official **OpenAI Codex CLI** or any standard **OpenAI-compatible HTTP API** (DeepSeek, OpenRouter, SiliconFlow, local Ollama, etc.). By default, all file edits run inside a physically isolated shadow workspace and are only written back to your real project after you inspect the red/green Unified Diff.

---

## Background & Why This Exists

1. **Built out of pure frustration with stock GPT / Codex clients**:
   Honestly, the main reason this plugin exists is how infuriating the default Codex / GPT workflow can get:
   - You ask a casual design question, and it goes full "over-eager engineering assistant" mode—scanning your entire repo and dumping a 1-2-3 action plan before answering a single sentence;
   - Five or six turns in, it forgets your persona, tone, and project rules completely;
   - Bloated default startup loads slow down every turn, high reasoning levels sit in a silent black box (leaving you wondering if it's thinking or hung), and letting it loose directly in your real repo means one bad edit wrecks your working tree with no clean undo;
   - Yet its backend auditing and coding muscle are still too useful to abandon—canceling the subscription feels wasteful, using it raw raises blood pressure. So I built it a proper cage: **isolated shadow workspace by default + red/green Diff review before touching disk + periodic persona/memory re-anchoring + two-click global emergency kill switch**.
2. **Design inspiration & why it's 100% native MCP App (zero ToS risk)**:
   I'm just a hobbyist tinkering with AI-assisted coding—not a hardcore systems guru. Early on I tried and drew inspiration from community multi-agent workbenches, side panels, and local MCP bridges. However, **reverse-proxying, packet-sniffing, or wrapping an editor's internal CLI / subscription OAuth tokens inside third-party shells carries serious ToS / account-ban risk** (and multi-agent group chats mostly just burn quota). Rather than risking my account, I rebuilt a clean, minimal **1v1 side-panel + shadow-review** setup from scratch with AI assistance, **100% following Antigravity's official public MCP App specification**.
3. **Version note (`v0.2.0`)**:
   Started as a personal daily-driver tool built on Node.js and `@modelcontextprotocol/ext-apps`. Starting with `v0.2.0`, SideDesk adds a persistent `codex app-server --stdio` daemon transport, an on-demand paginated execution trace tool (`sidedesk_job_trace`), and prebuilt zero-`npm install` GitHub Release archives. Shared openly in case anyone else has suffered the same pain—feedback and PRs welcome.

---

## Key Features

- **Dual-Engine Runtime (Zero Proxy, Zero Credential Wrapping)**
  - **Local Codex CLI (Persistent App-Server Engine)**: Auto-detects official local `codex` installations (Windows Store app, Codex Desktop unpacked CLI, or global CLI) and reuses your local official login. Runs on a persistent `codex app-server --stdio` JSON-RPC daemon for zero cold-start multi-turn sessions, live streaming deltas, graceful `turn/interrupt` cancellation, and live model/quota sync—with automatic fallback to `codex exec` on older versions. Supports `service_tier="fast"` acceleration and clean isolated config launch.
  - **Generic OpenAI-Compatible API**: Configurable `Base URL`, `API Key`, and model name (with quick presets for DeepSeek, OpenRouter, SiliconFlow, and local Ollama), streaming SSE + collapsible `reasoning_content` thought chains, and a workspace-locked lightweight file tool loop.
- **Physical Shadow Isolation & One-Click Undo**
  - Edits run inside `${PLUGIN_DATA}/shadows/` by default (with automatic circuit breakers at `5,000` files / `200 MB` and zero-copy skipping of heavy folders like `.git`, `node_modules`, `.venv`, and `dist`).
  - Inspect per-file red/green Unified Diffs in the **Review** tab, with source conflict pre-check, automatic pre-apply snapshots, **one-click byte-exact undo**, and discard.
- **Three Permission Capsules & Optional Turbo Direct Mode**
  - Clean segmented controls for **File Scope** (`read-only` / `shadow` / `direct`), **Commands** (`auto` / `disabled`), and **Network** (`allow` / `deny`). Switch to **Turbo Direct** when working on huge repos or running full local toolchains, backed by a two-stage global emergency kill switch.
- **On-Demand Paginated Execution Trace (Zero Context Bloat)**
  - Main-chat agents can call `sidedesk_job_trace` with `types` filters (`command` / `file` / `tool` / `reasoning` / `error` / `message` / `system`) and `offset` / `limit` pagination to inspect command exit codes, truncated stdout/stderr, and file-change details on demand—strictly redacted and never flooding main chat context.
- **Clean 1v1 Side-Panel Workspace**
  - Custom personas, toggleable long-term memories, anti-drift periodic persona re-anchoring, image attachments, topic rename / Markdown export / in-place compression & summary handoff, and Light Parchment / Dark Warm-Charcoal themes.
  - Live 5-hour / weekly Codex quota pill & per-topic context window gauge (preferring persistent `app-server` live data with fallback to local `.jsonl` / `.jsonl.zst` session logs).

---

## Installation & Usage

### Prerequisites
- Google Antigravity (with MCP Apps `aux_pane` support)
- Node.js `>= 20`
- Git (used inside shadow workspaces to compute Unified Diffs)
- *(Optional)* For Codex CLI mode, install the official `codex` CLI / Desktop app and complete sign-in once locally.

### Option 1: Prebuilt Release Archive (Recommended, No `npm install`)

Download the prebuilt package for your platform from [Releases](https://github.com/Yuansamas3/agy-codex-mcp/releases) (includes the compiled single-file UI `app/dist/app.html` and all pure-JS runtime `node_modules`—no `npm install` required):

- **Windows**: Download `agy-codex-mcp-vX.Y.Z-windows.zip` and extract so the plugin resides at `%USERPROFILE%\.gemini\config\plugins\agy-codex-mcp`
- **macOS / Linux**: Download `agy-codex-mcp-vX.Y.Z-macos-linux.tar.gz` (pre-configured for `launch.sh` with executable permissions) and extract into `~/.gemini/config/plugins/`

### Option 2: Clone from Source (Development / Customization)

**Windows (PowerShell):**
```powershell
git clone https://github.com/Yuansamas3/agy-codex-mcp.git "$HOME\.gemini\config\plugins\agy-codex-mcp"
cd "$HOME\.gemini\config\plugins\agy-codex-mcp"
npm install
```

**macOS / Linux:**
```bash
git clone https://github.com/Yuansamas3/agy-codex-mcp.git ~/.gemini/config/plugins/agy-codex-mcp
cd ~/.gemini/config/plugins/agy-codex-mcp
chmod +x bin/launch.sh
npm install
```
> **macOS / Linux launcher note**: The repository's default `mcp_config.json` uses the Windows launcher (`cmd /d /c ${PLUGIN_ROOT}/bin/launch.cmd`). On macOS / Linux (when cloning from source), update `mcp_config.json` to:
> ```json
> {
>   "mcpServers": {
>     "sidedesk": {
>       "command": "/bin/sh",
>       "args": ["${PLUGIN_ROOT}/bin/launch.sh", "--data_dir=${PLUGIN_DATA}"]
>     }
>   }
> }
> ```

### Opening the Panel
After installation, refresh or restart `agy-codex-mcp_sidedesk` in Antigravity's **MCP Servers** settings, or simply type in chat:
> `Open SideDesk`

The 1v1 side-panel workspace will open in the right-hand `aux_pane`.

*(Tip: To keep shadow copies off your system drive, you can symlink / Junction both the plugin directory and `~/.gemini/antigravity/plugin_data/agy-codex-mcp` to another drive.)*

---

## Development & Verification Scripts

```bash
# Rebuild the single-file MCP App frontend (app/dist/app.html)
npm run build:app

# Run backend, persistent app-server, quota, and red-team security E2E tests
npm run test:e2e

# Run headless Chrome 360px narrow-pane layout & strict CSP verification
npm run verify:app
```

---

## Security & Compliance Disclaimer

1. **Compliance Boundary**: This plugin runs strictly within Antigravity's official public local MCP App mechanism. It **never reverse-proxies, intercepts, extracts, or wraps private OAuth credentials or session tokens from Antigravity (`agy`) or any third-party client**.
2. **Data & Secret Isolation**: All session state, shadow workspaces, and user-provided third-party API keys are stored locally in `${PLUGIN_DATA}` only (zero telemetry or external upload). Raw API keys are completely invisible to Model Tools and are only displayed in masked form in the UI.
3. **Use at Your Own Risk**: Enabling **Direct (`turbo-direct`)** mode lets the underlying engine read, write, and execute commands directly in your real project directory without shadow isolation. Use it cautiously under version control (Git). This software is provided "AS IS" under the MIT License; the author assumes no liability for code changes, quota consumption, or data loss.

---

## License

[MIT](./LICENSE)
