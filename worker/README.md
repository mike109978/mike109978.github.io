# DeepSeek Worker 中转部署（约 3 分钟，网页端即可）

Cloudflare Worker 负责两件事：**保管 DeepSeek API Key**（不暴露在公开仓库）和 **返回 CORS 头**（浏览器才能从 GitHub Pages 调用）。

## 步骤

1. 登录 [Cloudflare 控制台](https://dash.cloudflare.com/)，左侧进入 **Workers & Pages** → 点击 **Create** → **Create Worker**，起个名字（如 `deepseek-proxy`），点击 **Deploy**。
2. 部署后点击 **Edit code**，把 `worker/deepseek-proxy.js` 的全部内容粘贴覆盖编辑器里的默认代码，点击右上角 **Deploy**。
3. 回到该 Worker 的 **Settings** → **Variables and Secrets**，点击 **Add** 添加两个变量：
   - `DEEPSEEK_API_KEY`：类型选 **Secret**，值为你的 DeepSeek 官方 API Key（在 https://platform.deepseek.com/api_keys 获取）。
   - `ACCESS_PIN`：类型选 **Secret**（或 Text），值为 `695734`（即网页访问密码，前端会以 `X-Access-Pin` 请求头带上它）。
   保存后 **Deploy** 一次使变量生效。
4. 复制 Worker 地址，形如 `https://deepseek-proxy.你的子域.workers.dev`。
5. 打开网页 → 底部 **设置** → **AI 教练接口配置**：
   - 模式保持「DeepSeek 中转模式（推荐）」
   - 把上一步的 `*.workers.dev` 地址填入 **Worker URL**
   - 点击 **测试连接**，显示成功即可。

## 说明

- 跨域白名单只放行 `https://mike109978.github.io` 以及本地调试的 `http://localhost:*`、`http://127.0.0.1:*`。如果更换了自定义域名，需要改 `worker/deepseek-proxy.js` 顶部的 `ALLOWED_ORIGIN` 后重新 Deploy。
- 前端不会保存 DeepSeek API Key；密码校验失败会返回 `401 Unauthorized`。
- 备用模式：设置页可切换到「自定义 OpenAI 兼容端点」，直接填写 Base URL（如 `https://api.deepseek.com/v1`）与 API Key，适合自建反代或本地调试。
- 免费版 Worker 每日有 10 万次请求额度，个人使用绰绰有余。
