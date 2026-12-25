'use strict';
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = process.env.PORT || 3000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const EDGES = [
  'https://65ddcb63cafd3.livekooravip.com',
  'https://igvx9jruqu7rsmmd5.livekooravip.com',
  'https://swu88gishgc7vpjd4.livekooravip.com',
];

const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function get(url, headers = {}, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http;
    const req = mod.get(url, { headers, timeout }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (buf += d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: buf }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

// ---------------------------------------------------------------------------
// caches
const pageCache = new Map();   // playerUrl -> { id, server, at }
const urlCache = new Map();    // playerUrl|variant -> { url, at, ttl }
const bodyCache = new Map();   // playerUrl|variant -> { body, at }
let edgeIdx = 0;
const edgeOk = new Map();      // host -> lastOkAt

function validatePlayerUrl(raw) {
  let parsed;
  try { parsed = new URL(raw); } catch { throw new Error('رابط SirTV غير صالح'); }
  const host = parsed.hostname.toLowerCase();
  const allowed = /(^|\\.)(siiir\\.online|sirtv\\.info|sirtv\\.top|tvsiir\\.co|tvsiiir\\.co|siiiir\\.kora-live\\.app)$/.test(host);
  if (parsed.protocol !== 'https:' || !allowed || !/\\/(?:playerv?\\w*|player\\w*)\\.php$/i.test(parsed.pathname)) {
    throw new Error('الرابط غير مدعوم. استعمل رابط مشغّل SirTV مباشر.');
  }
  return parsed.toString();
}

async function resolveTarget(playerUrl) {
  const c = pageCache.get(playerUrl);
  if (c && Date.now() - c.at < 15 * 60 * 1000) return c;

  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await get(playerUrl, { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' });
      if (r.status !== 200) throw new Error('page HTTP ' + r.status);
      const m = /data-path="([^"]+)"/.exec(r.body) || /data-mobile-path="([^"]+)"/.exec(r.body);
      if (!m) throw new Error('stream path not found in player page');
      const parts = m[1].split('/').filter(Boolean);   // kooora / tw / <id>
      const id = parts[parts.length - 1];
      const server = parts.length >= 3 ? parts[parts.length - 2] : 'hlv';
      const out = { id, server, at: Date.now() };
      pageCache.set(playerUrl, out);
      return out;
    } catch (e) { lastErr = e; await sleep(700); }
  }
  throw lastErr;
}

function edgeOrder() {
  const list = [...EDGES];
  const recent = [...edgeOk.entries()].sort((a, b) => b[1] - a[1])[0];
  if (recent) return [recent[0], ...list.filter((x) => x !== recent[0])];
  return list;
}

async function mint(referer, streamPath, variant) {
  let lastErr;
  for (const host of edgeOrder()) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await get(host + '/kt', {
          'User-Agent': UA,
          Referer: referer,
          Accept: 'application/json',
          'Accept-Language': 'ar,en;q=0.9',
        });
        if (r.status !== 200) throw new Error('kt ' + r.status);
        const j = JSON.parse(r.body);
        if (!j.sid || !j.key) throw new Error('kt payload');
        const token = md5(streamPath + variant + j.sid + j.key);
        const nonce = crypto.randomBytes(4).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, 8).padEnd(8, 'p1x4');
        const url = `${host}/${streamPath}${variant}?ts=${j.now}&nonce=${encodeURIComponent(nonce)}&token=${token}&sid=${j.sid}`;
        const ttl = Math.min((j.ttl || 900) - 60, 600) * 1000;
        edgeOk.set(host, Date.now());
        return { url, ttl };
      } catch (e) { lastErr = e; await sleep(600); }
    }
  }
  throw lastErr || new Error('cannot mint session');
}

async function fetchPlaylist(referer, streamPath, variant) {
  const key = referer + '|' + variant;

  // short body cache to absorb hls.js polling
  const bc = bodyCache.get(key);
  if (bc && Date.now() - bc.at < 900) return bc.body;

  let uc = urlCache.get(key);
  if (!uc || Date.now() - uc.at > uc.ttl) {
    uc = { ...(await mint(referer, streamPath, variant)), at: Date.now() };
    urlCache.set(key, uc);
  }

  let r = await get(uc.url, { 'User-Agent': UA, Referer: referer });
  if (r.status !== 200) {
    // stale token / rate limit -> remint once
    urlCache.delete(key);
    await sleep(800);
    uc = { ...(await mint(referer, streamPath, variant)), at: Date.now() };
    urlCache.set(key, uc);
    r = await get(uc.url, { 'User-Agent': UA, Referer: referer });
  }
  if (r.status !== 200) throw new Error('upstream ' + r.status + ' ' + String(r.body).slice(0, 60));

  bodyCache.set(key, { body: r.body, at: Date.now() });
  return r.body;
}

// ---------------------------------------------------------------------------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

function send(res, code, body, type, extra) {
  res.writeHead(code, Object.assign({
    'Content-Type': type || 'text/plain; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  }, extra || {}));
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  let u;
  try { u = new URL(req.url, 'http://localhost'); } catch { return send(res, 400, 'bad request'); }

  try {
    if (u.pathname === '/' || u.pathname === '/index.html') {
      const f = path.join(__dirname, 'public', 'index.html');
      return send(res, 200, fs.readFileSync(f), MIME['.html']);
    }
    if (u.pathname === '/health') return send(res, 200, 'ok');

    if (u.pathname === '/api/info') {
      const src = u.searchParams.get('u');
      if (!src) return send(res, 400, '{"ok":false,"error":"missing u"}', 'application/json');
      const t = await resolveTarget(src);
      return send(res, 200, JSON.stringify({ ok: true, id: t.id, server: t.server }), 'application/json');
    }

    if (u.pathname === '/api/qualities') {
      const raw = u.searchParams.get('u');
      if (!raw) return send(res, 400, JSON.stringify({ ok: false, error: 'missing u' }), 'application/json');
      const src = validatePlayerUrl(raw);
      const t = await resolveTarget(src);
      const candidates = ['_hlv_hd', '_hlv_sd', '_hlv_360p', '_hlv_240p', '_hlv', '_' + t.server + '_hd', '_' + t.server];
      const labels = { '_hlv_hd': 'HD', '_hlv_sd': 'SD', '_hlv_360p': '360p', '_hlv_240p': '240p', '_hlv': 'Auto' };
      const available = [];
      for (const variant of candidates) {
        try {
          const body = await fetchPlaylist(src, 'kooora/' + t.id, variant);
          if (body && body.startsWith('#EXTM3U')) {
            const label = labels[variant] || variant.replace(/^_/, '').toUpperCase();
            if (!available.some(x => x.value === variant)) available.push({ label, value: variant });
          }
        } catch (_) {}
      }
      return send(res, 200, JSON.stringify({ ok: true, qualities: available }), 'application/json');
    }

    if (u.pathname === '/api/live.m3u8') {
      const src = u.searchParams.get('u');
      if (!src) return send(res, 400, '# missing u');
      const t = await resolveTarget(src);

      // candidate variants, in order of preference
      const cands = u.searchParams.get('v')
        ? [u.searchParams.get('v')]
        : ['_hlv_hd', '_hlv_sd', '_hlv_360p', '_hlv_240p', '_hlv', '_' + t.server + '_hd', '_' + t.server];

      let body = null, lastErr = null, usedVariant = null;
      for (const v of cands) {
        try {
          const b = await fetchPlaylist(src, 'kooora/' + t.id, v);
          if (b && b.startsWith('#EXTM3U')) { body = b; usedVariant = v; break; }
        } catch (e) { lastErr = e; }
      }
      if (!body) return send(res, 502, '# stream unavailable: ' + String((lastErr && lastErr.message) || 'no variant'));

      // master playlist -> route variants back through this proxy
      if (body.includes('#EXT-X-STREAM-INF')) {
        let idx = 0;
        body = body.split('\n').map((line) => {
          if (!line || line.startsWith('#')) return line;
          const vm = /([A-Za-z0-9]+_(?:kc|sc|loco|mux|nmx|bg|adx|ttd|tvv|hlv)_(?:hd|sd|uhd|md|360p|240p))/.exec(line);
          const v = vm ? '_' + vm[1] : usedVariant;
          idx++;
          return `/api/live.m3u8?u=${encodeURIComponent(src)}&v=${encodeURIComponent(v)}&n=${idx}`;
        }).join('\n');
      }
      return send(res, 200, body, 'application/vnd.apple.mpegurl');
    }

    return send(res, 404, 'not found');
  } catch (e) {
    return send(res, 502, JSON.stringify({ ok: false, error: String((e && e.message) || e) }), 'application/json');
  }
});

server.listen(PORT, '0.0.0.0', () => console.log('clean-player listening on ' + PORT));
