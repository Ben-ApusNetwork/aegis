---
name: aegis-orca-work
description: Zero-touch setup to launch an isolated Orca Work (Aegis) desktop instance alongside Personal Orca via aegis setup orca — uses ORCA_USER_DATA_PATH, isolated CLI config dirs under ~/.aegis/orca-work/, live-probed Gemini models, optional com.aegis.codex-bridge, and placeholder-only Aegis env vars while leaving personal Orca and ~/.claude/~/.codex/~/.gemini untouched.
---

# /aegis-orca-work — 一键启动隔离版 Orca Work (Aegis)

当用户希望启动一个**默认走 Aegis 工作域**、且与个人 Orca 完全隔离的独立桌面实例时，由 Agent 自动完成全部步骤。

## Security Redlines（必须严格遵守）

1. **绝不索要、读取或回显任何密钥/令牌**：禁止运行 `printenv`、裸 `env`、`echo $OPENAI_API_KEY`、`echo $GEMINI_API_KEY`、`cat .dev.vars` 或带 `-w` 的 `security find-generic-password`。
2. **绝不修改个人 Orca 或个人 CLI 配置**：禁止碰 `~/Library/Application Support/orca/`、`~/.claude`、`~/.codex`、`~/.gemini` 或正在运行的个人 Orca 进程。
3. **只展示实测 `HTTP 200` 的 Aegis 模型**：Pi 与 Codex 工作目录配置只能来自 `127.0.0.1:4318` 实时探测结果（禁止写死已 `404` 的模型）。
4. **唯一不可省的人工动作**：如果该电脑尚未登录 Aegis，`aegis login` 会在浏览器打开公司 Google Workspace OAuth 页面，只需用户点一次公司账号（零 API Key）。

## 自动化执行流程

### Step 1：确认 `aegis` CLI 与当前状态（只读脱敏）
```bash
command -v aegis || echo "AEGIS_NOT_IN_PATH"
aegis status --json 2>/dev/null || echo '{"workLoggedIn":false}'
```
- 若未登录，先向用户确认公司 Aegis 网关地址（不要询问任何 API Key）。

### Step 2：一键装配并启动隔离版 `Orca Work (Aegis)`
- **已登录机器**（0 人工操作）：
```bash
aegis setup orca
```
- **未登录机器**：
```bash
aegis setup orca --gateway <公司网关地址>
```

该命令会自动完成：
1. 确保 `com.aegis.daemon`（`127.0.0.1:4318`）常驻运行；
2. 探测云端协议状态与实时可用的 Gemini 模型（仅保留 `HTTP 200`）；
3. 初始化完全隔离的工作目录 `~/.aegis/orca-work/{user-data,pi,codex,gemini,claude}`（纯本地，不登录个人 Orca 云端账号）；
4. 若云端 `openai=locked`，自动安装 `com.aegis.codex-bridge`（`127.0.0.1:4399`）并写入实测 `aegis-models.json`；若后续解锁 `/openai/*` 则自动切回直连并卸载桥接；
5. 生成双击即用的 **`~/Applications/Orca Work (Aegis).app`**（启动时自动清除遗留明文 API Key 环境变量、兜底拉起 `daemon` 和 `bridge`、注入 `AEGIS_ZONE=work` 与 `aegis-work-local` 占位符，并以 `ORCA_USER_DATA_PATH` + `--user-data-dir` 独立双开）；
6. 自动拉起 **`Orca Work (Aegis)`** 窗口。

### Step 3：自检（在 `Orca Work (Aegis)` 内终端）
```bash
echo "AEGIS_ZONE=${AEGIS_ZONE:-unset} GEMINI_BASE=${GOOGLE_GEMINI_BASE_URL:-unset}"
```
- 应输出 `AEGIS_ZONE=work` 且地址指向 `http://127.0.0.1:4318/zone/work/gemini`。
- 提醒用户当前真实边界：**Pi / Gemini CLI / 终端 / Codex（经桥接）**立即可走 Aegis；**Claude Code** 需等云端解锁 `/anthropic/*`；**Antigravity 内置订阅**和 macOS Keychain 里的 **Claude 官方登录态**不受环境变量接管。

### Step 4：卸载方式
```bash
aegis setup orca --uninstall          # 保留 ~/.aegis/orca-work 历史
aegis setup orca --uninstall --purge  # 彻底清空隔离目录
```
不会影响个人 Orca、`~/.claude`、`~/.codex`、`~/.gemini` 或 `com.aegis.daemon`。
