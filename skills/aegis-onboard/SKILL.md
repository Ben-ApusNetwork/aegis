---
name: aegis-onboard
description: Guide a teammate through 3-minute zero-secret onboarding to Aegis (company Google Workspace login, launchd local daemon on 127.0.0.1:4318, dual-zone work/personal isolation, and aegis doctor verification).
---

# /aegis-onboard — Aegis 团队新成员自助接入向导

## Security Redlines（必须严格遵守）

1. **绝不向对话框索要或粘贴任何密钥/令牌**：禁止要求成员在聊天中发送 API Key、OAuth Secret、JWT 或 Refresh Token。
2. **绝不回显环境变量真值**：禁止运行 `printenv`、裸 `env`、`echo $OPENAI_API_KEY`、`echo $GEMINI_API_KEY`、`cat .dev.vars` 或带 `-w` 的 `security find-generic-password`。检查遗留变量只能使用 `aegis doctor --json`（仅输出变量名和行号，零密钥值）。
3. **个人 BYOK 必须在独立终端录入**：引导成员在自己的系统终端执行 `aegis byok set <provider>`（隐藏输入写入 macOS Keychain），不要让 Key 经过任何 Agent 对话上下文或命令参数。

## 7 步接入与切换流程

### Step 0：检查 `aegis` 是否已在 `PATH` 中
```bash
command -v aegis || echo "AEGIS_NOT_IN_PATH"
```
- 如果返回 `AEGIS_NOT_IN_PATH`，先在 Aegis 仓库根目录执行一次全局链接（或临时用 `node <aegis-repo>/cli/index.mjs <subcommand>` 替代下方所有 `aegis` 命令）：
```bash
cd <aegis-repo> && npm link
```

### Step 1：只读脱敏预检（确认当前走个人订阅还是 Aegis 网关）
在成员机器上运行：
```bash
node -v
aegis status --json
aegis doctor --json
```
只汇报脱敏状态摘要：
- `workLoggedIn`、`daemonRunning`、`profileMode`
- `toolRouting`（每个工具当前是 `direct-subscription` 个人官方订阅直连、`aegis-work` 团队网关，还是 `aegis-personal-byok` 个人 BYOK）
- `cloudProtocols`（云端当前开放哪些协议，例如 `gemini=on, openai=locked, anthropic=locked`；**未开放的协议走 `/zone/work` 会返回 `401 locked_m0`**）
- `env_hygiene` 告警的变量名与行号（绝不打印值）

### Step 2：确认网关地址
向成员确认公司 Aegis 网关地址（例如 `https://aegis.<subdomain>.workers.dev`）。不询问任何 API Key。

### Step 3：公司 Google Workspace 登录（凭证进 macOS 钥匙串）
让成员在终端执行：
```bash
aegis login --gateway <公司网关地址>
```
浏览器完成公司域名 OIDC 登录后，`com.aegis.work` 会话自动存入 macOS Keychain，终端全程零 Token 回显。

### Step 4：安装开机常驻守护代理（`127.0.0.1:4318`）
```bash
aegis service install --port 4318
aegis service status
```
（如不想常驻，也可用 `aegis daemon start --port 4318` 临时启动。）

### Step 5：确认当前路由 & 快速切换（个人订阅 ↔ Aegis 网关）
- **一键接入 Pi CLI（推荐体验网关 Gemini）**：自动安装 `@earendil-works/pi-coding-agent`、确保已登录与 `launchd` 运行、无损写入 `~/.pi/agent/{models,settings}.json`（仅含占位符 `aegis-work-local`，零真 Key）并执行 `aegis doctor`：
  ```bash
  aegis setup pi --gateway <公司网关地址>
  pi -p "用一句话回复：Pi CLI 通过 Aegis 连通成功"
  ```
- **默认零侵入推荐**：在工作仓库内直接执行 `aegis run --zone work -- <cmd>`（子进程仅见 `aegis-work-local` 占位符，不修改任何全局配置文件）。
- **单配置文件合并切换**（仅软链 `settings.json` / `config.toml`，绝不碰 `~/.gemini/antigravity`、`~/.codex/sessions`、`~/.claude/projects` 等运行时目录，且自动保留原有 `theme` / `hooks` / `statusLine` / `plugins` / `mcp_servers`）：
  ```bash
  aegis use work      # 叠加 Aegis 团队占位符配置（首次自动备份原文件）
  aegis use personal  # 切回个人配置（官方订阅直连，Codex 强制 file 存储）
  aegis use restore   # 还原到切换前的原始配置
  aegis status        # 查看 claude/codex/gemini 当前到底走订阅还是 Aegis
  ```
  - **注意**：切换 `settings.json` / `config.toml` 后需**新开 Claude Code / Codex 会话**才能生效；若 `cloudProtocols` 显示某协议为 `locked`，请先走官方订阅或个人 BYOK，勿强切团队通道。
- **可选个人 BYOK**：如成员有自己的 Key，请其在**独立终端**执行 `aegis byok set <gemini|openai|anthropic>`；Agent 之后只运行 `aegis byok list` 查看已配置别名。

### Step 6：端到端健康验收
```bash
aegis doctor
```
确认 `daemon_health`、`work_session`、`cloud_gateway`、`profile_isolation` 为 `[PASS]`；如 `env_hygiene` 提示遗留环境变量名，提醒成员自行在 Shell 配置中清理（Agent 不读取或回显变量值）。
