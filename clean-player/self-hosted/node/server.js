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
  const allowed = /(^|\.)(siiir\.online|sirtv\.info|sirtv\.top|tvsiir\.co|tvsiiir\.co|siiiir\.kora-live\.app)$/.test(host);
  if (parsed.protocol !== 'https:' || !allowed || !/\/(?:playerv?\w*|player\w*)\.php$/i.test(parsed.pathname)) {
    throw new Error('الرابط غير مدعوم. استعمل رابط مشغّل SirTV مباشر.');
  }
  return parsed.toString();
}
function validateExternalHlsUrl(raw) {
  let parsed;
  try { parsed = new URL(raw); } catch { throw new Error('رابط HLS غير صالح'); }
  const parts = parsed.pathname.split('/').filter(Boolean);
  const validPath = parts.length >= 3 &&
    parts[0] === 'abr_corp' &&
    /^[a-z0-9_-]+$/i.test(parts[1]) &&
    parts.slice(2).every(part => /^[a-z0-9._~%-]+$/i.test(part) && decodeURIComponent(part) !== '..');
  if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'cdn.live.easybroadcast.io' || !validPath) {
    throw new Error('مصدر HLS الخارجي غير مسموح');
  }
  return parsed.toString();
}
function validateStreamUrl(raw) {
  try { return validatePlayerUrl(raw); } catch {}
  return validateExternalHlsUrl(raw);
}

async function resolveTarget(playerUrl) {
  playerUrl = validatePlayerUrl(playerUrl);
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

function botAuthorized(req) {
  const expected = process.env.CLEAN_PLAYER_BOT_TOKEN || '';
  const supplied = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  return Boolean(expected && supplied && supplied === expected);
}

async function readJsonBody(req, maxBytes = 16384) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (Buffer.byteLength(body) > maxBytes) throw new Error('request body too large');
  }
  return JSON.parse(body || '{}');
}

// ---------------------------------------------------------------------------
// SirTV fixtures: scrape only the match cards; never expose competition data.
const SIRTV_PAGES = {
  today: ['https://tvsiiir.co/today-matches/', 'https://tvsiir.co/today-matches/'],
  tomorrow: ['https://tvsiiir.co/tomorrow-matches/', 'https://tvsiir.co/tomorrow-matches/'],
};
const matchesCache = new Map();
const matchesInFlight = new Map();
const streamCache = new Map();
let savedStreamsMtime = 0;
const qualitiesCache = new Map();
const qualitiesInFlight = new Map();
const QUALITIES_CACHE_MS = 10 * 60 * 1000;
const MATCH_CACHE_MS = 20 * 1000;

function loadSavedStreams() {
  try {
    const file = path.join(__dirname, 'data', 'streams.json');
    const stat = fs.statSync(file);
    if (stat.mtimeMs === savedStreamsMtime) return;
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    const next = new Map();
    for (const [matchUrl, item] of Object.entries(saved || {})) {
      try {
        const validMatchUrl = sourceMatchUrl(matchUrl, 'https://tvsiiir.co/');
        const streamUrl = validateStreamUrl(item && item.streamUrl);
        if (validMatchUrl && streamUrl) {
          next.set(validMatchUrl, { at: Number(item.at) || Date.now(), streamUrl });
        }
      } catch {}
    }
    streamCache.clear();
    for (const [key, value] of next) streamCache.set(key, value);
    savedStreamsMtime = stat.mtimeMs;
    console.log('Reloaded saved SirTV streams:', streamCache.size);
  } catch (e) {
    console.warn('Could not reload saved SirTV streams:', e.message);
  }
}

const streamDiscoveryInFlight = new Set();

function decodeHtml(value) {
  return String(value || '')
    .replace(/&amp;/gi, '&').replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'").replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}
function attr(tag, name) {
  const re = new RegExp('\\b' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i');
  const m = re.exec(tag);
  return decodeHtml(m ? (m[1] ?? m[2] ?? m[3] ?? '') : '');
}
function textOnly(html) {
  return decodeHtml(String(html || '').replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim());
}
function elementInner(html, className) {
  const re = new RegExp('<([a-z][\\w:-]*)\\b(?=[^>]*\\bclass\\s*=\\s*(?:"[^"]*\\b' + className + '\\b[^"]*"|\\\'[^\\\']*\\b' + className + '\\b[^\\\']*\\\'))[^>]*>', 'i');
  const m = re.exec(html);
  if (!m) return '';
  const tagName = m[1];
  const tokenRe = new RegExp('<\\/?' + tagName + '\\b[^>]*>', 'gi');
  tokenRe.lastIndex = m.index + m[0].length;
  let depth = 1, token;
  while ((token = tokenRe.exec(html))) {
    if (/^<\//.test(token[0])) depth--;
    else if (!/\/\s*>$/.test(token[0])) depth++;
    if (depth === 0) return html.slice(m.index + m[0].length, token.index);
  }
  return '';
}
function divCards(html) {
  const out = [];
  const openRe = /<div\b[^>]*\bclass\s*=\s*(?:"[^"]*\bAY_Match\b[^"]*"|'[^']*\bAY_Match\b[^']*')[^>]*>/gi;
  let m;
  while ((m = openRe.exec(html))) {
    const tokenRe = /<\/?div\b[^>]*>/gi;
    tokenRe.lastIndex = m.index + m[0].length;
    let depth = 1, token, end = -1;
    while ((token = tokenRe.exec(html))) {
      if (/^<\//.test(token[0])) depth--;
      else if (!/\/\s*>$/.test(token[0])) depth++;
      if (depth === 0) { end = tokenRe.lastIndex; break; }
    }
    if (end < 0) continue;
    out.push(html.slice(m.index, end));
    openRe.lastIndex = end;
  }
  return out;
}
function absoluteAsset(value, base) {
  if (!value || /^data:/i.test(value)) return null;
  try { return new URL(value, base).href; } catch { return null; }
}
function teamFromCard(card, side, base) {
  const wrapper = elementInner(card, side);
  if (!wrapper) return { name: null, logo: null };
  const nameHtml = elementInner(wrapper, 'TM_Name');
  const name = textOnly(nameHtml);
  const logoTag = /<img\b[^>]*>/i.exec(elementInner(wrapper, 'TM_Logo'));
  let logo = null;
  if (logoTag) {
    const tag = logoTag[0];
    const srcset = attr(tag, 'srcset');
    let best = '';
    if (srcset) {
      let width = -1;
      for (const item of srcset.split(',')) {
        const [url, descriptor] = item.trim().split(/\s+/);
        const n = parseInt(descriptor, 10) || 0;
        if (url && n >= width) { width = n; best = url; }
      }
    }
    logo = absoluteAsset(best || attr(tag, 'data-src') || attr(tag, 'data-lazy-src') ||
      attr(tag, 'data-original') || attr(tag, 'src'), base);
  }
  return { name: name || null, logo };
}
function isSirTvHost(host) {
  host = String(host || '').toLowerCase();
  return ['tvsiir.co','tvsiiir.co','siiiir.kora-live.app','sirtv.info','siiir.online','sirtv.top']
    .some(root => host === root || host.endsWith('.' + root));
}
function fixtureIdFromUrl(value) {
  try {
    const u = new URL(value);
    for (const key of ['match', 'm', 'fixture']) {
      const id = u.searchParams.get(key);
      if (id && /^\d+$/.test(id)) return id;
    }
  } catch {}
  return null;
}
function findCachedStream(matchUrl) {
  if (!matchUrl) return null;
  const exact = streamCache.get(matchUrl);
  if (exact && exact.streamUrl) return exact;
  const fixtureId = fixtureIdFromUrl(matchUrl);
  if (!fixtureId) return null;
  for (const [savedUrl, saved] of streamCache.entries()) {
    if (fixtureIdFromUrl(savedUrl) === fixtureId && saved && saved.streamUrl) return saved;
  }
  return null;
}
function sourceMatchUrl(value, base) {
  try {
    const u = new URL(value, base);
    if (u.protocol !== 'https:' || !isSirTvHost(u.hostname)) return null;
    const query = u.searchParams;
    const pathMatch = /\/(?:matches?|game|fixture)(?:\/|$)/i.test(u.pathname);
    const idMatch = [...query.keys()].some(k => ['m','match','fixture'].includes(k.toLowerCase()) && /^\d+$/.test(query.get(k) || ''));
    return pathMatch || idMatch ? u.href : null;
  } catch { return null; }
}
function matchLink(card, base) {
  const links = card.match(/<a\b[^>]*\bhref\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)[^>]*>/gi) || [];
  for (const tag of links) {
    const href = attr(tag, 'href');
    const valid = sourceMatchUrl(href, base);
    if (valid) return valid;
  }
  return null;
}
function parseStart(value) {
  if (!value) return null;
  const numeric = Number(value);
  const date = Number.isFinite(numeric) && numeric > 1000000000
    ? new Date(numeric < 100000000000 ? numeric * 1000 : numeric)
    : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}
function parseMatchCard(card, base) {
  const idTag = /^<div\b[^>]*>/i.exec(card);
  const id = idTag ? attr(idTag[0], 'id') : '';
  if (!/^m-\d+$/i.test(id)) return null;
  const home = teamFromCard(card, 'TM1', base);
  const away = teamFromCard(card, 'TM2', base);
  const startsAt = parseStart(idTag ? attr(idTag[0], 'data-start') : '');
  const classes = ' ' + (idTag ? attr(idTag[0], 'class') : '') + ' ';
  // Future kickoff takes priority over generic or stale live classes.
  const kickoff = startsAt ? Date.parse(startsAt) : NaN;
  const futureKickoff = Number.isFinite(kickoff) && kickoff > Date.now();
  const status = futureKickoff ? 'scheduled'
    : /\b(finished|ended|ft)\b/i.test(classes) ? 'finished'
    : /\b(live|playing|started)\b/i.test(classes) ? 'live' : 'scheduled';
  const href = matchLink(card, base);
  const streamUrl = playerUrlFromHtml(card, base);
  if (!home.name || !away.name || !startsAt) return null;
  return {
    id, home: home.name, away: away.name,
    homeLogo: home.logo, awayLogo: away.logo,
    startsAt, status: streamUrl && status !== 'finished' ? 'live' : status,
    matchUrl: href, streamUrl
  };
}
async function fetchText(url, timeout = 18000) {
  const response = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(timeout),
    headers: { 'User-Agent': UA, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'ar,en;q=0.9' }
  });
  if (!response.ok) throw new Error('HTTP ' + response.status + ' from ' + new URL(url).hostname);
  return response.text();
}
async function refreshMatches(day) {
  if (matchesInFlight.has(day)) return matchesInFlight.get(day);
  const pending = (async () => {
    const attempts = SIRTV_PAGES[day].map(async (pageUrl) => {
      const html = await fetchText(pageUrl, 9000);
      const cards = divCards(html).map(card => parseMatchCard(card, pageUrl)).filter(Boolean);
      if (!cards.length) throw new Error('No match cards parsed from ' + new URL(pageUrl).hostname);
      cards.sort((a, b) => new Date(a.startsAt) - new Date(b.startsAt));
      for (const match of cards) {
        const known = findCachedStream(match.matchUrl);
        if (known && known.streamUrl && match.status !== 'finished') {
          match.streamUrl = known.streamUrl;
          match.status = 'live';
        }
      }
      return cards;
    });
    // Query both SirTV mirrors at once and use the first one returning usable fixtures.
    const cards = await Promise.any(attempts);
    const result = { at: Date.now(), day, matches: cards };
    matchesCache.set(day, result);
    return result;
  })();
  matchesInFlight.set(day, pending);
  try { return await pending; }
  finally { if (matchesInFlight.get(day) === pending) matchesInFlight.delete(day); }
}
async function getMatches(day) {
  loadSavedStreams();
  if (!SIRTV_PAGES[day]) throw new Error('day must be today or tomorrow');
  const cached = matchesCache.get(day);
  if (cached) {
    for (const match of cached.matches) {
      const known = findCachedStream(match.matchUrl);
      if (known && known.streamUrl && match.status !== 'finished') {
        match.streamUrl = known.streamUrl;
        match.status = 'live';
      }
    }
    if (Date.now() - cached.at < MATCH_CACHE_MS) return cached;
    // Stale-while-revalidate: return the last schedule immediately and refresh quietly.
    refreshMatches(day).catch(() => {});
    return cached;
  }
  return refreshMatches(day);
}
function playerUrlFromHtml(html, base) {
  const normalized = String(html || '').replace(/\\\//g, '/').replace(/&amp;/gi, '&').replace(/\\u0026/g, '&');
  const values = [];
  const re = /(?:https?:)?\/\/[^"'\s<>\\]+playerv5\.php[^"'\s<>\\]*|(?:src|data-src|href)\s*=\s*["']([^"']*playerv5\.php[^"']*)["']/gi;
  let m;
  while ((m = re.exec(normalized))) values.push(m[1] || m[0]);
  for (const value of values) {
    try {
      const u = new URL(value.replace(/\\\//g, '/'), base);
      if (!isSirTvHost(u.hostname) || !/^\/playerv5\.php$/i.test(u.pathname)) continue;
      if (!/^\d+$/.test(u.searchParams.get('match') || '') || !u.searchParams.get('key')) continue;
      return u.href;
    } catch {}
  }
  return null;
}
function isAllowedHardHost(host) {
  return isSirTvHost(host) || host === 'livekooravip.com' || host.endsWith('.livekooravip.com');
}
function hardUrlsFromHtml(html, base) {
  const values = [];
  const normalized = String(html || '').replace(/\\\//g, '/');
  const re = /(?:https?:)?\/\/[^"'\s<>\\]+\/hard\/[a-z0-9_-]+\.html(?:\?[^"'\s<>\\]*)?|(?:src|data-src|href)\s*=\s*["']([^"']*\/hard\/[a-z0-9_-]+\.html[^"']*)["']/gi;
  let m;
  while ((m = re.exec(normalized))) {
    try {
      const u = new URL((m[1] || m[0]).replace(/\\\//g, '/'), base);
      if (isAllowedHardHost(u.hostname) && /^\/hard\/[a-z0-9_-]+\.html$/i.test(u.pathname)) values.push(u.href);
    } catch {}
  }

  // SirTV sometimes constructs the /hard/ URL in JavaScript instead of
  // putting it in an href/src attribute or a literal URL.
  try {
    const pageUrl = new URL(base);
    const matchId = fixtureIdFromUrl(base);
    const pid = pageUrl.searchParams.get('p') || '';
    const hostMatch = /PLAYER_HOST\s*=\s*['"]([a-z0-9.-]+)['"]/i.exec(normalized);
    const prefixMatch = /location\.replace\(\s*['"]https:\/\/['"]\s*\+\s*PLAYER_HOST\s*\+\s*['"]([^'"]*\/hard\/[^'"]*)['"]\s*\+\s*pid\s*\+\s*['"]\.html\?match=['"]/i.exec(normalized);
    if (matchId && pid && hostMatch && prefixMatch) {
      const host = hostMatch[1].toLowerCase();
      const suffix = prefixMatch[1].replace(/^.*\/hard\//i, '');
      const candidate = new URL('https://' + host + '/hard/' + suffix + pid + '.html?match=' + encodeURIComponent(matchId));
      if (isAllowedHardHost(candidate.hostname)) values.push(candidate.href);
    }
  } catch {}

  return [...new Set(values)];
}
function dynamicPlayerUrlFromHtml(html, base) {
  const matchId = fixtureIdFromUrl(base);
  if (!matchId) return null;
  const normalized = String(html || '').replace(/\\\//g, '/').replace(/&amp;/gi, '&');
  const prefix = /(['"])(https:\/\/[^'"]+\/playerv5\.php\?match=)\1\s*\+\s*encodeURIComponent\(m\)\s*\+\s*(['"])&key=([^'"]+)\3/i.exec(normalized);
  if (!prefix) return null;
  try {
    const player = new URL(prefix[2] + encodeURIComponent(matchId) + '&key=' + prefix[4]);
    if (!isSirTvHost(player.hostname) || !/^\/playerv5\.php$/i.test(player.pathname) || !player.searchParams.get('key')) return null;
    return player.href;
  } catch { return null; }
}
async function discoverStream(matchUrl) {
  const valid = sourceMatchUrl(matchUrl, 'https://tvsiiir.co/');
  if (!valid) throw new Error('Invalid SirTV match page URL');
  const cached = streamCache.get(valid);
  if (cached && Date.now() - cached.at < (cached.streamUrl ? 90000 : 2500)) return cached;
  const pageHtml = await fetchText(valid, 20000);
  let streamUrl = playerUrlFromHtml(pageHtml, valid) || dynamicPlayerUrlFromHtml(pageHtml, valid);
  if (!streamUrl) {
    for (const hardUrl of hardUrlsFromHtml(pageHtml, valid).slice(0, 3)) {
      try {
        const hardHtml = await fetchText(hardUrl, 15000);
        streamUrl = playerUrlFromHtml(hardHtml, hardUrl) || dynamicPlayerUrlFromHtml(hardHtml, hardUrl);
        if (streamUrl) break;
      } catch {}
    }
  }


  const result = { at: Date.now(), streamUrl };
  streamCache.set(valid, result);
  return result;
}
function scheduleStreamDiscovery(matchUrl) {
  if (!matchUrl || streamDiscoveryInFlight.has(matchUrl)) return;
  streamDiscoveryInFlight.add(matchUrl);
  discoverStream(matchUrl).catch(() => {}).finally(() => streamDiscoveryInFlight.delete(matchUrl));
}

loadSavedStreams();

const server = http.createServer(async (req, res) => {
  let u;
  try { u = new URL(req.url, 'http://localhost'); } catch { return send(res, 400, 'bad request'); }

  try {
    if (u.pathname === '/' || u.pathname === '/index.html' || /^\/(?:match|embed)\/m-\d+\/?$/i.test(u.pathname)) {
      const f = path.join(__dirname, 'public', 'index.html');
      return send(res, 200, fs.readFileSync(f), MIME['.html']);
    }
    if (u.pathname === '/health') return send(res, 200, 'ok');

    if (u.pathname === '/api/matches') {
      const day = u.searchParams.get('day') || 'today';
      const result = await getMatches(day);
      return send(res, 200, JSON.stringify({
        ok: true, day: result.day,
        updatedAt: new Date(result.at).toISOString(),
        matches: result.matches
      }), 'application/json; charset=utf-8', { 'Cache-Control': 'no-store, no-cache, must-revalidate' });
    }

    if (u.pathname === '/api/bot/stream-candidates' && req.method === 'GET') {
      if (!botAuthorized(req)) return send(res, 401, JSON.stringify({ ok: false, error: 'unauthorized' }), 'application/json');
      const [today, tomorrow] = await Promise.all([getMatches('today'), getMatches('tomorrow')]);
      const matches = [...today.matches, ...tomorrow.matches]
        .filter(match => match.matchUrl && !match.streamUrl && match.status !== 'finished')
        .map(match => ({
          id: match.id, home: match.home, away: match.away,
          homeLogo: match.homeLogo, awayLogo: match.awayLogo,
          startsAt: match.startsAt, matchUrl: match.matchUrl
        }));
      return send(res, 200, JSON.stringify({ ok: true, count: matches.length, matches }), 'application/json; charset=utf-8');
    }

    if (u.pathname === '/api/bot/ready-streams' && req.method === 'GET') {
      if (!botAuthorized(req)) return send(res, 401, JSON.stringify({ ok: false, error: 'unauthorized' }), 'application/json');
      const [today, tomorrow] = await Promise.all([getMatches('today'), getMatches('tomorrow')]);
      const matches = [...today.matches, ...tomorrow.matches]
        .filter(match => match.streamUrl && match.status !== 'finished' && /^m-\d+$/i.test(match.id || ''))
        .map(match => ({
          id: match.id,
          home: match.home,
          away: match.away,
          startsAt: match.startsAt,
          status: match.status,
          embedUrl: 'https://clean-player.enzonic.dev/embed/' + match.id
        }));
      return send(res, 200, JSON.stringify({ ok: true, count: matches.length, matches }), 'application/json; charset=utf-8');
    }

    if (u.pathname === '/api/bot/save-stream' && req.method === 'POST') {
      if (!botAuthorized(req)) return send(res, 401, JSON.stringify({ ok: false, error: 'unauthorized' }), 'application/json');
      const body = await readJsonBody(req);
      const matchUrl = sourceMatchUrl(body.matchUrl, 'https://tvsiiir.co/');
      if (!matchUrl) return send(res, 422, JSON.stringify({ ok: false, error: 'invalid SirTV match URL' }), 'application/json');
      const streamUrl = validatePlayerUrl(body.streamUrl);
      const player = new URL(streamUrl);
      const playerMatch = player.searchParams.get('match') || player.searchParams.get('m') || '';
      if (!/^\d+$/.test(playerMatch) || !player.searchParams.get('key')) {
        return send(res, 422, JSON.stringify({ ok: false, error: 'player URL is missing match/key' }), 'application/json');
      }
      const matchQuery = new URL(matchUrl).searchParams;
      const sourceMatch = matchQuery.get('match') || matchQuery.get('m') || matchQuery.get('fixture') || '';
      if (sourceMatch && /^\d+$/.test(sourceMatch) && sourceMatch !== playerMatch) {
        return send(res, 422, JSON.stringify({ ok: false, error: 'player match ID does not match fixture URL' }), 'application/json');
      }

      let found = false;
      for (const cached of matchesCache.values()) {
        for (const match of cached.matches) {
          if (match.matchUrl === matchUrl) {
            if (match.status === 'finished') {
              return send(res, 409, JSON.stringify({ ok: false, error: 'match is finished' }), 'application/json');
            }
            match.streamUrl = streamUrl;
            match.status = 'live';
            found = true;
          }
        }
      }
      if (!found) {
        return send(res, 404, JSON.stringify({ ok: false, error: 'fixture not found in current schedule cache' }), 'application/json');
      }
      const savedAt = Date.now();
      streamCache.set(matchUrl, { at: savedAt, streamUrl });
      for (const cached of matchesCache.values()) {
        for (const match of cached.matches) {
          if (match.matchUrl === matchUrl || fixtureIdFromUrl(match.matchUrl) === fixtureIdFromUrl(matchUrl)) {
            if (match.status !== 'finished') {
              match.streamUrl = streamUrl;
              match.status = 'live';
            }
          }
        }
      }
      // Persist on the running server as well as in the bot's GitHub commit.
      try {
        const dataDir = path.join(__dirname, 'data');
        const streamsFile = path.join(dataDir, 'streams.json');
        fs.mkdirSync(dataDir, { recursive: true });
        let savedStreams = {};
        try { savedStreams = JSON.parse(fs.readFileSync(streamsFile, 'utf8')); } catch {}
        savedStreams[matchUrl] = { streamUrl, at: savedAt };
        fs.writeFileSync(streamsFile, JSON.stringify(savedStreams, null, 2) + '\n');
      } catch (persistError) {
        console.error('Could not persist SirTV stream:', persistError.message);
      }
      return send(res, 200, JSON.stringify({ ok: true, saved: true, status: 'live', streamUrl }), 'application/json');
    }

    if (u.pathname === '/api/stream') {
      loadSavedStreams();
      const matchUrl = u.searchParams.get('url');
      if (!matchUrl) return send(res, 400, JSON.stringify({ ok: false, error: 'missing url' }), 'application/json');
      const result = await discoverStream(matchUrl);
      return send(res, 200, JSON.stringify({ ok: true, streamUrl: result.streamUrl }), 'application/json');
    }

    if (u.pathname === '/api/info') {
      const raw = u.searchParams.get('u');
      if (!raw) return send(res, 400, JSON.stringify({ ok: false, error: 'missing u' }), 'application/json');

      // Validate before any network access so invalid input never becomes an upstream 502.
      let src;
      try {
        src = validatePlayerUrl(raw);
      } catch (e) {
        return send(res, 400, JSON.stringify({ ok: false, error: String((e && e.message) || e) }), 'application/json');
      }

      try {
        const t = await resolveTarget(src);
        return send(res, 200, JSON.stringify({ ok: true, id: t.id, server: t.server }), 'application/json');
      } catch (e) {
        // Keep application errors as JSON; some hosting proxies replace origin 502s with a generic host page.
        return send(res, 200, JSON.stringify({ ok: false, error: String((e && e.message) || e), retryable: true }), 'application/json');
      }
    }

    if (u.pathname === '/api/qualities') {
      const raw = u.searchParams.get('u');
      if (!raw) return send(res, 400, JSON.stringify({ ok: false, error: 'missing u' }), 'application/json');
      const src = validatePlayerUrl(raw);
      const cacheKey = src;
      const cached = qualitiesCache.get(cacheKey);
      if (cached && Date.now() - cached.at < QUALITIES_CACHE_MS) {
        return send(res, 200, JSON.stringify({ ok: true, qualities: cached.qualities, cached: true }), 'application/json');
      }

      let pending = qualitiesInFlight.get(cacheKey);
      if (!pending) {
        pending = (async () => {
          const t = await resolveTarget(src);
          const streamPath = 'kooora/' + t.id;
          const discovered = new Map();
          const addVariant = (variant, height = 0) => {
            if (!variant || !/^_[a-z0-9]+(?:_[a-z0-9]+)*_(?:uhd|hd|md|sd|\d{3,4}p)$/i.test(variant)) return;
            const suffix = variant.match(/_(uhd|hd|md|sd|\d{3,4}p)$/i)?.[1]?.toLowerCase() || '';
            const inferred = suffix === 'uhd' ? 2160 : suffix === 'hd' ? 720 : suffix === 'md' ? 480 : suffix === 'sd' ? 360 : Number.parseInt(suffix, 10) || 0;
            discovered.set(variant, Math.max(height || 0, inferred));
          };

          // Fetch both possible master playlists at the same time.
          const masters = await Promise.all(['_' + t.server, '_hlv'].map(async variant => {
            try { return await fetchPlaylist(src, streamPath, variant); } catch (_) { return ''; }
          }));
          for (const master of masters) {
            if (!master || !master.startsWith('#EXTM3U') || !master.includes('#EXT-X-STREAM-INF')) continue;
            const lines = master.split(/\r?\n/);
            let pendingHeight = 0;
            for (const line of lines) {
              if (line.startsWith('#EXT-X-STREAM-INF')) {
                const resolution = /RESOLUTION=\d+x(\d+)/i.exec(line);
                pendingHeight = resolution ? Number(resolution[1]) : 0;
                continue;
              }
              if (!line || line.startsWith('#')) continue;
              const match = /([a-z0-9]+(?:_[a-z0-9]+)*_(?:uhd|hd|md|sd|\d{3,4}p))/i.exec(line);
              if (match) addVariant('_' + match[1], pendingHeight);
              pendingHeight = 0;
            }
          }

          // Probe all known variants concurrently instead of serially.
          const suffixes = ['uhd', '1080p', '720p', 'hd', '540p', '480p', 'md', '420p', '360p', 'sd', '240p'];
          for (const prefix of ['_hlv', '_' + t.server]) {
            for (const suffix of suffixes) addVariant(prefix + '_' + suffix);
          }
          addVariant('_' + t.server);

          const checks = await Promise.all([...discovered.entries()].map(async ([variant, height]) => {
            try {
              const body = await fetchPlaylist(src, streamPath, variant);
              if (!body || !body.startsWith('#EXTM3U')) return null;
              const label = height ? height + 'p'
                : variant.match(/_(uhd|hd|md|sd|\d{3,4}p)$/i)?.[1]?.toUpperCase() || variant;
              return { label, value: variant, height };
            } catch (_) { return null; }
          }));
          const available = checks.filter(Boolean);
          available.sort((a, b) => b.height - a.height || b.label.localeCompare(a.label, undefined, { numeric: true }));
          const qualities = available.map(({ label, value }) => ({ label, value }));
          qualitiesCache.set(cacheKey, { at: Date.now(), qualities });
          return qualities;
        })();
        qualitiesInFlight.set(cacheKey, pending);
      }

      try {
        const qualities = await pending;
        return send(res, 200, JSON.stringify({ ok: true, qualities, cached: false }), 'application/json');
      } finally {
        if (qualitiesInFlight.get(cacheKey) === pending) qualitiesInFlight.delete(cacheKey);
      }
    }

    if (u.pathname === '/api/live.m3u8') {
      const src = u.searchParams.get('u');
      if (!src) return send(res, 400, '# missing u');
      let externalSource = false;
      try { externalSource = new URL(src).hostname.toLowerCase() === 'cdn.live.easybroadcast.io'; } catch {}
      if (externalSource) {
        const external = validateExternalHlsUrl(src);
        const upstream = await fetch(external, {
          redirect: 'follow',
          signal: AbortSignal.timeout(20000),
          headers: { 'User-Agent': UA, 'Referer': 'https://n2.sirtv.info/', 'Origin': 'https://n2.sirtv.info', 'Accept': '*/*' }
        });
        if (!upstream.ok) return send(res, upstream.status, '# upstream HLS HTTP ' + upstream.status, 'application/vnd.apple.mpegurl');
        const finalUrl = validateExternalHlsUrl(upstream.url);
        const contentType = upstream.headers.get('content-type') || '';
        const isPlaylist = /\.m3u8(?:$|\?)/i.test(finalUrl) || /mpegurl/i.test(contentType);
        if (isPlaylist) {
          let playlist = await upstream.text();
          const proxy = value => {
            const child = new URL(value, finalUrl);
            const parent = new URL(finalUrl);
            // EasyBroadcast signs the channel path. Relative child playlists,
            // segments and encryption keys must inherit the same short-lived
            // token parameters or the CDN rejects them with 403.
            if (child.hostname.toLowerCase() === parent.hostname.toLowerCase()) {
              for (const key of ['token', 'expires', 'token_path']) {
                if (!child.searchParams.has(key) && parent.searchParams.has(key)) {
                  child.searchParams.set(key, parent.searchParams.get(key));
                }
              }
            }
            return '/api/live.m3u8?u=' + encodeURIComponent(child.href);
          };
          playlist = playlist.split(/\r?\n/).map(line => {
            if (!line) return line;
            if (line.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (_, value) => 'URI="' + proxy(value) + '"');
            return proxy(line.trim());
          }).join('\n');
          return send(res, 200, playlist, 'application/vnd.apple.mpegurl', { 'Access-Control-Allow-Origin': '*' });
        }
        const bytes = Buffer.from(await upstream.arrayBuffer());
        return send(res, 200, bytes, contentType || 'application/octet-stream', {
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store',
          'Accept-Ranges': 'bytes'
        });
      }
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
          const vm = /([A-Za-z0-9]+(?:_[A-Za-z0-9]+)*_(?:uhd|hd|md|sd|\d{3,4}p))/.exec(line);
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

server.listen(PORT, '0.0.0.0', () => {
  console.log('clean-player listening on ' + PORT);
  // Warm both schedules in the background so the first visitor gets cached fixtures.
  setTimeout(() => {
    refreshMatches('today').catch((e) => console.warn('today schedule warm-up failed:', e.message));
    refreshMatches('tomorrow').catch((e) => console.warn('tomorrow schedule warm-up failed:', e.message));
  }, 0);
});
