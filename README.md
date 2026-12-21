# Aegis（M3：公司 Google 认证 + Gemini 原生网关 + 看板 + 钥匙串守护代理 + launchd + Team Skills）

Aegis 是面向小团队 AI Agent 开发的零密钥暴露网关。当前处于 **M3** 里程碑：
- 云端网关继续仅开放 **Gemini 原生协议**（`/gemini/v1beta/models/*`），`/openai/*`、`/anthropic/*` 与 `/zone/*` 保持 `401` 锁死。
- 严格**单一公司 Google Workspace 域名**认证（RS256 JWKS + PKCE `S256` + `hd` 与邮箱后缀双重校验），非公司邮箱返回 `403`。
- 支持可配置短期 JWT（默认 `1h`，`AEGIS_API_TOKEN_TTL_SECONDS` 范围 `300~86400`）与 `30d` Refresh Token 原子轮换（`cli_sessions` 仅存 SHA-256 哈希，零明文落库）。
- 零原生依赖本机 CLI `aegis` 与 `127.0.0.1:4318` 双域守护代理：macOS Keychain 隔离存储（`com.aegis.work` / `com.aegis.personal.byok`）、`~/Personal` 越界本地拦截（`403`）、出站 DLP 防误发（`422`）、纯本地 `/zone/personal/*`（三家 BYOK 全支持，云端宕机仍可用）、**单配置文件无损切换**（`aegis use`，绝不整目录移动/软链 `~/.claude`、`~/.codex`、`~/.gemini`），以及 `aegis doctor` 体检、`aegis service install`（macOS `launchd` 开机常驻）和团队 Skills（`skills/aegis-onboard`、`skills/aegis-doctor`）。

## 一、自动化累加验收（16/16 黑盒真验证）

```bash
npm install
npm run prices:sync        # 交叉同步 models.dev + LiteLLM 并叠加本地 overrides
npm run typecheck          # TypeScript 严格检查 + 全量 CLI 语法检查
npm run verify:m0          # 单独跑 M0 4 关
npm run verify:m1          # 累加跑 M0+M1 共 8 关
npm run verify:m2          # 累加跑 M0+M1+M2 共 13 关
npm run verify             # 累加跑 M0+M1+M2+M3 共 16 关（含单文件切换、doctor、launchd、Skills 门禁与毒丸终审）
```

## 一点五、M2/M3 本机 CLI、launchd 与团队 Skills 使用

```bash
# 1. 完成公司域名 CLI 登录（凭证进 macOS Keychain，零终端回显）
node cli/index.mjs login --gateway https://aegis.<你的子域名>.workers.dev

# 2. 安装 macOS launchd 开机自启守护代理（或临时 daemon start）
node cli/index.mjs service install --port 4318
node cli/index.mjs doctor

# 3. 一键安装并接入 Pi CLI（自动写入仅含占位符的 ~/.pi/agent/{models,settings}.json 并体检）
aegis setup pi --gateway https://aegis.<你的子域名>.workers.dev
pi -p "用一句话回复：Pi CLI 通过 Aegis 连通成功"

# 4. 零侵入团队模式运行（子进程仅见 aegis-work-local 占位符与 127.0.0.1:4318/zone/work/*）
node cli/index.mjs run --zone work -- env | grep -iE 'aegis|gemini|key|token'

# 4. 个人 BYOK 密钥录入（仅允许隐藏输入或 stdin，禁止命令行明文传参）
node cli/index.mjs byok set gemini
node cli/index.mjs byok list

# 5. 可选：单配置文件无损切换（仅软链 settings.json / config.toml，不碰 antigravity/sessions/projects）
node cli/index.mjs use work
node cli/index.mjs use personal
node cli/index.mjs use restore
```

团队 Skills（严守零密钥入对话红线）：
- `skills/aegis-onboard/SKILL.md`：新成员 3 分钟自助接入向导
- `skills/aegis-doctor/SKILL.md`：日常自检与 `401/403/422/429/502/503` 排障指南

可选令牌有效期环境变量（服务端自动 clamp 防误配）：
- `AEGIS_API_TOKEN_TTL_SECONDS`（默认 `3600`，允许 `300~86400`）
- `AEGIS_WEB_SESSION_TTL_SECONDS`（默认 `28800`，允许 `900~86400`）
- `AEGIS_REFRESH_TOKEN_TTL_DAYS`（默认 `30`，允许 `1~90`）

## 二、使用公司 Google Workspace 账号配置 OAuth 与 Gemini API Key

### 1. 创建公司内部 OAuth 登录客户端（Google Cloud Console）
1. 使用公司 Google Workspace 账号进入 [Google Cloud Console](https://console.cloud.google.com/)，创建一个专属项目（如 `aegis-gateway`）。
2. 进入 **APIs & Services → OAuth consent screen**：
   - **User Type 选择 `Internal`（内部）**：Google 会从平台层直接限制仅贵司域名可登录，且免除外部应用审核警告。
3. 进入 **APIs & Services → Credentials → Create Credentials → OAuth client ID（Web application）**：
   - Authorized redirect URIs 添加：
     - 本地测试：`http://127.0.0.1:8787/auth/callback`
     - 线上部署：`https://aegis.<你的子域名>.workers.dev/auth/callback`
   - 复制生成的 `Client ID` 和 `Client Secret`。

### 2. 用公司账号申请并收敛 Gemini API Key 权限
1. 在同一个公司 GCP 项目里启用 **Generative Language API**。
2. 方式 A（推荐生产使用）：进入 **Credentials → Create Credentials → API key**，编辑该 Key 将 **API restrictions** 严格限制为 **仅允许 `Generative Language API`**（最小权限防横向滥用）。
3. 方式 B（AI Studio 界面创建）：若公司 Workspace 管理员已开启 Early Access Apps / AI Studio，可直接在 [aistudio.google.com/apikey](https://aistudio.google.com/apikey) 创建并绑定到该公司 GCP 项目。
4. **隐私与计费提示**：
   - 未绑定 Cloud Billing 的免费层仅适合非敏感测试（条款允许用于模型改进），物理零扣费；
   - 正式投入业务代码使用前，请在该公司 GCP 项目绑定计费账单并设置预算提醒（付费层条款承诺数据不用于训练模型）。

## 三、本地 3 分钟实测

```bash
cp .dev.vars.example .dev.vars
# 填入公司域名、管理员邮箱、GOOGLE_CLIENT_ID/SECRET、AEGIS_JWT_SIGNING_KEY、GEMINI_API_KEY_1
# 生成签名密钥：openssl rand -base64 32

npm run db:init:local
npm run dev
```

浏览器打开 `http://127.0.0.1:8787`：
1. 用私人 `@gmail.com` 测试 → 应返回 **403 仅限公司邮箱登录**。
2. 用公司邮箱登录 → 进入只读看板，点击 **「生成 15 分钟测试命令」** 并执行返回的 `curl` 命令。
3. 刷新看板 → 你的邮箱名下实时显示本次 Gemini 调用的 Token 与折算费用。

## 四、发布到 Cloudflare 免费云账号（$0，无需绑卡）

```bash
npx wrangler login
npx wrangler d1 create aegis-db   # 把返回的 database_id 填入 wrangler.toml
npm run db:init:remote

# 逐个通过加密通道写入秘密与域名配置（绝不进代码库或 D1）
npx wrangler secret put COMPANY_WORKSPACE_DOMAIN
npx wrangler secret put BOOTSTRAP_ADMIN_EMAILS
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
openssl rand -base64 32 | npx wrangler secret put AEGIS_JWT_SIGNING_KEY
npx wrangler secret put GEMINI_API_KEY_1

npm run deploy
```

> 记得回到公司 Google Cloud OAuth 客户端把线上回调地址 `https://aegis.<你的子域名>.workers.dev/auth/callback` 加进 **Authorized redirect URIs**。
