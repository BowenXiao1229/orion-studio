# Orion Studio

[![Release](https://img.shields.io/badge/release-v1.5.8-2f75c3.svg)](https://github.com/NewYunming/orion-studio/releases/tag/v1.5.8)
[![Platform](https://img.shields.io/badge/platform-Windows%20x64-64748b.svg)](https://github.com/NewYunming/orion-studio/releases/tag/v1.5.8)
[![License](https://img.shields.io/badge/license-MIT-2ea043.svg)](./LICENSE)

**English** | [简体中文](README.zh-CN.md)

A local-first desktop workspace for academic research. Built with Tauri v2, Rust, React, and SQLite, it combines Zotero PDF reading, scholar tracking, daily lab logs, lab expense accounting, and research notes in a single native client with all data stored locally.

![Orion Studio Zotero PDF reader and highlight outline](docs/screenshots/zotero-reader.png)

## Workflows

### Zotero PDF Reader & Safe Write-Back

- **Lock-free library reads**: Reads from an isolated read-only snapshot of your local `zotero.sqlite`, so you can browse collections, tags, and full-text PDFs (via embedded `pdf.js`) while Zotero is running.
- **Highlight outline & figure capture**: Double-click a paper to open its highlight outline sidebar, filter by page or color, and jump directly to annotations. Drag across a figure or blank region (hold `Alt` when dragging over text) to crop a high-resolution snapshot for a vision model or save it as an illustrated idea.
- **Safe write-back**: Adding, editing, or deleting highlights queues changes locally whenever Zotero is open. Once Zotero closes, Orion Studio creates a timestamped database backup before applying atomic writes, and also supports syncing via the Zotero Web API v3.

### Scholar Tracking, Journal Metrics & Multi-Source Search

![Scholar tracking and publication list](docs/screenshots/scholars.png)

- **Offline journal metrics**: Ships with a built-in journal index covering 22,462 journals with CAS 2025 divisions/Top flags, Clarivate JCR 2024 impact factors, and NLM/PubMed title abbreviations, backed by SQLite caching and OpenAlex fallback. Preprints never display synthetic journal metrics.
- **Strict scholar matching, institutional avatars & accurate unread triage**: Natural-language scholar lookup parses affiliation, field, and English/Chinese names across PubMed, Europe PMC, and OpenAlex with strict author-name, ORCID, and affiliation verification that blocks homonym mix-ups and filters non-paper dataset/software repositories (such as Figshare and Zenodo). Portrait resolution adds dual-path university/hospital website search (direct + AI-assisted) with SSRF/dimension checks and source badges, while publication triage supports accurate global unread counts, `Shift`-click ranges, and one-click **Mark All Read**.
- **Account-free 8-source search & OA PDFs**: Queries and deduplicates across PubMed, Europe PMC, OpenAlex, CrossRef, arXiv, bioRxiv, medRxiv, and Semantic Scholar in parallel, with validated open-access PDF downloads and citation export in BibTeX, RIS, EndNote, APA, Nature, IEEE, and Vancouver formats.

### Lab Hub: Daily Logs & SOPs

![Daily lab log and quick notes](docs/screenshots/lab-daily.png)

- **Date-based lab logs**: Opens on the Today's Lab view to log daily experimental progress and status tags. Type `@` to link records from the same day or reference an SOP protocol as a clickable tag.
- **SOP library & run checklists**: Includes 12 wet-lab and dry-lab SOP templates, supports importing local Markdown protocols, tracks per-step checkboxes and actual run parameters, and exports clean print layouts.

### Lab Accounting & Research-Line PDF Reports

- **Research-line expense tracking**: Organize reagent, consumable, antibody, kit, equipment, and service purchases under global Research Lines, capturing catalog/SKU numbers, specs, vendor, multi-currency totals, experiment purpose, and links to SOPs or lab logs, with remembered Table/Card view preferences.
- **Product photos & delivery notes**: Paste a vendor product URL to fetch metadata and cache the product photo locally, and attach image or PDF delivery notes via clipboard paste or local upload with instant preview and system open.
- **One-click PDF table & CSV export**: Select one or more Research Lines (or the active filter) to generate clean, CJK-ready landscape or portrait PDF tables with optional thumbnails, delivery-note indicators, notes, and currency subtotals, or export UTF-8 CSV sheets.

### Dashboard & Global Research Lines

![Dashboard overview and research line drawer](docs/screenshots/dashboard-lines.png)

- **Cross-module research lines**: Open the right-hand research line drawer from any view to manage topic colors, literature matching keywords, and cross-module counts. Renaming a research line propagates across ideas, timeline milestones, lab records, quick notes, and accounting entries.
- **Customizable navigation**: Drag and drop sidebar items to reorder your workspace and persist the layout (with one-click reset from Settings or the header menu), alongside a Timeline view for submission deadlines and conference milestones.

### Ideas Vault, True-Black Dark Theme & Contrast

![Ideas vault in light theme](docs/screenshots/ideas-light.png)

Capture notes from anywhere with `Ctrl+I` or send cropped figures directly from the PDF reader into an idea card. Filter ideas across `New`, `Keep`, `Processed`, and `Discarded` states, with a neutral true-black dark theme, a clean light theme, and a `Default` / `Strong` contrast toggle across the entire UI and charts.

---

## Download & Install

Download the latest Windows installer from [GitHub Releases (v1.5.8)](https://github.com/NewYunming/orion-studio/releases/tag/v1.5.8):

- `Orion Studio_1.5.8_x64-setup.exe` (NSIS installer supporting both per-machine installation with UAC elevation and per-user installation without admin privileges on standard accounts; includes an embedded Microsoft Edge WebView2 bootstrapper and English / Simplified Chinese UI)
- **Windows SmartScreen note**: Because this open-source release is not commercially code-signed, Windows Defender SmartScreen may display a warning on first run — click **More info → Run anyway** to continue.

## Configuration

- **Single instance & GitHub update check**: Re-launching Orion Studio focuses the existing window instead of spawning duplicate processes or tray icons. The Open-Source Edition checks GitHub Releases automatically in the background (with a manual **Check for Updates** trigger in the title bar menu) and surfaces an update button in the title bar when a newer release is available.
- **Interface language**: Detects your OS language automatically on first launch (`System` / `简体中文` / `English`), and switches immediately without restart in **Settings** (including the desktop system tray menu).
- **Zotero data directory**: On first launch, Orion Studio reads `prefs.js` in your Zotero profile directory to locate the local library automatically. You can set a custom directory or enable Zotero Web API v3 in **Settings**.
- **AI backend (optional, three modes)**:
  - **Custom OpenAI-compatible API**: Connects to any `/v1` endpoint (OpenAI, Google Gemini AI Studio, DeepSeek, OpenRouter, SiliconFlow, Ollama, etc.) with `/models` discovery, connectivity tests, and multimodal vision support.
  - **Codex CLI**: If `@openai/codex` is installed locally, you can sign in from the app via browser OAuth, device code, or an API key.
  - **Antigravity CLI (Google sign-in · Gemini)**: If the official `agy` CLI is installed locally, sign in via `agy acp --login` to use Gemini models through your Google account without manually managing API keys.

AI is entirely optional. Without configuring a model, Zotero PDF reading and highlight write-back, scholar tracking, 8-source literature search, journal metrics, the Lab Hub, Lab Accounting, and the Ideas Vault all work offline or directly against public APIs.

---

## Building from Source

Prerequisites:

- Node.js `>= 20`
- Rust `>= 1.78`
- Windows: Microsoft Edge WebView2 and Visual Studio C++ Build Tools

```bash
git clone https://github.com/NewYunming/orion-studio.git
cd orion-studio
npm ci

# Run in development mode
npm run tauri:dev

# Type-check and bundle the frontend only
npm run build

# Build the Windows NSIS installer (output in src-tauri/target/release/bundle/nsis/)
npm run tauri:build

# Run Rust unit tests
cd src-tauri && cargo test --lib
```

## Local Data & Privacy

By default, `orion.db` and local caches are stored in:

- **Windows**: `%LOCALAPPDATA%\OrionStudio\`
- **macOS**: `~/Library/Application Support/OrionStudio/`
- **Linux**: `~/.local/share/OrionStudio/`

During development or testing, set `ORION_DATA_DIR` to point to an isolated directory so your primary library stays untouched:

```powershell
$env:ORION_DATA_DIR = "C:\path\to\orion-dev-data"
npm run tauri:dev
```

- No telemetry and no required cloud account; all application data lives in local SQLite.
- API keys are stored write-only without being echoed back to the UI; Codex API keys are passed strictly over stdin.
- Zotero reads and writes are strictly separated: reads use database snapshots, and direct writes create a timestamped backup first.

---

## Data Credits & License

The offline journal metrics index is compiled from public MIT-licensed Chinese Academy of Sciences (CAS 2025) journal division and Clarivate JCR (2024) datasets, the U.S. National Library of Medicine public-domain `J_Medline.txt` title abbreviation table, and public APIs from OpenAlex, PubMed, Europe PMC, CrossRef, arXiv, bioRxiv, medRxiv, and Semantic Scholar.

Licensed under the [MIT License](./LICENSE).
