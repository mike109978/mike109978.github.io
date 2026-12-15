// Cloudflare Worker：运动教练后端网关（零依赖单文件，网页端直接粘贴即可）
// 路由：
//   POST /api/register  注册（邀请码 + 用户名 + 密码；随机盐 + SHA-256）
//   POST /api/login     登录，返回 token 与云端数据
//   GET/POST /api/data  读取/写入当前用户云端数据（Bearer Token）
//   POST /api/chat      DeepSeek 转发 + 每日限额（Bearer Token，兼容旧路径 /）
// 环境变量/绑定：
//   COACH_KV          KV 命名空间（必须绑定）
//   DEEPSEEK_API_KEY  Secret，DeepSeek 官方 API Key
//   INVITE_CODE       Secret/Text，注册邀请码（兼容旧变量 ACCESS_PIN）
//   DAILY_CHAT_LIMIT  可选，每用户每天 AI 调用上限（默认 30）

const ALLOWED_ORIGIN = 'https://mike109978.github.io';
const SESSION_TTL = 2592000;        // 30 天
const QUOTA_TTL = 86400;            // 1 天
const DAILY_CHAT_LIMIT = 30;        // 每用户每天 AI 调用上限
const USERNAME_RE = /^[a-z0-9_]{3,20}$/;
const encoder = new TextEncoder();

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
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Access-Pin',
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

function methodNotAllowed(origin) {
  return jsonResponse({ error: 'Method Not Allowed' }, 405, origin);
}

function unauthorized(origin, message) {
  return jsonResponse(
    { error: 'Unauthorized', message: message || '登录已过期，请重新登录' },
    401,
    origin
  );
}

async function readJson(request) {
  try {
    const body = await request.json();
    return body && typeof body === 'object' && !Array.isArray(body) ? body : null;
  } catch (e) {
    return null;
  }
}

function normalizeUsername(raw) {
  return String(raw || '').trim().toLowerCase();
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', encoder.encode(text));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function randomHex(byteLen) {
  const arr = new Uint8Array(byteLen);
  crypto.getRandomValues(arr);
  return Array.from(arr).map(b => b.toString(16).padStart(2, '0')).join('');
}

function hashPassword(salt, password) {
  return sha256Hex(`${salt}:${password}`);
}

async function kvGetJson(env, key) {
  try {
    return await env.COACH_KV.get(key, 'json');
  } catch (e) {
    return null;
  }
}

async function issueSession(env, username) {
  const token = randomHex(32);
  await env.COACH_KV.put(
    `session:${token}`,
    JSON.stringify({ username, createdAt: Date.now() }),
    { expirationTtl: SESSION_TTL }
  );
  return token;
}

async function getSession(request, env) {
  const header = (request.headers.get('Authorization') || '').trim();
  const m = /^Bearer\s+([a-fA-F0-9]{16,128})$/.exec(header);
  if (!m) return null;
  const token = m[1];
  const info = await kvGetJson(env, `session:${token}`);
  if (!info || typeof info.username !== 'string') return null;
  return { token, username: info.username };
}

async function handleRegister(body, env, origin) {
  const expectedInvite = String(env.INVITE_CODE || env.ACCESS_PIN || '');
  const invite = String(body.inviteCode || '').trim();
  if (!expectedInvite || invite !== expectedInvite) {
    return jsonResponse({ error: 'Forbidden', message: '邀请码错误' }, 403, origin);
  }
  const username = normalizeUsername(body.username);
  if (!USERNAME_RE.test(username)) {
    return jsonResponse(
      { error: 'Bad Request', message: '用户名需为 3-20 位字母、数字或下划线' },
      400, origin
    );
  }
  const password = String(body.password || '');
  if (password.length < 6) {
    return jsonResponse({ error: 'Bad Request', message: '密码至少 6 位' }, 400, origin);
  }
  if (password.length > 128) {
    return jsonResponse({ error: 'Bad Request', message: '密码过长' }, 400, origin);
  }

  const userKey = `user:${username}`;
  if (await env.COACH_KV.get(userKey)) {
    return jsonResponse({ error: 'Conflict', message: '用户名已被注册' }, 409, origin);
  }
  const salt = randomHex(16);
  const hash = await hashPassword(salt, password);
  await env.COACH_KV.put(
    userKey,
    JSON.stringify({ username, salt, hash, createdAt: Date.now() })
  );
  const token = await issueSession(env, username);
  return jsonResponse({ token, username }, 201, origin);
}

async function handleLogin(body, env, origin) {
  const username = normalizeUsername(body.username);
  const password = String(body.password || '');
  if (!USERNAME_RE.test(username) || !password) {
    return jsonResponse({ error: 'Unauthorized', message: '用户名或密码错误' }, 401, origin);
  }
  const user = await kvGetJson(env, `user:${username}`);
  if (!user || !user.salt || !user.hash) {
    return jsonResponse({ error: 'Unauthorized', message: '用户名或密码错误' }, 401, origin);
  }
  const hash = await hashPassword(user.salt, password);
  if (hash !== user.hash) {
    return jsonResponse({ error: 'Unauthorized', message: '用户名或密码错误' }, 401, origin);
  }
  const token = await issueSession(env, username);
  const cloudData = await kvGetJson(env, `data:${username}`);
  return jsonResponse({
    token,
    username,
    cloudData: cloudData && typeof cloudData === 'object' ? cloudData : null
  }, 200, origin);
}

async function handleDataGet(env, username, origin) {
  const stored = await kvGetJson(env, `data:${username}`);
  return jsonResponse({
    profile: stored && stored.profile ? stored.profile : null,
    plan: stored && stored.plan ? stored.plan : null,
    logs: stored && Array.isArray(stored.logs) ? stored.logs : [],
    updatedAt: stored && Number.isFinite(Number(stored.updatedAt)) ? Number(stored.updatedAt) : 0
  }, 200, origin);
}

async function handleDataPost(body, env, username, origin) {
  const ts = Number(body.updatedAt);
  const payload = {
    profile: body.profile && typeof body.profile === 'object' ? body.profile : null,
    plan: body.plan && typeof body.plan === 'object' ? body.plan : null,
    logs: Array.isArray(body.logs) ? body.logs : [],
    updatedAt: Number.isFinite(ts) && ts > 0 ? ts : Date.now()
  };
  await env.COACH_KV.put(`data:${username}`, JSON.stringify(payload));
  return jsonResponse({ ok: true, username, updatedAt: payload.updatedAt }, 200, origin);
}

function dailyChatLimit(env) {
  const n = parseInt(env && env.DAILY_CHAT_LIMIT, 10);
  return Number.isFinite(n) && n > 0 ? n : DAILY_CHAT_LIMIT;
}

async function handleChat(request, env, origin, session) {
  const limit = dailyChatLimit(env);
  const today = new Date().toISOString().slice(0, 10);
  const quotaKey = `quota:${session.username}:${today}`;
  const used = parseInt(await env.COACH_KV.get(quotaKey) || '0', 10) || 0;
  if (used >= limit) {
    return jsonResponse(
      {
        error: 'Too Many Requests',
        message: `今日 AI 教练调用次数已达上限（每日 ${limit} 次，北京时间次日 08:00 重置）`
      },
      429, origin
    );
  }

  if (!env.DEEPSEEK_API_KEY) {
    return jsonResponse({ error: 'Missing DEEPSEEK_API_KEY secret' }, 500, origin);
  }
  const body = await readJson(request);
  if (!body) {
    return jsonResponse({ error: 'Invalid JSON body' }, 400, origin);
  }
  await env.COACH_KV.put(quotaKey, String(used + 1), { expirationTtl: QUOTA_TTL });

  // 透传允许的字段
  const passthrough = [
    'model', 'messages', 'thinking', 'response_format', 'max_tokens',
    'temperature', 'top_p', 'stop', 'frequency_penalty', 'presence_penalty'
  ];
  const payload = {};
  for (const key of passthrough) {
    if (body[key] !== undefined) payload[key] = body[key];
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

    if (!env.COACH_KV) {
      return jsonResponse(
        { error: 'Missing COACH_KV binding', message: '服务端尚未绑定 KV 命名空间 COACH_KV' },
        500, origin
      );
    }

    const pathname = new URL(request.url).pathname;
    const path = pathname.replace(/\/+$/, '') || '/';

    try {
      if (path === '/api/register') {
        if (request.method !== 'POST') return methodNotAllowed(origin);
        const body = await readJson(request);
        if (!body) return jsonResponse({ error: 'Invalid JSON body' }, 400, origin);
        return await handleRegister(body, env, origin);
      }

      if (path === '/api/login') {
        if (request.method !== 'POST') return methodNotAllowed(origin);
        const body = await readJson(request);
        if (!body) return jsonResponse({ error: 'Invalid JSON body' }, 400, origin);
        return await handleLogin(body, env, origin);
      }

      if (path === '/api/data') {
        if (request.method !== 'GET' && request.method !== 'POST') return methodNotAllowed(origin);
        const session = await getSession(request, env);
        if (!session) return unauthorized(origin);
        if (request.method === 'GET') {
          return await handleDataGet(env, session.username, origin);
        }
        const body = await readJson(request);
        if (!body) return jsonResponse({ error: 'Invalid JSON body' }, 400, origin);
        return await handleDataPost(body, env, session.username, origin);
      }

      if (path === '/api/chat' || path === '/') {
        if (request.method !== 'POST') return methodNotAllowed(origin);
        const session = await getSession(request, env);
        if (!session) return unauthorized(origin);
        return await handleChat(request, env, origin, session);
      }

      return jsonResponse({ error: 'Not Found' }, 404, origin);
    } catch (e) {
      return jsonResponse({ error: 'Internal Error', message: String(e) }, 500, origin);
    }
  }
};
