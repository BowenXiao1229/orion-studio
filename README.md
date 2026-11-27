# Orion Studio v1.3 — Open-Source Academic Research Workbench

Orion Studio 是一款基于 **Tauri v2 + React 19 + TypeScript + Rust + SQLite** 构建的本地优先（Local-First）跨学科学术科研桌面工作台，将**多源零登录学术检索、学者追踪、Zotero 7 原生 PDF 精读与安全回写、Idea 灵感库、科研时间轴与实验 SOP/记录中心**融合在轻量流畅的桌面端中。

[![Version](https://img.shields.io/badge/version-1.3.0-2f81f7.svg)]()
[![Stack](https://img.shields.io/badge/Tauri%20v2-React%2019%20%2B%20Rust-orange.svg)]()
[![License](https://img.shields.io/badge/license-MIT-green.svg)](./LICENSE)

---

## v1.3 核心亮点 (What's New in v1.3)

- **全应用高质感微交互与物理动效系统（Motion Polish）**：
  - 引入基于 `motion`（React 19 原生）的弹簧物理动效引擎，全面支持操作系统 `prefers-reduced-motion` 无障碍减弱动效偏好。
  - **动态数值递增（`AnimatedNumber`）**：总看板 KPI、追踪学者/论文统计、未读与星标计数、相关度评分、时间轴倒计时、Zotero 文献与待回写计数均具备 `tabular-nums` 平滑数字递增/滚动过渡。
  - **全局微触感点击涟漪（`GlobalClickRipple`）**：单点事件委托在所有主/次/危险/幽灵按钮、分段切换与侧边导航上呈现 GPU 加速的微距径向波纹与按压反馈。
  - **共享元素滑动指示器（`layoutId`）**：侧边导航高亮条、双模 AI 引擎分段切换、学者追踪与时间轴/灵感库/实验中心子标签均采用弹簧滑移过渡。
  - **页面转场与弹簧浮层（`PageTransition` / `SpringModal` / `SpringDrawer`）**：页面切换柔和淡入微移，弹窗、论文详情抽屉、巡检流式抽屉、GPT 摘要中译与 OA PDF 面板丝滑展开收起。

---

## 核心特性 (Core Features)

### 1. 双模 AI 推理引擎（Dual AI Provider）
所有 AI 科研工作流（**总看板每日科研简报、Native RAG 学者深度巡检、摘要中文翻译、Zotero PDF 多轮伴读、Idea 结构化整理、实验 SOP 优化审阅**）均统一支持以下两种模式，并可在顶栏与模型选择器中一键切换：

- **模式 A：应用内 GPT / ChatGPT 登录（Codex CLI）**
  - 内置 `CodexLoginPanel`，无需手敲终端命令，应用内直接支持：
    - **浏览器 OAuth 登录 ChatGPT**（`codex login`）
    - **设备码登录 (Device Auth)**（`codex login --device-auth`，实时展示可点击验证链接与大号可复制设备码，支持随时取消）
    - **OpenAI API Key 登录 Codex**（通过标准输入安全传递，不落盘至应用数据库）
    - **退出登录**（`codex logout`）与本地模型缓存自动读取
  - 若未安装 Codex CLI，界面会给出 `npm install -g @openai/codex` 引导并支持**一键切换至自定义 API 模式**。
- **模式 B：自定义 API（OpenAI 兼容接口）**
  - 内置快速预设：**OpenAI、DeepSeek、OpenRouter、SiliconFlow、Ollama 本地模型、自定义中转站**。
  - 支持 **`/models` 自动识别模型列表**（含搜索筛选）与**一键测试连接**（含延迟检测与 SSE 流式/非流式自动兼容）。
  - **优雅手动回退（Manual Model Fallback）**：当第三方中转或私有端点禁用 `/models` 或自动识别返回空列表时，界面会明确提示并高亮聚焦**手动填写模型名称**输入框与**「保存到常用模型」**，输入任意 Model ID 即可直接保存、测试并使用。
  - API Key 采用**只写不回显**策略存储于本地 SQLite，可随时覆盖或清除。

### 2. 内置零登录多源学术搜索、OA PDF 与引用引擎
完全使用原生 Rust 实现，**零外部技能依赖、零机构 Cookie/代理依赖、零爬虫登录**：

- **8 大公开学术数据源并发检索与去重**：`PubMed` · `Europe PMC` · `OpenAlex` · `CrossRef` · `arXiv` · `bioRxiv` · `medRxiv` · `Semantic Scholar`。
- **领域路由与多维排序**：支持按 `全领域` / `生物医学` / `CS 与物理` / `预印本` 智能路由，支持 `综合` / `相关性` / `最新` / `被引` 排序，自动标识 `[预印本]` 与 `[已撤稿]`，并采用 DOI/PMID/arXiv 主键 + 首作者姓氏与去停用词标题 Jaccard ≥ 0.90 合并去重（优先保留正式出版元数据）。
- **两阶段 Native RAG 深度巡检**：Stage 1 由原生 Rust 并行拉取学者与主题文献并补全 OA 链接；Stage 2 由所选 AI 模型完成评分、中文摘要与 WHY/HOW/WHAT 综述，并与 Stage 1 真值严格对账，杜绝参考文献幻觉。
- **零登录 OA PDF 瀑布流解析与安全下载**：依次解析 `arXiv` → `Europe PMC` → `NCBI PMC OA (oa.fcgi)` → `Unpaywall v2` → `OpenAlex` → `CrossRef`；下载时强制校验 `%PDF-` 魔数（自动拒收 HTML 登录/付费墙页面），采用原子 `.part` 落盘并输出 SHA-256 校验值。
- **多格式引用导出**：支持 `BibTeX`、`RIS`、`EndNote (.enw)` 及 CrossRef CSL 格式化（`APA`、`Nature`、`IEEE`、`Vancouver`，支持离线优雅降级），一键复制。
- **辅助学术工具接口**：内置 PubMed MeSH 主题词检索、DOI/PMID/PMCID 互转与按标识符真值核验。

### 3. 全流程科研工作台模块
- **总看板 (Dashboard)**：个人科研署名、5 项动态 KPI、研究线分布图表、Zotero/AI 实时状态条与流式 AI 科研简报。
- **学者追踪 (Scholars)**：学者画像与 12 个月发文 Sparkline、多维交互分析图表、论文卡片流、多源实时文献检索、快速捕捉（DOI/PMID/arXiv/标题）与摘要一键中译。
- **Zotero 7 原生伴读与安全回写 (Zotero Reader)**：直读本地 `zotero.sqlite`（只读快照，不锁库），内置 `pdf.js` 划词高亮/批注与 AI 伴读对话；Zotero 运行时自动进入**离线安全回写队列**，关闭 Zotero 后写前自动备份并原子写回，亦支持可选 Zotero Web API v3 实时同步。
- **Idea 灵感库 (Idea Vault)**：全局 `Ctrl+I` 随时闪记、状态流转漏斗、多条合并与 AI 结构化梳理。
- **科研时间轴 (Timeline)**：投稿节点、会议 Deadline、里程碑倒计时与 180 天泳道视图。
- **实验中心 (Lab Center)**：内置 12 份跨学科通用湿/干实验 SOP 模板，支持 Markdown 导入/导出、打印排版、步骤勾选实验记录与 AI 方案排错优化。
- **桌面体验**：深色科研舱 / 浅色实验笔记 / 跟随系统三态主题切换、关闭窗口最小化至系统托盘。

---

## 安装与发布包 (Installation & Releases)

### 直接安装（推荐 · Windows）
前往 GitHub Releases 页面下载最新版 Windows 安装包：
- `Orion Studio_1.3.0_x64-setup.exe`（NSIS 安装程序，支持简体中文 / English 双语安装引导，当前用户安装模式无需管理员权限）

安装完成后首次启动将自动进入配置向导，可设置科研署名、外观主题并选择 **ChatGPT / Codex 登录** 或 **自定义 OpenAI 兼容 API**。

### 从源码构建 (Build from Source)

#### 前置依赖
- **Node.js** `>= 20`（含 `npm`）
- **Rust Toolchain** `>= 1.78`（含 `cargo`）
- **Tauri v2 系统依赖**：
  - Windows: Microsoft Edge WebView2 & Visual Studio C++ Build Tools
  - macOS: Xcode Command Line Tools
  - Linux: `libwebkit2gtk-4.1-dev`, `libappindicator3-dev`, `librsvg2-dev`, `patchelf`
- **可选（使用 GPT / ChatGPT 登录模式时）**：
  ```bash
  npm install -g @openai/codex
  ```
  > 若仅使用自定义 OpenAI 兼容 API（如 OpenAI / DeepSeek / OpenRouter / SiliconFlow / Ollama），**无需**安装 Codex CLI。

#### 本地开发与打包命令

```bash
# 1. 克隆仓库
git clone https://github.com/<your-org>/orion-studio.git
cd orion-studio

# 2. 安装前端依赖
npm ci

# 3. 启动桌面开发模式（前端热重载 + Rust Tauri 后端）
npm run tauri:dev

# 4. 仅校验 TypeScript 类型与前端生产构建
npm run build

# 5. 构建桌面发布安装包（Windows NSIS、macOS DMG/APP、Linux AppImage/DEB）
npm run tauri:build
```

打包产物位于 `src-tauri/target/release/bundle/nsis/`（Windows NSIS 安装程序）。

#### 运行后端单元测试

```bash
cd src-tauri
cargo test
```

---

## 本地数据存储与隔离 (`ORION_DATA_DIR`)

Orion Studio 默认将本地 SQLite 数据库（`orion.db`）与缓存目录（`cache/`）保存在操作系统标准应用数据目录：

- **Windows**: `%LOCALAPPDATA%\OrionStudio\`
- **macOS**: `~/Library/Application Support/OrionStudio/`
- **Linux**: `~/.local/share/OrionStudio/`

如需隔离开发测试环境、运行多套工作区或自定义存储路径，可通过环境变量 `ORION_DATA_DIR` 覆盖数据目录：

```powershell
# Windows PowerShell
$env:ORION_DATA_DIR = "C:\path\to\orion-dev-data"
npm run tauri:dev
```

```bash
# macOS / Linux
ORION_DATA_DIR=/path/to/orion-dev-data npm run tauri:dev
```

---

## 隐私与安全说明

- **100% 本地优先**：所有学者列表、论文记录、Idea、时间轴、实验 SOP 与日志均保存在本机 SQLite，无任何遥测上报或第三方云端账号绑定。
- **密钥最小暴露原则**：Zotero Web API Key、自定义 AI API Key、NCBI Key、Semantic Scholar Key 均采用只写不回显设计；Codex API Key 登录仅通过子进程标准输入管道传递，绝不写入命令行参数、日志或数据库。
- **Zotero 数据库安全**：读取使用独立快照，回写前自动创建带时间戳的本地数据库备份，避免与运行中的 Zotero Desktop 发生 SQLite 锁冲突。

---

## 开源许可 (License)

本项目基于 [MIT License](./LICENSE) 开源发布。
