/* 零成本中转（Cloudflare Worker 免费版专用，不花一分钱、不用绑卡）
 *
 * 和 relay-with-ip-limit.js 的区别：
 *   那个用 KV 存限流计数，KV 免费额度只有「1000 次写/天」，按次计数只够几百次请求。
 *   这个改成「内存计数」——只在当前 Worker 实例里记，冷启动会清零。
 *   代价：限流不是绝对精确（换了实例就重来）。
 *   收益：KV 写入 0 次，永远不会超免费额度，也不用建 KV。
 *
 * 免费额度（2026 年）：10 万次请求/天，不需要信用卡。
 *
 * 部署（三分钟，全程免费）：
 *   1) 打开 dash.cloudflare.com 注册/登录（邮箱即可，不用绑卡）
 *   2) 左边 Workers & Pages → Create → Worker → 起个名字 → Deploy
 *   3) 点 Edit code，把本文件全部内容粘进去覆盖 → Deploy
 *   4) Settings → Variables and Secrets，加三个变量：
 *        UPSTREAM     = https://api.agnes-ai.cn        （上游地址，不带 /v1）
 *        UPSTREAM_KEY = sk-xxxx                        （你的上游 Key，选 Secret 类型）
 *        TOKEN        = 你随便定一个口令，比如 ds-8f21a
 *        CORS_ORIGIN  = https://realikekjh.github.io
 *   5) 部署完拿到 https://xxx.workers.dev
 *   6) 回站点：URL 填 https://xxx.workers.dev/v1 ，Key 框填你的 TOKEN
 *
 * 之后 F12 里只会看到你那个 TOKEN，真 Key 在 Cloudflare 里，抄不到。
 */

const DEFAULT_UPSTREAM = 'https://api.agnes-ai.cn';
const DEFAULT_ORIGIN = 'https://realikekjh.github.io';

const PER_MIN = 12;     // 每 IP 每分钟最多几次
const PER_DAY = 400;    // 每 IP 每天最多几次
const BAN_AFTER = 4;    // 一分钟内超限几次算爆破
const BAN_MS = 30 * 60 * 1000;   // 封 30 分钟（内存版，冷启动会清）

// 内存计数（随实例生灭，不耗 KV 额度）
const hits = new Map();   // key -> { m: 分钟戳, mc: 分钟计数, d: 日子, dc: 日计数, f: 犯规数 }
const bans = new Map();   // ip -> 解封时间戳

function cors(req, env) {
  const allow = env.CORS_ORIGIN || DEFAULT_ORIGIN;
  const origin = req.headers.get('Origin') || '';
  const ok = allow === '*' ? '*' : (origin === allow ? origin : allow);
  return {
    'Access-Control-Allow-Origin': ok,
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Local-Token,X-Local-Api-Key',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
}

function json(body, status, extra) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, extra || {})
  });
}

function today() { return new Date().toISOString().slice(0, 10); }
function thisMinute() { return Math.floor(Date.now() / 60000); }

function rateCheck(ip) {
  const now = Date.now();
  const banUntil = bans.get(ip);
  if (banUntil && banUntil > now) {
    const left = Math.ceil((banUntil - now) / 60000);
    return { status: 403, body: { error: { message: '请求过于频繁，' + left + ' 分钟后再试。', type: 'ip_banned' } } };
  }
  if (banUntil) bans.delete(ip);

  let h = hits.get(ip);
  const m = thisMinute(), d = today();
  if (!h) { h = { m: m, mc: 0, d: d, dc: 0, f: 0 }; hits.set(ip, h); }
  if (h.m !== m) { h.m = m; h.mc = 0; }
  if (h.d !== d) { h.d = d; h.dc = 0; h.f = 0; }

  if (h.mc >= PER_MIN || h.dc >= PER_DAY) {
    h.f += 1;
    if (h.f >= BAN_AFTER) {
      bans.set(ip, now + BAN_MS);
      return { status: 403, body: { error: { message: '请求过于频繁，已临时限制 30 分钟。', type: 'ip_banned_now' } } };
    }
    return { status: 429, body: { error: { message: '慢点，一分钟上限 ' + PER_MIN + ' 次。再超 ' + (BAN_AFTER - h.f) + ' 次要临时封禁。', type: 'rate_limited' } } };
  }

  h.mc += 1; h.dc += 1;

  // 偶尔清一下过期条目，防止内存无限涨
  if (hits.size > 5000) {
    for (const [k, v] of hits) { if (v.m !== m) hits.delete(k); }
  }
  return null;
}

async function relay(req, env) {
  const url = new URL(req.url);
  const upstream = (env.UPSTREAM || DEFAULT_UPSTREAM).replace(/\/+$/, '');
  const path = url.pathname.replace(/^\/v1/, '');
  const target = upstream + '/v1' + path + (url.search || '');

  let body = null;
  if (req.method !== 'GET' && req.method !== 'HEAD') body = await req.text();

  const headers = {
    'Content-Type': req.headers.get('Content-Type') || 'application/json',
    'Accept': req.headers.get('Accept') || 'text/event-stream',
    'Authorization': 'Bearer ' + (env.UPSTREAM_KEY || '')
  };

  const res = await fetch(target, { method: req.method, headers: headers, body: body });
  const out = new Headers(res.headers);
  for (const [k, v] of Object.entries(cors(req, env))) out.set(k, v);
  return new Response(res.body, { status: res.status, headers: out });
}

export default {
  async fetch(req, env) {
    const c = cors(req, env);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: c });

    const url = new URL(req.url);
    if (url.pathname === '/ping') return json({ ok: true }, 200, c);

    // 口令门禁：没配 TOKEN 就不校验（但强烈建议配上）
    if (env.TOKEN) {
      const got = req.headers.get('X-Local-Token')
        || req.headers.get('X-Local-Api-Key')
        || (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
      if (got !== env.TOKEN) {
        return json({ error: { message: '口令不对。', type: 'bad_token' } }, 401, c);
      }
    }

    const ip = req.headers.get('CF-Connecting-IP') || '0.0.0.0';
    const blocked = rateCheck(ip);
    if (blocked) return json(blocked.body, blocked.status, c);

    try {
      return await relay(req, env);
    } catch (e) {
      return json({ error: { message: '中转出错：' + (e && e.message ? e.message : String(e)) } }, 502, c);
    }
  }
};
