# Orion Studio

[![Release](https://img.shields.io/badge/release-v1.8.4-2f75c3.svg)](https://github.com/BowenXiao1229/orion-studio/releases/tag/v1.8.4)
[![Platform](https://img.shields.io/badge/platform-Windows%20x64%20%7C%20macOS%20Apple%20Silicon-64748b.svg)](https://github.com/BowenXiao1229/orion-studio/releases/tag/v1.8.4)
[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](./LICENSE)

**English** | [简体中文](README.zh-CN.md)

A unified, local-first cross-platform desktop workspace for academic research. Built with Tauri v2, Rust, React, and SQLite, Orion Studio combines **OrionWork** (Zotero PDF reading & safe write-back, 8-source scholar tracking, daily lab notes with image paste & full archive export, lab expense accounting, research notes, Tri-Engine AI, and flexible cross-device sync) with **OmicWork** (a project-grouped bioinformatics analysis workbench powered by a dual-mode `orion-mcp` stdio + local Streamable HTTP MCP server for Antigravity, Codex CLI, and Claude Code) across **Windows** and **macOS (Apple Silicon)** — with all data owned locally on your machine.

### Product Film (`v1.6.0`)

[![Watch Orion Studio v1.6.0 Launch Film (English, 1080p60)](docs/media/promo-poster-en.png)](https://github.com/BowenXiao1229/orion-studio/releases/download/v1.6.0/orion-studio-promo-en.mp4)

<p align="center">
  <a href="https://github.com/BowenXiao1229/orion-studio/releases/download/v1.6.0/orion-studio-promo-en.mp4"><strong>▶ Watch English Launch Film (1080p60 MP4)</strong></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/BowenXiao1229/orion-studio/releases/download/v1.6.0/orion-studio-promo-zh.mp4">观看中文宣传片 (1080p60 MP4)</a>
  &nbsp;·&nbsp;
  <a href="./promo-video/">Remotion Source</a>
</p>

> **Unified Edition (`v1.8.4`)**: Orion Studio ships as a single unified source-available edition bringing together every capability — **Dual-Mode `OrionWork | OmicWork` Workspace** with a unified drag-resizable sidebar (`180px`–`420px`), session pin/rename/safe dual-mode deletion, a calm Swarm-accented **6-tab Bioinformatics Workbench** with horizontal full-width decision options, file-type filtered result outputs, an animated docked **Built-in AI Drawer** & collapsible **Results Outline**, read-only decision review with reversible change requests, and a built-in **Dual-Mode MCP Server (`orion-mcp` stdio + Local Streamable HTTP)** for Antigravity / Codex / Claude Code; native desktop shell polish with direct AI Engine jumping, left-aligned titlebar menus, and a custom in-app context menu; interactive **Academic Collaboration Network** with zero-flicker node dragging & collision-free spacing; reliable OS-proxy & resumable in-app updater; crisp HiDPI Zotero PDF reading with `Alt` + wheel & macOS trackpad pinch-to-zoom; Tri-Engine AI; ORCID-enriched scholar disambiguation; Lab Quick Notes image paste, SOP batch editing, and full ZIP/PDF/JSON export; Lab Accounting with draft recovery & PDF reports; dual-mode **Cross-Device Sync (Local Sync Folder + Zotero-style WebDAV)**; native **macOS Overlay titlebar & Liquid Glass window adaptation**; and native Windows + macOS Apple Silicon builds.

### What's New in `v1.8.4`

- **OmicWork Session Actions (Pin, Inline Rename & Safe Dual-Mode Delete)**: Added a portal-rendered vertical three-dot menu (`⋮`) on every sidebar session row with persistent SQLite pinning (`pinned` / `pinned_at` with automatic migration and pinned-first sorting), instant inline renaming synchronized live with the open workbench title, and explicit dual-mode deletion (**Delete session only** vs. **Delete with local files**). File deletion previews exact exclusive candidate files and enforces strict containment inside the project workspace while protecting the project root, cross-session shared files, external files, and symlinks/path traversals.
- **Result File Type Filtering & Smooth Panel/Outline Motion**: Added bioinformatics-aware file type filter pills (**All**, **Images**, **PDF**, **Data & Tables**, **Reports & Docs**, **Scripts**, **Other**, supporting compound suffixes like `.csv.gz`/`.vcf.gz`) with live counts, search, and bounded thumbnail caching in `ResultsTab`; added smooth `prefers-reduced-motion`-aware slide/expand animations for both the right-hand **AI Panel** (`OmicWorkAiDrawer`) and the left-hand **Results Outline** (`OmicWorkSidebar`).
- **Desktop Shell Polish & In-App Context Menu**: Clicking the top-right active model pill (or the AI status row in the top-left menu) now jumps straight to **Settings → AI Engine** with smooth scroll and highlight feedback from both OrionWork and OmicWork modes; redesigned the top-left Orion Studio dropdown (plus View/Window menus) into crisp left-aligned desktop menu rows with grouped dividers; suppressed the abrupt WebView2 native browser right-click menu in favor of a lightweight, theme- & language-aware in-app context menu (`Cut` / `Copy` / `Paste` / `Select All`) on editable inputs and selected text.

---

## Workflows

### OmicWork: Bioinformatics Workbench & Dual-Mode MCP

- **Instant mode switching & resizable project tree**: Toggle between `OrionWork` and `OmicWork` in one click from the top-left titlebar pill while keeping a unified drag-resizable sidebar width (`180px`–`420px`, double-click the right edge to reset). Sessions from AI coding harnesses automatically group under their top-level workspace project folder (pin, collapse, search, or create local sessions), keeping subdirectories (`taskDir`) cleanly scoped per session without writing anything into your analysis folder.
- **6-tab human-in-the-loop workbench**:
  - **Overview**: Inline-editable analysis goal and structured decision cards (`Pending` / `Decided` / `Needs changes`). Changing a prior decision automatically cascades `stale` status across dependent downstream results and assets via the built-in DAG engine.
  - **Data / Code / Files**: 4-level anti-cross-talk workspace scanner with one-click clear of scanned entries, strict read-only path sandboxing, and an in-app preview modal supporting high-resolution image zoom, line-numbered code/Markdown viewing, and 50-row paginated CSV/TSV tables.
  - **Results & figures / Notes**: 4-section plain-language milestone reports with inline figure previews, chronological Human/AI notes, one-click **Copy Prompt for AI** for unconsumed UI feedback, and standalone Markdown report export.
- **Dual-mode MCP connectivity**: Connect **Antigravity**, **Codex CLI**, or **Claude Code** via the standalone `orion-mcp` stdio binary (shared SQLite WAL storage; works even when Orion Studio is closed) or the built-in localhost Streamable HTTP MCP server (`127.0.0.1:47891/mcp`) with live UI push notifications.

### Zotero PDF Reader & Safe Write-Back

![Orion Studio Zotero PDF reader and highlight outline](docs/screenshots/zotero-reader.png)

- **Lock-free library reads**: Reads from an isolated read-only snapshot of your local `zotero.sqlite`, so you can browse collections, tags, and full-text PDFs (via embedded `pdf.js`) while Zotero is running.
- **Highlight outline & figure capture**: Double-click a paper to open its highlight outline sidebar, filter by page or color, and jump directly to annotations. Drag across a figure or blank region (hold `Alt` when dragging over text) to crop a high-resolution snapshot for a vision model or save it as an illustrated idea.
- **Safe write-back**: Adding, editing, or deleting highlights queues changes locally whenever Zotero is open. Once Zotero closes, Orion Studio creates a timestamped database backup before applying atomic writes, and also supports syncing via the Zotero Web API v3.

### Scholar Tracking, ORCID Disambiguation & 8-Source Search

![Scholar tracking and publication list](docs/screenshots/scholars.png)

- **Offline journal metrics**: Ships with a built-in journal index covering 22,462 journals with CAS 2025 divisions/Top flags, Clarivate JCR 2024 impact factors, and NLM/PubMed title abbreviations, backed by SQLite caching and OpenAlex fallback. Preprints never display synthetic journal metrics.
- **Strict scholar disambiguation & ORCID enrichment**: Natural-language scholar lookup parses affiliation, field, and English/Chinese names across PubMed, Europe PMC, and OpenAlex with strict given-name clustering and affiliation verification that prevents distinct researchers at the same institution from merging, enriched automatically via **ORCID → OpenAlex** lookups while filtering out non-paper dataset/software records (Figshare, Zenodo). Portrait resolution uses dual-path university/hospital website search with SSRF/dimension checks, and publication triage provides global unread counts, `Shift`-click ranges, and one-click **Mark All Read**.
- **Account-free 8-source search, OA PDFs & citations**: Queries and deduplicates across PubMed, Europe PMC, OpenAlex, CrossRef, arXiv, bioRxiv, medRxiv, and Semantic Scholar in parallel, with validated open-access PDF downloads and citation export in BibTeX, RIS, EndNote, APA, Nature, IEEE, and Vancouver formats.
- **Native RAG patrol & optional local Codex MCP**: Scholar patrol runs on a fast, account-free 6-source Native RAG pipeline by default, and also provides an optional **Local Codex MCP** toggle when Codex CLI is active for users with custom local academic MCP servers.

### Lab Hub: Quick Notes Image Paste, SOPs & Full Record Export

![Daily lab log and quick notes](docs/screenshots/lab-daily.png)

- **Date-based quick notes with clipboard image paste**: Opens on the Today's Lab view to log daily experimental progress and status tags. Type `@` to link records from the same day or reference an SOP protocol as a clickable tag. Paste screenshots, gel/blot photos, or microscopy figures directly with `Ctrl+V` / `Cmd+V`, drag-and-drop image files, or upload via the picker — stored cleanly in local media storage and viewable in a full-screen keyboard-navigable **Image Lightbox**.
- **One-click full lab record export**: Export all or filtered lab records (by date range, Research Line, Quick Notes, Experiment Logs, and/or SOPs) with live item counts into three portable formats:
  - **Markdown + Images Archive (`.zip`)**: Chronological `daily_notes.md`, `experiment_logs.md`, optional `sops/*.md`, and all pasted image files bundled under `images/`.
  - **Publication-Grade PDF Report (`.pdf`)**: Self-contained date-grouped timeline report with embedded images rendered natively via headless Chrome/Edge on both Windows and macOS.
  - **Structured JSON Backup (`.json`)**: Clean machine-readable export with optional base64-embedded images.
- **SOP library & run checklists**: Includes 12 domain-neutral wet-lab and dry-lab SOP templates, supports importing local Markdown protocols, tracks per-step checkboxes and actual run parameters, and exports clean print layouts.

### Cross-Device Sync: Local Sync Folder & Zotero-Style WebDAV (`Windows ↔ macOS`)

- **Dual sync backends sharing one compatible package (`manifest.json` + `orion-sync-data.json` + `media/`)**:
  - **Local Sync Folder**: Zero accounts and zero API keys — pick any local folder synced by **OneDrive**, **iCloud Drive**, **Dropbox**, **Nutstore (坚果云)**, or **Syncthing**.
  - **WebDAV (Zotero-style)**: Connect directly to **Nutstore (坚果云)**, **Nextcloud**, **InfiniCLOUD**, or **Synology NAS WebDAV** without any local cloud-drive client. Automatically appends and manages `/orion-studio/` (auto-`MKCOL`), includes one-click **Verify Server** (with non-destructive read/write probe and package inspection), and offers **During sync (SHA-256 incremental)** or **Database only (skip attachments)** media strategies.
- **Three sync modes & automatic safety backups**:
  - **Smart Sync (default)**: Record-level two-way last-write-wins merge across 13 core business tables with deletion tombstone propagation (`sync_tombstones`) and secondary unique-key deduplication.
  - **Push** / **Pull**: Explicit local-to-remote or remote-to-local sync with confirmation guards.
  - Creates an automatic local SQLite snapshot (`VACUUM INTO`, latest 5 retained) before modifying local state, and supports **Background Auto-Sync** across whichever backend is active: debounced local change push, lightweight `manifest.json` remote polling, window-focus check, startup sync, and bounded flush-on-quit.
- **Reliability & integrity guards**:
  - Blocks selecting Orion Studio's `data_dir` itself or any ancestor/descendant directory in folder mode, writes `orion-sync-data.json` before `manifest.json`, and verifies `manifest.dataSha256` before reading to prevent partial-sync corruption.
  - Uses `.orion-sync.lock` (with 10-minute stale-lock recovery), detects cloud-drive conflict copies and `.icloud` placeholders, and includes rate-limit (`429`/`503`) retries for WebDAV servers.
- **Cross-OS path normalization & strict secret isolation**: Automatically normalizes managed media paths (including Lab Quick Notes pasted images, expense receipts, clips, and avatars) to POSIX relative paths across Windows and macOS, syncing attachments incrementally by SHA-256 hash. AI API keys, WebDAV credentials, and machine-local paths (`zotero_dir`, local CLI paths, sync folder path) are strictly excluded from export.

### Lab Accounting & Research-Line PDF Reports

- **Research-line expense tracking**: Organize reagent, consumable, antibody, kit, equipment, and service purchases under global Research Lines, capturing catalog/SKU numbers, specs, vendor, multi-currency totals, experiment purpose, and links to SOPs or lab logs, with remembered Table/Card view preferences.
- **Product photos & delivery notes**: Paste a vendor product URL to fetch metadata and cache the product photo locally, and attach image or PDF delivery notes via clipboard paste or local upload with instant preview and system open.
- **One-click PDF table & CSV export**: Select one or more Research Lines (or the active filter) to generate clean, CJK-ready landscape or portrait PDF tables with optional thumbnails, delivery-note indicators, notes, and currency subtotals, or export UTF-8 CSV sheets.

### Dashboard, Global Research Lines & Ideas Vault

![Dashboard overview and research line drawer](docs/screenshots/dashboard-lines.png)

- **Cross-module research lines**: Open the right-hand research line drawer from any view to manage topic colors, literature matching keywords, and cross-module counts. Renaming a research line propagates across ideas, timeline milestones, lab records, quick notes, and accounting entries.
- **Customizable navigation & timeline**: Drag and drop sidebar items to reorder your workspace and persist the layout (with one-click reset from Settings or the header menu), alongside a Timeline view for submission deadlines and conference milestones.
- **Ideas vault & themes**: Capture notes from anywhere with `Ctrl+I` (`Cmd+I` on macOS) or send cropped figures directly from the PDF reader into an idea card. Filter ideas across `New`, `Keep`, `Processed`, and `Discarded` states, with a neutral true-black dark theme, a clean light theme, and a `Default` / `Strong` contrast toggle.

![Ideas vault in light theme](docs/screenshots/ideas-light.png)

---

## Download & Install

Download the latest installers from [GitHub Releases (v1.8.4)](https://github.com/BowenXiao1229/orion-studio/releases/tag/v1.8.4):

### Windows (`x64`)

- Installer: `Orion.Studio_1.8.4_x64-setup.exe` (NSIS installer supporting both per-machine installation with UAC elevation and per-user installation without admin privileges; includes an embedded Microsoft Edge WebView2 bootstrapper and English / Simplified Chinese UI).
- **Windows SmartScreen note**: Because this release is not commercially code-signed, Windows Defender SmartScreen may display a warning on first run — click **More info → Run anyway** to continue.

### macOS Apple Silicon (`M1 / M2 / M3 / M4`, macOS 11.0+)

- Disk Image: `Orion.Studio_1.8.4_aarch64.dmg` — open the DMG and drag **Orion Studio.app** into your **Applications** folder.
- **macOS Gatekeeper note (unsigned build)**: Because this release is not notarized with a paid Apple Developer ID, macOS may report *"Orion Studio is damaged and can't be opened"* or block first launch. Clear the quarantine attribute once in Terminal:
  ```bash
  xattr -cr "/Applications/Orion Studio.app"
  ```
  Alternatively, attempt to open the app once, then go to **System Settings → Privacy & Security** and click **Open Anyway**.

---

## Configuration

- **Single instance & in-app direct updates**: Re-launching Orion Studio focuses the existing window instead of spawning duplicate processes or tray icons. Built-in GitHub Releases update check notifies you in the title bar when a newer release is available (with a manual **Check for Updates** trigger in the menu). Clicking **Update Now** downloads the platform installer directly inside the app with live progress, verifies file integrity (size, header, and SHA-256 when provided), silently applies the update, and restarts Orion Studio automatically without redirecting to a browser.
- **macOS native window & Liquid Glass adaptation**: On macOS, Orion Studio uses native traffic lights with an `Overlay` titlebar, rounded window corners, a native macOS menu bar, Liquid Glass–styled floating controls, and a monochrome template menu bar status icon that adapts automatically to light and dark menu bars.
- **Interface language**: Detects your OS language automatically on first launch (`System` / `简体中文` / `English`), and switches immediately without restart in **Settings** (including the desktop system tray menu).
- **Zotero data directory**: On first launch, Orion Studio reads `prefs.js` in your Zotero profile directory to locate the local library automatically. You can set a custom directory or enable Zotero Web API v3 in **Settings**.
- **Cross-Device Sync (optional, 30-second setup)**:
  - **Sync Folder**: Create a dedicated folder inside any cloud drive or sync tool (`OneDrive/OrionStudioSync`, `iCloud Drive/OrionStudioSync`, `Dropbox/OrionStudioSync`, Nutstore, or Syncthing), select it in **Settings → Cross-Device Sync → Sync Folder**, and click **Smart Sync Now**.
  - **WebDAV**: Switch to **WebDAV** in **Settings → Cross-Device Sync**, enter your WebDAV endpoint (e.g., `dav.jianguoyun.com/dav`, Orion automatically manages `/orion-studio/`), username, and password (use an App Password for Nutstore), click **Verify Server**, choose your attachment sync mode, and run **Smart Sync Now**.
- **MCP / OmicWork (optional, 1-click harness setup)**:
  - Open **Settings → MCP / OmicWork** to toggle/configure the built-in Streamable HTTP MCP server (`127.0.0.1:47891/mcp`), inspect the standalone `orion-mcp` stdio binary path, or write MCP configuration & install the `/omicwork` skill for **Antigravity**, **Codex CLI**, or **Claude Code** in one click.
- **Tri-Engine AI backend (optional)**:
  - **Custom OpenAI-compatible API**: Connects to any `/v1` endpoint (OpenAI, Google Gemini AI Studio, DeepSeek, OpenRouter, SiliconFlow, Ollama, etc.) with `/models` discovery, connectivity tests, and multimodal vision support.
  - **Codex CLI**: If `@openai/codex` is installed locally, sign in from the app via browser OAuth, device code, or API key, and optionally enable the **Local Codex MCP** toggle in Scholar Patrol / AI Chat.
  - **Antigravity CLI (Google sign-in · Gemini)**: If the official `agy` CLI is installed locally, sign in via `agy acp --login` to use Gemini models through your Google account without manually managing API keys.

AI and Cross-Device Sync are both completely optional. Without configuring either, Zotero PDF reading and highlight write-back, scholar tracking, 8-source literature search, journal metrics, the Lab Hub (with image paste & ZIP/PDF/JSON export), Lab Accounting, and the Ideas Vault all work offline or directly against public APIs.

---

## Building from Source

Prerequisites:

- Node.js `>= 20`
- Rust `>= 1.78`
- **Windows**: Microsoft Edge WebView2 and Visual Studio C++ Build Tools
- **macOS**: Xcode Command Line Tools (`xcode-select --install`)

```bash
git clone https://github.com/BowenXiao1229/orion-studio.git
cd orion-studio
npm ci

# Run in development mode
npm run tauri:dev

# Type-check and bundle the frontend only
npm run build

# Build native installers:
# - Windows NSIS: src-tauri/target/release/bundle/nsis/
# - macOS DMG:    src-tauri/target/release/bundle/dmg/
npm run tauri:build

# Run Rust unit tests
cd src-tauri && cargo test --lib
```

## Local Data & Privacy

By default, `orion.db`, local media (`media/lab_notes/`, `media/expenses/`, `media/clips/`), pre-sync backups (`backups/`), and caches are stored in:

- **Windows**: `%LOCALAPPDATA%\OrionStudio\`
- **macOS**: `~/Library/Application Support/OrionStudio/`
- **Linux**: `~/.local/share/OrionStudio/`

During development or testing, set `ORION_DATA_DIR` to point to an isolated directory so your primary library stays untouched:

```powershell
# PowerShell (Windows)
$env:ORION_DATA_DIR = "C:\path\to\orion-dev-data"
npm run tauri:dev
```

```bash
# Bash / Zsh (macOS / Linux)
ORION_DATA_DIR="$HOME/orion-dev-data" npm run tauri:dev
```

- Zero telemetry and no required cloud account; all application data lives in local SQLite.
- OmicWork projects and sessions are stored strictly locally in SQLite (excluded from cross-device sync); Orion Studio never copies bioinformatics datasets or writes metadata files into your analysis workspace folders.
- API keys are stored write-only without being echoed back to the UI; Codex API keys are passed strictly over stdin; API keys and machine-local paths are strictly excluded from sync folder exports.
- Zotero reads and writes are strictly separated: reads use database snapshots, and direct writes create a timestamped backup first.

---

## Data Credits & License

The offline journal metrics index is compiled from public MIT-licensed Chinese Academy of Sciences (CAS 2025) journal division and Clarivate JCR (2024) datasets, the U.S. National Library of Medicine public-domain `J_Medline.txt` title abbreviation table, and public APIs from OpenAlex, PubMed, Europe PMC, CrossRef, arXiv, bioRxiv, medRxiv, and Semantic Scholar.

Licensed under the [MIT + NO CLAUDE License (`MITNC-1.0`)](./LICENSE) (source-available).
