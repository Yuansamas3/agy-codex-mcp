# agy-codex-mcp · SideDesk 副席 (`v0.2.0`)

**中文** | [English](./README.en.md)

基于 Google Antigravity 原生 **MCP App (`aux_pane`)** 规范构建的轻量级右侧 1v1 副工位插件。支持接入本机官方 **OpenAI Codex CLI** 或任意标准 **OpenAI 兼容 HTTP API**（DeepSeek / OpenRouter / SiliconFlow / 本地 Ollama 等），默认在物理隔离的影子副本中执行文件修改，经红绿 Unified Diff 审阅确认后再安全写回原目录。

---

## 写在前面（怨念动机与叠甲声明）

1. **最核心的动手动力——纯粹是被 GPT / Codex 折磨出来的怨念**：
   说实话，做这玩意最大的动力就是被原生 GPT / Codex 客户端气笑了：
   - 日常只是随口聊一句讨论思路，它非得犯“工科助手病”先把项目目录扫个底朝天、列一串 `1-2-3` 计划才肯说话；
   - 聊过五六轮之后注意力就开始飘，之前千叮咛万嘱咐的规矩和语气忘得一干二净；
   - 后台塞一堆默认杂项导致冷启动慢半拍，高思考档憋半天黑盒不吐字（分不清是在思考还是卡死了），放进真工程目录里又怕它抽风乱改代码拆家没地方吃后悔药；
   - 偏偏它的后端挑刺和写码硬实力又确实弃之可惜，弃用吧亏了订阅费，硬用吧血压高。于是干脆自己动手给它修了个**「默认关在影子副本小黑屋干活 + 验完红绿 Diff 才准落盘 + 定期强刷设定防失忆 + 随时两连点急停断电」**的带笼子副工位。
2. **关于思路参考与为什么要从零走原生重构（防封号求生欲）**：
   作者本人只是平时折腾 AI 辅助写码的业余小白（非科班大牛），早期也用过并参考过社区里一些多角色工作台、侧边面板与本地 MCP 桥接工具的交互设计。但因为**在外部第三方壳子里反代、抓包或套壳拉起编辑器的内置 CLI / 订阅登录态极易违反平台服务条款（ToS）导致封号**（而且多开群聊纯属白烧额度），实在害怕折腾外部 CLI 套壳把号搞没了，干脆在 AI 辅助下，**100% 遵循 Antigravity 官方文档公开的原生 MCP App 规范**，从头手搓重构了这个只保留 **1v1 侧边单聊 + 影子隔离验收** 的极简自用版。
3. **版本说明（`v0.2.0`）**：
   本项目源于个人日常自用与学习折腾，代码全部基于 Node.js 与 `@modelcontextprotocol/ext-apps` 独立编写；`v0.2.0` 起进一步接入了常驻 `codex app-server --stdio` 守护进程引擎、按需分页轨迹工具 `sidedesk_job_trace` 与免 `npm install` 预构建 Release 压缩包，放出来给同样被折腾得够呛的同好参考，大佬轻喷。

---

## 核心功能

- **双引擎驱动（零反代、零套壳）**
  - **本机 Codex CLI（常驻 App-Server 引擎）**：自动检测系统已安装的官方 `codex`（含 Windows 微软商店版、桌面端解包版或全局 CLI），优先复用常驻 `codex app-server --stdio` JSON-RPC 守护进程实现零冷启动连续对话、流式输出、原生 `turn/interrupt` 优雅中止与实时模型/配额同步，旧版不支持时自动平滑回退到 `codex exec`。支持 `service_tier="fast"` 加速开关与纯净隔离配置启动。
  - **通用 OpenAI 兼容 API**：支持自定义 `Base URL`、`API Key` 与模型名（内置常用平台快捷填充），兼容流式输出与 `reasoning_content` 思考链折叠，并内置锁死在工作区内的轻量文件读写工具循环。
- **影子副本隔离与一键后悔药**
  - 默认在 `${PLUGIN_DATA}/shadows/` 独立副本内执行修改（超 `5,000` 文件或 `200 MB` 自动熔断保护，自动跳过 `.git` / `node_modules` / `.venv` 等重目录）。
  - 在「待验收」页逐文件查看红绿 Unified Diff，支持冲突检测、自动快照备份写回、**一键字节级撤销上次应用** 与丢弃副本。
- **三组直观权限胶囊 & 可选 Turbo 直通档**
  - 提供「文件范围（只读 / 影子隔离 / 原目录不限）」「执行命令（自动 / 禁止）」「联网（允许 / 禁止）」分段开关；处理超大目录或需直接调用本机完整依赖跑测试时可手动切至 `Turbo 直通`，并配有两段式防误触全局急停开关。
- **按需分页轨迹审计（不污染主对话上下文）**
  - 主对话 Agent 可通过 `sidedesk_job_trace` 按事件类型（`command` / `file` / `tool` / `reasoning` / `error`）与偏移分页按需查阅副席底层执行的命令退出码、截断输出与文件变更摘要，全字段严格脱敏，避免长日志撑爆主窗口上下文。
- **清爽 1v1 独立单聊工位**
  - 支持多张自定义角色卡、长期记忆开关、长对话定期设定同步（防多轮后遗忘设定）、图片附件发送、话题改名/导出 Markdown/压缩摘要继承开新话题，以及浅色羊皮纸 / 深色暖炭双主题切换。
  - 优先复用常驻进程实时读取 5h / 周配额与当前话题上下文窗口水位提示，并兼容读取本机 `.jsonl` / `.jsonl.zst` 会话日志。

---

## 安装与使用

### 环境要求
- Google Antigravity（支持 MCP Apps `aux_pane`）
- Node.js `>= 20`
- Git（用于影子副本内部生成标准 Unified Diff）
- （可选）若使用 Codex CLI 模式，需先在本机安装并完成一次官方 `codex` 登录。

### 方式一：下载预构建 Release 压缩包（推荐，免 `npm install`）

前往本仓库 [Releases](https://github.com/Yuansamas3/agy-codex-mcp/releases) 下载对应平台的预构建包（已内置单文件前端 `app/dist/app.html` 与全部纯 JS 运行时 `node_modules`，无需运行 `npm install`）：

- **Windows**：下载 `agy-codex-mcp-vX.Y.Z-windows.zip`，解压使插件位于 `%USERPROFILE%\.gemini\config\plugins\agy-codex-mcp`
- **macOS / Linux**：下载 `agy-codex-mcp-vX.Y.Z-macos-linux.tar.gz`（已自动预设 `launch.sh` 启动配置与可执行权限），解压至 `~/.gemini/config/plugins/`

### 方式二：源码克隆安装（开发/自定义修改）

**Windows (PowerShell)：**
```powershell
git clone https://github.com/Yuansamas3/agy-codex-mcp.git "$HOME\.gemini\config\plugins\agy-codex-mcp"
cd "$HOME\.gemini\config\plugins\agy-codex-mcp"
npm install
```

**macOS / Linux：**
```bash
git clone https://github.com/Yuansamas3/agy-codex-mcp.git ~/.gemini/config/plugins/agy-codex-mcp
cd ~/.gemini/config/plugins/agy-codex-mcp
chmod +x bin/launch.sh
npm install
```
> **macOS / Linux 启动配置提示**：仓库默认 `mcp_config.json` 配置了 Windows 启动脚本 `cmd /d /c ${PLUGIN_ROOT}/bin/launch.cmd`。在 macOS / Linux 下只需将 `mcp_config.json` 改为：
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

### 2. 打开面板
安装依赖后，在 Antigravity 的 **MCP Servers** 设置中刷新/重启 `agy-codex-mcp_sidedesk`，或直接在主对话中输入：
> `打开 SideDesk 副席面板`

即可在对话右侧辅助栏呼出工位面板。

*(小贴士：如果不希望影子副本占用系统盘空间，可将插件目录与 `~/.gemini/antigravity/plugin_data/agy-codex-mcp` 通过系统目录联接 `Junction` / 软链接指向其他大容量磁盘分区。)*

---

## 开发与自检脚本

```bash
# 重新打包单文件前端 (app/dist/app.html)
npm run build:app

# 运行后端与安全边界端到端测试
npm run test:e2e

# 运行无头浏览器 360px 窄栏布局与严格 CSP 校验
npm run verify:app
```

---

## 安全与合规免责声明 (Disclaimer)

1. **合规边界**：本插件仅在 Antigravity 官方公开的本地 MCP App 扩展机制内运行，**绝不反代、截获、提取或包装 Antigravity (`agy`) 或任何第三方客户端的私有 OAuth 凭据与登录令牌**。
2. **数据与密钥安全**：所有会话状态、影子副本与用户自行填写的第三方 API Key 均仅保存在用户本机 `${PLUGIN_DATA}` 目录中（无任何外部遥测或上传）；API Key 对主对话侧模型（Model Tools）完全隔离不可见，前端界面亦仅回显脱敏掩码。
3. **风险自担**：开启「原目录不限（Turbo 直通）」模式后，底层引擎将直接在目标真实目录执行读写与命令而不再经过影子副本隔离，请务必在版本控制（Git）保护或充分确认风险的前提下谨慎使用。本项目按 MIT 协议“原样（AS IS）”提供，作者不对使用过程中产生的任何代码改动、配额消耗或数据损失承担责任。

---

## License

[MIT](./LICENSE)
