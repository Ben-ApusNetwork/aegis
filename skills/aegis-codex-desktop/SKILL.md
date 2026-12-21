---
name: aegis-codex-desktop
description: Zero-touch automation to connect an isolated Codex Desktop (ChatGPT.app) work instance to Aegis via aegis setup codex — installs launchd daemon and local bridge if needed, probes live Aegis-supported models into model_catalog_json, creates ~/Applications/Codex Work (Aegis).app, smoke-tests end-to-end, and launches the app while leaving personal ChatGPT.app and ~/.codex untouched.
---

# /aegis-codex-desktop — 一键自动联通 Codex Desktop 与 Aegis

当用户要求把 **Codex Desktop（`/Applications/ChatGPT.app`）** 接到 **Aegis** 企业网关时，由 Agent 自动完成全部步骤，不让终端用户敲命令或改配置。

## Security Redlines（必须严格遵守）

1. **绝不索要、读取或回显任何密钥/令牌**：禁止运行 `printenv`、裸 `env`、`echo $OPENAI_API_KEY`、`echo $GEMINI_API_KEY`、`cat .dev.vars` 或带 `-w` 的 `security find-generic-password`。
2. **绝不修改用户的个人配置**：禁止修改 `~/.codex/config.toml`、`~/.codex/auth.json` 或干扰正在运行的个人 `ChatGPT.app` 窗口；工作实例必须隔离在 `~/.aegis/codex-work/`。
3. **严禁静默替换模型**：客户端目录 `aegis-models.json` 只能包含对 `127.0.0.1:4318` 实测返回 `HTTP 200` 的模型（禁止把未验证的 `404`/`429`/`503` 或原始 `/v1beta/models` 全部塞给终端用户）。
4. **唯一不可省的人工动作**：如果该电脑尚未登录 Aegis，`aegis login` 会在浏览器打开公司 Google Workspace OAuth 页面，请提醒用户只点一次公司账号完成登录（零 API Key、零终端输入）。若已登录，则全程 **0 人工操作**。

## 自动化执行流程

### Step 1：确认 `aegis` CLI 可用与当前登录态（只读脱敏）
```bash
command -v aegis || echo "AEGIS_NOT_IN_PATH"
aegis status --json 2>/dev/null || echo '{"workLoggedIn":false}'
```
- 若返回 `AEGIS_NOT_IN_PATH` 且当前存在 Aegis 仓库，直接执行 `cd <aegis-repo> && npm link`。
- 若 `workLoggedIn` 为 `false`，先向用户确认公司 Aegis 网关地址（例如从组织文档或当前环境得知），不要询问任何 API Key。

### Step 2：检查目标端口占用（避免和旧 PoC 冲突）
```bash
lsof -nP -iTCP:4399 -sTCP:LISTEN 2>/dev/null || echo "PORT_4399_FREE"
```
- 如果 `4399` 被已失效的临时 PoC 脚本占用，先停止该临时进程或改用 `--bridge-port <空闲端口>`；若已是 `com.aegis.codex-bridge` 则直接继续（`aegis setup codex` 天然幂等）。

### Step 3：一条命令完成全自动联通、模型实测探测、烟测与启动
- **已登录机器**（0 人工操作）：
```bash
aegis setup codex
```
- **未登录机器**（仅需用户在弹出的浏览器里点一次公司 Google 账号）：
```bash
aegis setup codex --gateway <公司网关地址>
```

该命令会自动完成全部 7 件事：
1. 确保公司 Google 会话已存入 macOS Keychain（`com.aegis.work`）；
2. 安装并启动 `com.aegis.daemon`（`127.0.0.1:4318`，`launchd` 开机常驻）；
3. 读取云端 `/health` 的 `protocols`：
   - 若云端已解锁 `openai`，直接指向 `127.0.0.1:4318/zone/work/openai/v1`（无需本地桥）；
   - 若云端仅开放 `gemini`，实时并发探测候选模型（只保留返回 `HTTP 200` 的模型），写入 `~/.aegis/codex-work/codex-home/aegis-models.json`，并安装 `com.aegis.codex-bridge`（`127.0.0.1:4399`，`launchd` 常驻，严格拒绝非目录模型）；
4. 合并写入隔离的 `~/.aegis/codex-work/codex-home/config.toml`（仅含占位符 `aegis-work-local`，保留已有插件/MCP 配置，绝不碰个人 `~/.codex`）；
5. 生成双击即用的 `~/Applications/Codex Work (Aegis).app`（自动兜底拉起 `daemon` 与 `bridge`，之后用户只需点应用图标即可）；
6. 用 `/Applications/ChatGPT.app` 内置 `codex` CLI 跑一次真实端到端烟测（确认返回 `AEGIS_CODEX_READY`）；
7. 自动打开 **`Codex Work (Aegis)`** 窗口，右下角直接显示 Aegis 实测可用的模型名称。

### Step 4：回报给用户（简洁脱敏）
向用户确认以下 4 项即可（绝不输出任何 Token/密钥/日志原文）：
- **启动方式**：以后直接从 Spotlight / Launchpad / `~/Applications/` 打开 **`Codex Work (Aegis)`**，与个人 `ChatGPT.app` 可同时双开、互不影响；
- **实际模式与可用模型**：直接列举 `aegis setup codex` 输出的模型列表与默认模型；
- **烟测结果**：`[PASS] codex exec returned AEGIS_CODEX_READY`；
- **卸载/回退命令**：如需移除隔离启动器和桥接服务，可随时执行 `aegis setup codex --uninstall`（不碰个人 `ChatGPT.app` 与 `~/.codex`）。
