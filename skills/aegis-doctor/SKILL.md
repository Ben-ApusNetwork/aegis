---
name: aegis-doctor
description: Diagnose and remediate Aegis local daemon, macOS Keychain work session, HTTP 401/403/422/429/502/503 errors, env hygiene warnings, and launchd auto-start issues without ever echoing secrets.
---

# /aegis-doctor — Aegis 自检与故障排查指南

## Security Redlines（必须严格遵守）

1. **绝不向对话框索要或粘贴任何密钥/令牌**：禁止要求用户粘贴 API Key、JWT、Refresh Token 或 `.dev.vars` 内容。
2. **绝不回显环境变量真值**：禁止执行 `printenv`、裸 `env`、`echo $API_KEY`、`cat .dev.vars` 或带 `-w` 的 `security find-generic-password`。
3. **只使用脱敏诊断输出**：优先运行 `aegis doctor --json`、`aegis status --json` 与 `tail -n 30 ~/.aegis/daemon.log`。

## 标准诊断流程

先确认 `aegis` 命令在 `PATH` 中（若不在，在 Aegis 仓库根目录跑 `npm link` 或改用 `node <aegis-repo>/cli/index.mjs`）：

```bash
command -v aegis || echo "AEGIS_NOT_IN_PATH"
aegis doctor --json
aegis status --json
aegis service status
```

汇报时优先给出 `toolRouting`（各工具当前走 `direct-subscription`、`aegis-work` 还是 `aegis-personal-byok`）以及 `cloudProtocols`（云端开放了哪些协议）。切换 `aegis use work | personal | restore` 后需新开 Claude Code / Codex 会话生效。

## 常见错误码与修复指引

| 状态码 / 错误码 | 含义 | 修复方式 |
| --- | --- | --- |
| `daemon_health: fail` | 本机 `127.0.0.1:4318` 未启动 | 执行 `aegis service install`（或 `aegis daemon start`）后复检 |
| `401 unauthorized` / `work_session_expired` | 会话过期或签名密钥已轮换 | 执行 `aegis login --gateway <公司网关地址>` 重新授权 |
| `401 locked_m0` | 当前云端网关仅开放 Gemini 协议 | 使用 `/zone/work/gemini/*`，或走个人本地 BYOK `/zone/personal/*` |
| `403 zone_boundary_violation` | 在 `~/Personal` 目录误调团队 `/zone/work` | 切回工作目录运行，或改用个人通道（不要绕过越界保护） |
| `422 dlp_blocked` | 出站请求体命中私钥或云厂商/LLM 密钥规则 | 移除敏感凭证再重试；不要把密钥发给对话或提示词 |
| `429 account_frozen` | 管理员已冻结或触发 5 分钟 `$2` 流速熔断 | 联系管理员在只读看板查看状态与解冻 |
| `429 velocity_limit_exceeded` / `daily_budget_exceeded` | 触发短期流速锁或每日硬上限 | 停止死循环任务，检查看板费用后联系管理员调整或解冻 |
| `502 gateway_unreachable` | 本机守护代理无法连通云端 Aegis 网关 | 检查网络及 `aegis status` 中的 `gatewayUrl` 是否可访问 `/health` |
| `503 personal_byok_not_configured` | `/zone/personal` 尚未录入对应厂商个人 Key | 请用户在**独立终端**执行 `aegis byok set <provider>` |
| `env_hygiene: warn` | 检测到遗留明文 API Key 变量名或 Shell 配置行号 | 仅告知变量名与文件行号，提醒用户自行清理，勿读取或打印值 |

## 守护进程恢复（launchd）

```bash
aegis service uninstall
aegis service install --port 4318
aegis doctor
```
