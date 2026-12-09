# Orion Studio

[![Release](https://img.shields.io/badge/release-v1.7.0-2f75c3.svg)](https://github.com/BowenXiao1229/orion-studio/releases/tag/v1.7.0)
[![Platform](https://img.shields.io/badge/platform-Windows%20x64%20%7C%20macOS%20Apple%20Silicon-64748b.svg)](https://github.com/BowenXiao1229/orion-studio/releases/tag/v1.7.0)
[![License](https://img.shields.io/badge/license-MIT-2ea043.svg)](./LICENSE)

[English](README.md) | **简体中文**

面向日常科研工作的本地优先（Local-First）跨平台桌面工作台。基于 Tauri v2、Rust、React 与 SQLite 构建，把 Zotero PDF 伴读与安全回写、8 源学者论文追踪、支持贴图与全量导出的实验中心、实验记账、研究灵感、三引擎 AI 与双模式跨端同步（**本地同步文件夹** + 仿 Zotero **WebDAV**）整合在一个原生客户端里，原生支持 **Windows** 与 **macOS（Apple Silicon）**，所有数据保存在本机。

### 官方宣传片（`v1.6.0`）

[![点击观看 Orion Studio v1.6.0 官方宣传片（中文版，1080p60）](docs/media/promo-poster-zh.png)](https://github.com/BowenXiao1229/orion-studio/releases/download/v1.6.0/orion-studio-promo-zh.mp4)

<p align="center">
  <a href="https://github.com/BowenXiao1229/orion-studio/releases/download/v1.6.0/orion-studio-promo-zh.mp4"><strong>▶ 观看中文宣传片 (1080p60 MP4)</strong></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/BowenXiao1229/orion-studio/releases/download/v1.6.0/orion-studio-promo-en.mp4">Watch English Version (1080p60 MP4)</a>
  &nbsp;·&nbsp;
  <a href="./promo-video/">Remotion 宣传片源码</a>
</p>

> **统一发行版（`v1.7.0`）**：Orion Studio 以单一统一开源版本发布，完整集成 **支持系统代理、断点续传与草稿门控发布的可靠应用内更新**、学者追踪 **交互式学术关系网**、实验记账 **未保存新建账目草稿提示与暂存恢复**、高清锐利 Zotero PDF 伴读（支持 **Alt + 鼠标滚轮与 macOS 触控板双指缩放**）、三引擎 AI、可选本地 Codex MCP、ORCID 增强学者消歧、实验中心随手记贴图 / **SOP 批量编辑与删除** / ZIP·PDF·JSON 全量导出、双模式 **跨设备同步（本地同步文件夹 + 仿 Zotero WebDAV，完整支持研究线同步与后台自动同步）**、macOS 原生 **Overlay 标题栏与 Liquid Glass 窗口控件适配**（含单色模板菜单栏状态图标）、支持 **存储占用可视化分析、无用缓存清理与 5 秒倒计时本地数据重置** 的全新设置中心、精细化文献发表时间展示，以及 Windows 与 macOS Apple Silicon 双平台原生安装包。

### `v1.7.0` 更新亮点

- **应用内更新全面加固 —— 系统代理适配、断点续传下载与草稿门控发布**：重构应用内更新下载链路与弹窗体验，彻底解决部分网络环境下更新卡住或下载失败的问题。桌面端自动识别 Windows 系统代理（注册表 `ProxyEnable`/`ProxyServer` 及 WinHTTP PAC）与 macOS 系统代理（`scutil --proxy`），安全跳过不兼容的 `socks` 环境变量并支持 **代理 → 直连** 自动回退；放行 GitHub Releases 对应的 Azure Blob 与 S3 资产重定向域名，新增免 API 限流的 GitHub 网页回退与架构感知安装包匹配；采用多路线自动重试、持久化 `.part` 文件 HTTP `Range`（`206`）断点续传、响应头与卡顿超时控制、即时取消、落盘 SHA-256 校验与 Windows Defender 兼容重命名；更新弹窗新增连接中不确定进度条、实时路线/重试状态提示、随时转浏览器下载及「定位安装包」入口；同时将 GitHub Actions 发布流水线升级为草稿门控发布（`prepare-release` → `build-release` → `publish-release`），确保 Windows 与 macOS 安装包全部上传完成后再正式公开版本。
- **学者追踪 —— 学术关系网与统计图表 React/ECharts 稳定性修复**：修复进入「关系网」视图或在加载、筛选、范围与空状态切换时触发的 `NotFoundError: Failed to execute 'removeChild' on 'Node'` 崩溃问题。将 `ScholarNetworkView` 与 `ScholarAnalytics` 中的 ECharts 挂载容器彻底隔离为常驻空叶节点 DOM，与 React 加载/空状态及悬浮提示浮层完全解耦（防止 `zrender` 销毁时清空 React 托管子节点），在 `ScholarsPage` 中增加初始加载状态门控与 `filtered_out` 空态兜底，并全面加固 ECharts、`ResizeObserver` 与 React StrictMode 生命周期管理。

---

## 主要工作流

### Zotero PDF 伴读与安全回写

![Orion Studio Zotero PDF 伴读](docs/screenshots/zotero-reader.png)

- **不锁库读取**：从本地 `zotero.sqlite` 创建独立只读快照，Zotero 运行期间照常浏览目录、标签与全文 PDF（内置 `pdf.js`）。
- **高亮大纲与图表框选**：双击文献可切换至高亮大纲侧栏，按页码或颜色筛选并跳转定位；在图表或空白区域直接鼠标左键框选（覆盖文字区域时按住 `Alt` 拖动），即可裁剪高清截图发送给视觉模型或存为带图 Idea。
- **安全回写机制**：新增、编辑或删除高亮时，若 Zotero 正在运行则先进入本地离线待写队列；关闭 Zotero 后自动生成带时间戳的数据库备份再执行原子写回，也支持通过 Zotero Web API v3 同步。

### 学者追踪、ORCID 消歧与 8 源文献检索

![学者追踪与论文清单](docs/screenshots/scholars.png)

- **离线期刊分区与影响因子**：内置离线期刊指标字典（覆盖 22,462 本期刊的中科院 2025 分区 / Top 标识与 JCR 2024 影响因子、NLM/PubMed 期刊缩写映射），并结合 SQLite 缓存与 OpenAlex 兜底，预印本不展示虚假指标。
- **严格学者消歧与 ORCID 增强**：支持自然语言描述检索学者（自动拆解机构、方向与中英文姓名查询 PubMed / Europe PMC / OpenAlex），内置严格姓名聚类与机构匹配校验，防止同单位同名不同人误合并，并通过 **ORCID → OpenAlex** 自动补全学者档案，过滤 Figshare / Zenodo 等非论文数据集与代码条目；头像补全支持官网双路径检索与安全尺寸校验；论文清单支持全库准确未读计数、`Shift` 范围选择与一键「全部已读」。
- **免登录 8 源检索、OA PDF 与引用导出**：内置 PubMed、Europe PMC、OpenAlex、CrossRef、arXiv、bioRxiv、medRxiv、Semantic Scholar 8 个公开数据源并发检索与去重，支持 OA PDF 解析校验下载及 BibTeX / RIS / EndNote / APA / Nature / IEEE / Vancouver 引用导出。
- **原生 RAG 巡逻与可选本地 Codex MCP**：默认通过免登录 6 源原生 RAG 引擎执行学者文献巡逻；当启用 Codex CLI 时，也可按需开启 **本地 Codex MCP** 开关以对接本机学术 MCP 工具。

### 实验中心：随手记贴图、SOP 与全量记录导出

![实验中心今日实验日志](docs/screenshots/lab-daily.png)

- **支持直接贴图的每日随手记**：默认进入「今日实验」视图，按日期整理实验进展与状态标签；输入 `@` 可直接关联当天实验记录或 SOP 协议，生成可点击跳转的引用标签。新建与编辑随手记均支持 `Ctrl+V` / `Cmd+V` 剪贴板直接粘贴实验图片（胶图、电泳、免疫荧光、仪器截图等）、拖拽图片或本地选择上传，图片安全保存至本地媒体目录，点击缩略图即可在支持缩放与键盘切换的 **全屏灯箱（Lightbox）** 中查看。
- **一键导出全部实验记录**：支持按时间范围、研究线与内容范围（随手记 / 实验执行日志 / SOP 知识库）筛选并实时预览条目统计，一键导出为三种可迁移归档格式：
  - **Markdown + 图片压缩包（`.zip`）**：包含按日期整理的 `daily_notes.md`、`experiment_logs.md`、可选 `sops/*.md`，以及打包在 `images/` 下的全部实拍/粘贴原图。
  - **原生 PDF 报告（`.pdf`）**：完整嵌入随手记图片、按时间轴排版的清晰中英文 PDF 报告（Windows 与 macOS 均通过无头 Chrome/Edge 渲染）。
  - **结构化 JSON 备份（`.json`）**：适合二次处理与长期归档，可选内嵌 Base64 图片。
- **SOP 知识库与步骤核对**：内置 12 份通用湿/干实验 SOP 模板，支持本地 Markdown 导入、按步骤勾选与实际参数记录，以及打印排版导出。

### 跨设备同步：本地同步文件夹 & 仿 Zotero WebDAV（`Windows ↔ macOS`）

- **双模式并存，共用同一套透明同步包（`manifest.json` + `orion-sync-data.json` + `media/`）**：
  - **本地同步文件夹**：零账号、零 API 密钥，直接选择 **OneDrive**、**iCloud Drive**、**Dropbox**、**坚果云** 或 **Syncthing** 同步的本地目录即可完成跨端同步。
  - **WebDAV（仿 Zotero 方式）**：无需安装本地网盘客户端，直连 **坚果云（Nutstore）**、**Nextcloud**、**InfiniCLOUD** 或 **群晖 NAS WebDAV**；沿用 Zotero 风格的 `/orion-studio/` 固定子目录并自动 `MKCOL` 创建，提供一键 **验证服务器**（连通/鉴权/读写探测）与「**在同步时（SHA-256 增量去重）** / **仅同步数据库（不同步附件）**」附件策略。
- **三种同步模式与自动本地安全备份**：
  - **双向智能同步（Smart Sync，默认）**：覆盖 13 张核心业务表，按主键与时间戳执行 LWW 合并，配合删除墓碑表（`sync_tombstones`）安全传播删除操作，并自动处理唯一键去重（`scholar_papers.external_id`、`zotero_sessions.zotero_item_key`）。
  - **推送覆盖（Push）** / **从远端或目录恢复（Pull）**：带二次确认保护的显式单向覆盖与恢复。
  - 每次修改本地数据库前自动执行 `VACUUM INTO` 创建本地安全备份（保留最近 5 份），并支持开启 **后台自动同步**（自动适配当前启用的同步方式）：包含本地变更防抖自动推送、轻量级 `manifest.json` 远端轮询、窗口获焦检查、启动时同步与退出前有界刷新落盘（flush-on-quit）。
- **同步可靠性与防损坏保护**：
  - 文件夹模式严格禁止选择应用 `data_dir` 自身及其父/子目录，所有本地写入采用**同目录临时文件 + `fsync` 原子 rename**；两种模式均先写入 `orion-sync-data.json`、最后写入 `manifest.json`，并在拉取/合并前校验 `manifest.dataSha256` 一致性，彻底防止半截文件污染数据库。
  - 内置 `.orion-sync.lock` 并发锁（支持 10 分钟陈旧锁自动接管）、网盘冲突副本 / `.icloud` 占位符检测，以及 WebDAV `429`/`503` 限流自动退避重试。
- **跨系统路径归一化与严格隐私隔离**：自动将 Windows / macOS 本机媒体路径（含实验随手记贴图、实验记账凭证、剪藏图片与学者头像）归一化为 POSIX 相对路径，并按 SHA-256 哈希增量同步媒体文件；所有 AI API Key、WebDAV 密码与本机路径配置（Zotero 目录、CLI 路径、同步目录路径等）严格排除在同步导出之外。

### 实验记账与研究线 PDF 报表

- **按研究线归类记账**：将试剂、耗材、抗体、试剂盒、仪器与外包服务支出归类到全局研究线，完整记录货号（Catalog/SKU）、规格、供应商、多币种金额、实验用途，并可关联 SOP 或实验记录，自动记忆表格/卡片视图偏好。
- **商品图片与送货单附件**：粘贴官网链接即可抓取商品信息并缓存本地缩略图，同时支持通过剪贴板粘贴或本地上传附加图片 / PDF 格式送货单，列表与详情页可随时预览或直接打开。
- **按研究线一键导出 PDF 表格与 CSV**：支持勾选单条或多条研究线（或当前筛选结果）一键导出排版清晰、完整支持中文的横向/纵向 PDF 账目表格（可选含缩略图、送货单标记、备注与分币种小计），同时支持 UTF-8 CSV 导出。

### 总看板、全局研究线与灵感库

![总看板与研究线管理](docs/screenshots/dashboard-lines.png)

- **跨模块研究线**：任意页面均可唤出右侧研究线抽屉，统一管理课题颜色、文献匹配关键词与跨模块统计，重命名时自动同步更新 Idea、时间轴、实验记录、随手记与实验账目。
- **自定义侧栏顺序与时间轴**：左侧主导航支持直接拖拽重排并持久化保存，设置页或顶栏菜单可一键恢复默认顺序；同时保留时间轴模块管理投稿与会议节点。
- **灵感库与主题对比度**：全局快捷键 `Ctrl+I`（macOS 为 `Cmd+I`）随时记录想法，支持从 PDF 框选直接生成带图灵感，按「新 / 保留 / 已整理 / 丢弃」筛选流转；提供中性纯黑暗色与清爽浅色双主题，并支持「默认 / 增强」对比度一键切换。

![灵感库与浅色主题](docs/screenshots/ideas-light.png)

---

## 下载与安装

前往 [GitHub Releases (v1.7.0)](https://github.com/BowenXiao1229/orion-studio/releases/tag/v1.7.0) 下载对应平台安装包：

### Windows（`x64`）

- 安装包：`Orion.Studio_1.7.0_x64-setup.exe`（NSIS 安装程序，支持通过 UAC 提权为所有用户安装，也支持普通账户免管理员权限仅为当前用户安装；内置 Microsoft Edge WebView2 引导程序，支持简体中文 / English 界面）。
- **Windows SmartScreen 提示**：开源版本未使用商业代码签名证书，首次运行可能弹出“Windows 已保护你的电脑”提示，点击 **更多信息 → 仍要运行** 即可继续安装。

### macOS Apple Silicon（`M1 / M2 / M3 / M4`，macOS 11.0+）

- 安装镜像：`Orion.Studio_1.7.0_aarch64.dmg` — 双击打开 DMG 并将 **Orion Studio.app** 拖入 **应用程序（Applications）** 文件夹。
- **macOS 门禁（Gatekeeper）说明**：开源版本未使用付费 Apple Developer 证书签名公证，首次打开时系统可能提示“应用已损坏，无法打开”或拦截启动。请在终端执行一次以下命令解除隔离属性：
  ```bash
  xattr -cr "/Applications/Orion Studio.app"
  ```
  或者先尝试打开一次应用，再前往 **系统设置 → 隐私与安全性** 点击 **仍要打开**。

---

## 配置说明

- **单实例保护与应用内直接更新**：重复启动 Orion Studio 会直接唤起已有窗口，不再产生重复进程或系统托盘图标；内置 GitHub Releases 自动更新检测（也可在顶栏菜单手动触发「检查更新」）。点击「立即更新」后无需跳转网页，直接在应用内流式下载安装包并展示进度框，完成完整性校验后自动静默安装并重启 Orion Studio。
- **macOS 原生窗口与 Liquid Glass 适配**：在 macOS 上采用原生红绿灯交通灯按钮与 `Overlay` 透明标题栏、原生圆角窗口、原生 macOS 菜单栏及 Liquid Glass 风格悬浮控件，并配备自适应浅色/深色菜单栏的单色模板（Template）状态栏图标。
- **界面语言**：首次启动自动根据操作系统语言选择简体中文或 English，支持在「设置」与系统托盘菜单中即时无刷新切换（跟随系统 / 简体中文 / English）。
- **Zotero 数据目录**：首次启动会自动解析 Zotero 配置目录中的 `prefs.js` 定位本地库；如需自定义目录或启用 Web API v3，可在「设置」页面修改。
- **跨设备同步（可选，30 秒完成配置）**：
  - **本地同步文件夹**：在网盘或同步工具中新建专用目录（如 `OneDrive/OrionStudioSync`、`iCloud Drive/OrionStudioSync`、`Dropbox/OrionStudioSync`、坚果云或 Syncthing），在 **设置 → 跨设备同步 → 本地文件夹** 中选择该目录并点击 **立即双向同步**。
  - **WebDAV**：在 **设置 → 跨设备同步** 切换至 **WebDAV**，填写服务器地址（如 `dav.jianguoyun.com/dav`，程序自动维护 `/orion-studio/` 子目录）、用户名与密码（坚果云需使用应用密码），点击 **验证服务器** 后即可执行 **立即双向同步** 并按需开启 **启动时自动同步**。
- **三引擎 AI（可选）**：
  - **自定义 OpenAI 兼容 API**：支持 OpenAI、Google Gemini（AI Studio）、DeepSeek、OpenRouter、SiliconFlow、Ollama 等任意 `/v1` 兼容端点，支持 `/models` 自动拉取、连通性测试与多模态识图。
  - **Codex CLI**：如本机已安装 `@openai/codex`，可在应用内通过浏览器 OAuth、设备码或 API Key 登录使用，并可在学者巡逻与对话中按需开启 **本地 Codex MCP** 开关。
  - **Antigravity CLI（Google 登录 · Gemini）**：如本机已安装官方 `agy` CLI，可通过 `agy acp --login` 使用 Google 账号登录并直接调用 Gemini 模型，无需手动配置 API Key。

AI 与跨设备同步功能均为完全可选项。不配置二者也可正常使用 Zotero 阅读/高亮回写、学者追踪、8 源公开文献检索、期刊分区/IF 展示、实验中心（含随手记贴图与 ZIP/PDF/JSON 导出）、实验记账与灵感库。

---

## 从源码构建

前置依赖：

- Node.js `>= 20`
- Rust `>= 1.78`
- **Windows**：Microsoft Edge WebView2 与 Visual Studio C++ Build Tools
- **macOS**：Xcode Command Line Tools（`xcode-select --install`）

```bash
git clone https://github.com/BowenXiao1229/orion-studio.git
cd orion-studio
npm ci

# 开发模式运行
npm run tauri:dev

# 仅前端类型检查与打包
npm run build

# 构建原生安装包：
# - Windows NSIS：src-tauri/target/release/bundle/nsis/
# - macOS DMG：   src-tauri/target/release/bundle/dmg/
npm run tauri:build

# 运行 Rust 单元测试
cd src-tauri && cargo test --lib
```

## 本地数据与隐私

本地数据库 `orion.db`、媒体附件（`media/lab_notes/`、`media/expenses/`、`media/clips/`）、同步前备份（`backups/`）与缓存默认存放在：

- **Windows**：`%LOCALAPPDATA%\OrionStudio\`
- **macOS**：`~/Library/Application Support/OrionStudio/`
- **Linux**：`~/.local/share/OrionStudio/`

开发或测试时可通过环境变量 `ORION_DATA_DIR` 指定独立数据目录，避免影响日常数据：

```powershell
# PowerShell (Windows)
$env:ORION_DATA_DIR = "C:\path\to\orion-dev-data"
npm run tauri:dev
```

```bash
# Bash / Zsh (macOS / Linux)
ORION_DATA_DIR="$HOME/orion-dev-data" npm run tauri:dev
```

- 无遥测、无云端账号强制绑定，所有业务数据保存在本地 SQLite。
- API Key 采用只写不回显存储；Codex API Key 仅通过标准输入管道传递；所有 API Key 与本机路径配置严格排除在同步文件夹导出之外。
- Zotero 读写严格分离：读取走快照，直写前自动备份。

---

## 数据致谢与开源许可

离线期刊分区与影响因子索引整理自公开的 MIT 协议中科院期刊分区表（2025）与 Clarivate JCR（2024）数据集、美国国家医学图书馆公有领域 `J_Medline.txt` 期刊缩写表，以及 OpenAlex、PubMed、Europe PMC、CrossRef、arXiv、bioRxiv、medRxiv 与 Semantic Scholar 公开接口。

本项目基于 [MIT License](./LICENSE) 开源。
