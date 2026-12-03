# Orion Studio

[![Release](https://img.shields.io/badge/release-v1.6.0-2f75c3.svg)](https://github.com/BowenXiao1229/orion-studio/releases/tag/v1.6.0)
[![Platform](https://img.shields.io/badge/platform-Windows%20x64%20%7C%20macOS%20Apple%20Silicon-64748b.svg)](https://github.com/BowenXiao1229/orion-studio/releases/tag/v1.6.0)
[![License](https://img.shields.io/badge/license-MIT-2ea043.svg)](./LICENSE)

**English** | [简体中文](README.zh-CN.md)

A unified, local-first cross-platform desktop workspace for academic research. Built with Tauri v2, Rust, React, and SQLite, Orion Studio combines Zotero PDF reading & safe write-back, 8-source scholar tracking, daily lab notes with image paste & full archive export, lab expense accounting, research notes, Tri-Engine AI, and optional Google Drive cross-platform sync across **Windows** and **macOS (Apple Silicon)** — with all data owned locally on your machine.

### Product Film (`v1.6.0`)

[![Watch Orion Studio v1.6.0 Launch Film (English, 1080p60)](docs/media/promo-poster-en.png)](https://github.com/BowenXiao1229/orion-studio/releases/download/v1.6.0/orion-studio-promo-en.mp4)

<p align="center">
  <a href="https://github.com/BowenXiao1229/orion-studio/releases/download/v1.6.0/orion-studio-promo-en.mp4"><strong>▶ Watch English Launch Film (1080p60 MP4)</strong></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/BowenXiao1229/orion-studio/releases/download/v1.6.0/orion-studio-promo-zh.mp4">观看中文宣传片 (1080p60 MP4)</a>
  &nbsp;·&nbsp;
  <a href="./promo-video/">Remotion Source</a>
</p>

> **Unified Edition (`v1.6.0`)**: Starting with v1.6.0, Orion Studio ships as a single unified open-source edition bringing together every capability — Tri-Engine AI, optional local Codex MCP, ORCID-enriched scholar disambiguation, Lab Quick Notes image paste & full ZIP/PDF/JSON export, Google Drive cross-platform sync, and native Windows + macOS Apple Silicon builds.

---

## Workflows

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

### Google Drive Cross-Platform Sync (`Windows ↔ macOS`)

- **Bring-your-own OAuth, zero vendor lock-in**: Connects directly to your own Google Drive (`Orion Studio Sync/` folder) using RFC 8252 loopback OAuth 2.0 + PKCE with your own Desktop OAuth Client ID & Secret. No third-party relay servers.
- **Three sync modes & automatic safety backups**:
  - **Smart Merge (default)**: Record-level two-way last-write-wins merge across 13 user tables with tombstone deletion propagation and secondary unique-key deduplication.
  - **Push** / **Pull**: Explicit local-to-cloud or cloud-to-local sync with confirmation guards.
  - Creates an automatic local SQLite snapshot (`VACUUM INTO`, latest 5 retained) before modifying local state, and supports optional **Auto-sync on startup**.
- **Cross-OS path normalization & incremental media**: Automatically normalizes local media paths (including Lab Quick Notes pasted images, expense receipts, and clips) to POSIX relative paths across Windows and macOS, syncing attachments incrementally by SHA-256 hash.
- **Strict secret isolation**: Your OAuth credentials and refresh tokens are encrypted locally with ChaCha20-Poly1305 (`<data_dir>/.local_key`) and **never uploaded**. AI API keys and machine-specific paths (`zotero_dir`, local CLI paths) are strictly excluded from cloud sync.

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

Download the latest installers from [GitHub Releases (v1.6.0)](https://github.com/BowenXiao1229/orion-studio/releases/tag/v1.6.0):

### Windows (`x64`)

- Installer: `Orion Studio_1.6.0_x64-setup.exe` (NSIS installer supporting both per-machine installation with UAC elevation and per-user installation without admin privileges; includes an embedded Microsoft Edge WebView2 bootstrapper and English / Simplified Chinese UI).
- **Windows SmartScreen note**: Because this open-source release is not commercially code-signed, Windows Defender SmartScreen may display a warning on first run — click **More info → Run anyway** to continue.

### macOS Apple Silicon (`M1 / M2 / M3 / M4`, macOS 11.0+)

- Disk Image: `Orion Studio_1.6.0_aarch64.dmg` — open the DMG and drag **Orion Studio.app** into your **Applications** folder.
- **macOS Gatekeeper note (unsigned open-source build)**: Because this release is not notarized with a paid Apple Developer ID, macOS may report *"Orion Studio is damaged and can't be opened"* or block first launch. Clear the quarantine attribute once in Terminal:
  ```bash
  xattr -cr "/Applications/Orion Studio.app"
  ```
  Alternatively, attempt to open the app once, then go to **System Settings → Privacy & Security** and click **Open Anyway**.

---

## Configuration

- **Single instance & GitHub update check**: Re-launching Orion Studio focuses the existing window instead of spawning duplicate processes or tray icons. Built-in GitHub Releases update check notifies you in the title bar when a newer release is available (with a manual **Check for Updates** trigger in the menu).
- **Interface language**: Detects your OS language automatically on first launch (`System` / `简体中文` / `English`), and switches immediately without restart in **Settings** (including the desktop system tray menu).
- **Zotero data directory**: On first launch, Orion Studio reads `prefs.js` in your Zotero profile directory to locate the local library automatically. You can set a custom directory or enable Zotero Web API v3 in **Settings**.
- **Google Drive Sync (optional, 3-minute setup)**:
  1. Open [Google Cloud Console](https://console.cloud.google.com/), create a project, and enable the **Google Drive API**.
  2. Configure **OAuth consent screen** (`External`) and add your own Google account under **Test users**.
  3. Under **Credentials → Create Credentials → OAuth client ID**, choose **Desktop app**, then copy the **Client ID** and **Client Secret**.
  4. Paste them into **Settings → Google Drive Sync**, click **Save**, and click **Connect Google Drive** to authorize via browser loopback.
- **Tri-Engine AI backend (optional)**:
  - **Custom OpenAI-compatible API**: Connects to any `/v1` endpoint (OpenAI, Google Gemini AI Studio, DeepSeek, OpenRouter, SiliconFlow, Ollama, etc.) with `/models` discovery, connectivity tests, and multimodal vision support.
  - **Codex CLI**: If `@openai/codex` is installed locally, sign in from the app via browser OAuth, device code, or API key, and optionally enable the **Local Codex MCP** toggle in Scholar Patrol / AI Chat.
  - **Antigravity CLI (Google sign-in · Gemini)**: If the official `agy` CLI is installed locally, sign in via `agy acp --login` to use Gemini models through your Google account without manually managing API keys.

AI and Google Drive sync are both completely optional. Without configuring either, Zotero PDF reading and highlight write-back, scholar tracking, 8-source literature search, journal metrics, the Lab Hub (with image paste & ZIP/PDF/JSON export), Lab Accounting, and the Ideas Vault all work offline or directly against public APIs.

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
- API keys are stored write-only without being echoed back to the UI; Codex API keys are passed strictly over stdin; Google Drive OAuth credentials & tokens are encrypted at rest with ChaCha20-Poly1305 and never uploaded.
- Zotero reads and writes are strictly separated: reads use database snapshots, and direct writes create a timestamped backup first.

---

## Data Credits & License

The offline journal metrics index is compiled from public MIT-licensed Chinese Academy of Sciences (CAS 2025) journal division and Clarivate JCR (2024) datasets, the U.S. National Library of Medicine public-domain `J_Medline.txt` title abbreviation table, and public APIs from OpenAlex, PubMed, Europe PMC, CrossRef, arXiv, bioRxiv, medRxiv, and Semantic Scholar.

Licensed under the [MIT License](./LICENSE).
