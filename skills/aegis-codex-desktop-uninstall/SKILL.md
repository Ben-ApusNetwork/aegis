---
name: aegis-codex-desktop-uninstall
description: Safely uninstall ONLY the isolated Codex Work (Aegis) desktop launcher, com.aegis.codex-bridge launchd service, and optional ~/.aegis/codex-work data while leaving personal ChatGPT.app, ~/.codex, and com.aegis.daemon completely untouched.
---

# /aegis-codex-desktop-uninstall — 安全卸载隔离版 Codex Work (Aegis)

当用户要求卸载 **Codex Work (Aegis)**（或重新测试干净安装）时，按下面步骤精准清理，**绝不影响用户自己的个人 Codex / ChatGPT.app 和 Aegis 主守护进程**。

## Security Redlines（必须严格遵守）

1. **绝不碰个人环境**：严禁删除、修改或停止 `/Applications/ChatGPT.app`、个人 `~/.codex/` 目录、正在运行的个人 `ChatGPT.app` 进程（不含 `aegis/codex-work/user-data` 参数的 PID），也不要停止 `com.aegis.daemon`（`127.0.0.1:4318`）。
2. **绝不回显密钥/令牌**：禁止运行 `printenv`、裸 `env`、`cat .dev.vars` 或带 `-w` 的 `security find-generic-password`。
3. **停止进程前必须精确匹配命令行**：只允许终止命令行明确包含 `aegis/codex-work/user-data` 的隔离实例进程。
4. **删除数据前先确认意图**：默认保留 `~/.aegis/codex-work` 里的本地历史记录；仅在用户明确要求「彻底清空 / 干净重测」时才执行 `rm -rf ~/.aegis/codex-work`。

## 卸载流程

### Step 1：停止隔离版 `Codex Work (Aegis)` 窗口进程
```bash
for p in $(ps aux | grep "aegis/codex-work/user-data" | grep -v grep | awk '{print $2}'); do
  if ps -p "$p" -o pid,command >/dev/null 2>&1; then
    kill "$p" 2>/dev/null || true
    echo "Stopped isolated PID $p"
  fi
done
```

### Step 2：卸载桥接 `launchd` 服务与桌面启动器
```bash
aegis setup codex --uninstall
```
该命令会自动：
- `bootout` 并删除 `~/Library/LaunchAgents/com.aegis.codex-bridge.plist`
- 移除 `~/Applications/Codex Work (Aegis).app`
- 保留 `~/.aegis/codex-work`（不碰个人 `~/.codex` 与 `/Applications/ChatGPT.app`）

### Step 3：（可选）彻底清空隔离数据与桥接日志
仅在用户明确需要**彻底清理 / 重新从零实测安装 Skill** 时执行（Codex 的 `artifact-sessions/runtime-generations/` 下部分文件默认只读，必须先 `chmod -R u+w`）：
```bash
if [ -d "$HOME/.aegis/codex-work" ]; then
  chmod -R u+w "$HOME/.aegis/codex-work"
  rm -rf "$HOME/.aegis/codex-work"
fi
rm -f "$HOME/.aegis/codex-bridge.log"
```

### Step 4：验证卸载干净 & 个人环境完好
```bash
echo "port 4399:"
lsof -nP -iTCP:4399 -sTCP:LISTEN || echo "FREE"
echo "bridge plist:"
ls -la "$HOME/Library/LaunchAgents/com.aegis.codex-bridge.plist" 2>/dev/null || echo "REMOVED"
echo "launcher app:"
ls -la "$HOME/Applications/Codex Work (Aegis).app" 2>/dev/null || echo "REMOVED"
echo "codex-work dir:"
ls -la "$HOME/.aegis/codex-work" 2>/dev/null || echo "REMOVED"
echo "aegis daemon:"
curl -sf --max-time 2 http://127.0.0.1:4318/health || echo "DAEMON_DOWN"
echo ""
echo "personal ChatGPT.app processes:"
ps aux | grep "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT" | grep -v "aegis/codex-work" | grep -v grep || echo "NOT_RUNNING"
echo "personal ~/.codex/config.toml:"
ls -la "$HOME/.codex/config.toml" 2>/dev/null || echo "ABSENT"
```

## 回报给用户
简洁确认：
- `~/Applications/Codex Work (Aegis).app` 与 `com.aegis.codex-bridge`（端口 `4399`）已移除；
- `~/.aegis/codex-work/` 已清空（或按要求保留）；
- 个人 `/Applications/ChatGPT.app`、`~/.codex/config.toml` 与 `com.aegis.daemon`（`127.0.0.1:4318`）均完好未动；
- 如需重新安装，直接调用 `/aegis-codex-desktop` 或执行 `aegis setup codex`。
