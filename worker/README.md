# 教练后端 Worker 部署（约 5 分钟，网页端即可）

Cloudflare Worker 负责四件事：**账号注册/登录**、**用户数据云端存储（KV）**、**DeepSeek API 转发 + 每日限额**、**CORS 响应头**。DeepSeek API Key 只保存在 Worker，不暴露在公开仓库。

## 步骤

1. 登录 [Cloudflare 控制台](https://dash.cloudflare.com/)，左侧进入 **Workers & Pages** → **Create** → **Create Worker**，起个名字（如 `deepseek-proxy`），点击 **Deploy**。
2. 部署后点击 **Edit code**，把 `worker/deepseek-proxy.js` 的全部内容粘贴覆盖编辑器里的默认代码，点击右上角 **Deploy**。
3. 创建并绑定 KV 命名空间：
   - 左侧 **Storage & Databases** → **KV** → **Create a namespace**，名称填 `COACH_KV`（名称随意，关键是绑定变量名）。
   - 回到该 Worker 的 **Settings** → **Bindings** → **Add** → 选 **KV namespace**；
     变量名（Variable name）必须填 `COACH_KV`，选择刚创建的命名空间，保存后 **Deploy**。
4. 回到该 Worker 的 **Settings** → **Variables and Secrets**，点击 **Add** 添加变量：
   - `DEEPSEEK_API_KEY`：类型选 **Secret**，值为你的 DeepSeek 官方 API Key（在 https://platform.deepseek.com/api_keys 获取）。
   - `INVITE_CODE`：类型选 **Secret**（或 Text），值为 `695734`（注册时的邀请码）。
     - 兼容旧变量：若保留了 `ACCESS_PIN=695734`，未配置 `INVITE_CODE` 时也会把它当邀请码使用；推荐直接改用 `INVITE_CODE`。
   - `DAILY_CHAT_LIMIT`（可选）：类型选 **Text**，每用户每天的 AI 调用次数上限，不填默认 `30`（例如填 `100`）。
   保存后 **Deploy** 一次使变量生效。
5. 复制 Worker 地址，形如 `https://deepseek-proxy.你的子域.workers.dev`。
6. 打开网页 → 登录页展开底部 **服务器 / Worker 地址配置** 填入该地址 → 切到 **注册** 标签，填写用户名、密码、邀请码 `695734` 完成注册即可进入。之后可在 **设置 → AI 教练接口配置** 中确认模式为「DeepSeek 中转模式（推荐）」并点击 **测试连接**。

## 接口一览

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/register` | 入参 `{username, password, inviteCode}`；返回 `{token, username}` |
| POST | `/api/login` | 入参 `{username, password}`；返回 `{token, username, cloudData}` |
| GET | `/api/data` | 需 `Authorization: Bearer <token>`；返回 `{profile, plan, logs, updatedAt}` |
| POST | `/api/data` | 需 Bearer；写入 `{profile, plan, logs, updatedAt}` |
| POST | `/api/chat`（兼容 `/`） | 需 Bearer；转发 DeepSeek，每用户每日默认 30 次（可用 `DAILY_CHAT_LIMIT` 覆盖），超限返回 429 |

## 说明

- 密码只保存「随机盐 + SHA-256」，不存明文；会话 Token 有效期 30 天，存 KV `session:<token>`。
- 用户数据存 `data:<用户名>`，会话 30 天过期，每日限流计数存 `quota:<用户名>:<日期>`（24 小时过期，日期按 UTC 计算，即北京时间次日 08:00 重置）。**想立刻重置某账号今日额度**：Cloudflare 控制台 → **Storage & Databases → KV** → 打开 `COACH_KV` 命名空间 → 找到并删除 `quota:<用户名>:<YYYY-MM-DD>` 键即可（或等 UTC 0 点自然过期）。
- 跨域白名单只放行 `https://mike109978.github.io` 以及本地调试的 `http://localhost:*`、`http://127.0.0.1:*`；更换自定义域名需改 `worker/deepseek-proxy.js` 顶部 `ALLOWED_ORIGIN` 后重新 Deploy。
- 前端不会保存 DeepSeek API Key；未登录/Token 失效返回 `401 Unauthorized`，限额返回 `429`。
- 不填 Worker 地址也能用：登录页底部「暂不注册，以本地访客模式体验」，数据仅保存在本机浏览器。
- 备用模式：设置页可切换到「自定义 OpenAI 兼容端点」，直接填写 Base URL（如 `https://api.deepseek.com/v1`）与 API Key，适合自建反代或本地调试。
- 免费版 Worker 每日有 10 万次请求额度，个人/小范围使用绰绰有余。
