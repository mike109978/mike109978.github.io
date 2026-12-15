// Cloudflare Worker：DeepSeek API 极简中转（零依赖单文件）
// 1) 仅允许 https://mike109978.github.io 与 localhost / 127.0.0.1 跨域调用
// 2) 校验 X-Access-Pin 请求头与 Secret 变量 ACCESS_PIN 一致
// 3) 使用 Secret 变量 DEEPSEEK_API_KEY 转发到 https://api.deepseek.com/chat/completions

const ALLOWED_ORIGIN = 'https://mike109978.github.io';

function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (origin === ALLOWED_ORIGIN) return true;
  try {
    const u = new URL(origin);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    return u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  } catch (e) {
    return false;
  }
}

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Access-Pin',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
}

function jsonResponse(obj, status, origin) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, corsHeaders(origin))
  });
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    if (!isAllowedOrigin(origin)) {
      return jsonResponse({ error: 'Origin not allowed' }, 403, ALLOWED_ORIGIN);
    }

    // CORS 预检
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (request.method !== 'POST') {
      return jsonResponse({ error: 'Method Not Allowed' }, 405, origin);
    }

    // 访问密码鉴权
    const pin = request.headers.get('X-Access-Pin') || '';
    if (!env.ACCESS_PIN || pin !== env.ACCESS_PIN) {
      return jsonResponse({ error: 'Unauthorized', message: '访问密码错误' }, 401, origin);
    }

    if (!env.DEEPSEEK_API_KEY) {
      return jsonResponse({ error: 'Missing DEEPSEEK_API_KEY secret' }, 500, origin);
    }

    let body;
    try {
      body = await request.json();
    } catch (e) {
      return jsonResponse({ error: 'Invalid JSON body' }, 400, origin);
    }

    // 透传允许的字段
    const passthrough = [
      'model', 'messages', 'thinking', 'response_format', 'max_tokens',
      'temperature', 'top_p', 'stop', 'frequency_penalty', 'presence_penalty'
    ];
    const payload = {};
    for (const key of passthrough) {
      if (body && body[key] !== undefined) payload[key] = body[key];
    }
    if (!payload.model) payload.model = 'deepseek-flash';
    payload.stream = false;

    try {
      const upstream = await fetch('https://api.deepseek.com/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${env.DEEPSEEK_API_KEY}`
        },
        body: JSON.stringify(payload)
      });
      const text = await upstream.text();
      return new Response(text, {
        status: upstream.status,
        headers: Object.assign(
          { 'Content-Type': 'application/json; charset=utf-8' },
          corsHeaders(origin)
        )
      });
    } catch (e) {
      return jsonResponse({ error: 'Upstream request failed', message: String(e) }, 502, origin);
    }
  }
};
