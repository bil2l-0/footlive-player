'use strict';

const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');

const BASE_URL = (process.env.CLEAN_PLAYER_URL || 'https://clean-player.enzonic.dev').replace(/\/+$/, '');
const STREAMS_FILE = path.join(__dirname, '..', 'data', 'streams.json');
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const LISTS = [
  'https://tvsiiir.co/today-matches/',
  'https://tvsiir.co/today-matches/',
  'https://tvsiiir.co/tomorrow-matches/',
  'https://tvsiir.co/tomorrow-matches/'
];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function normalize(value) {
  return String(value || '').toLowerCase().normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[^\p{L}\p{N}]/gu, '');
}
function aliases(values) {
  const groups = [
    ['usmalger','usmdalger','usmalgiers','اتحادالجزائر','اتحادالعاصمة','اتحادالجزائرالعاصمة','اتحادالعاصمه'],
    ['mcalger','mouloudiaclubdalger','mouloudiaalger','مولوديةالجزائر','مولوديةالعاصمة','مولوديةالجزائرالعاصمة']
  ];
  const out = new Set((values || []).map(normalize).filter(Boolean));
  for (const group of groups) if (group.some(x => out.has(normalize(x)))) {
    for (const x of group) out.add(normalize(x));
  }
  return [...out];
}
function sameLogo(a, b) {
  try {
    const key = value => {
      const u = new URL(value);
      const file = decodeURIComponent(u.pathname.split('/').pop() || '');
      const clean = file.replace(/\.[^.]+$/, '').replace(/-\d+$/, '').toLowerCase();
      const decoded = clean.split('-').filter(x => /^[0-9a-f]+$/i.test(x) && x.length >= 4 && x.length % 2 === 0)
        .map(x => { try { return decodeURIComponent(x.match(/../g).map(y => '%' + y).join('')); } catch { return ''; } })
        .filter(x => /[\u0600-\u06FF]/.test(x)).join(' ');
      return { clean, decoded: normalize(decoded) };
    };
    const x = key(a), y = key(b);
    return Boolean((x.clean && x.clean === y.clean) || (x.decoded && x.decoded === y.decoded));
  } catch { return false; }
}
function allowedMatchUrl(value, base) {
  try {
    const u = new URL(value, base);
    const host = u.hostname.toLowerCase();
    const allowed = ['tvsiir.co','tvsiiir.co','siiiir.kora-live.app','sirtv.info','n2.sirtv.info']
      .some(root => host === root || host.endsWith('.' + root));
    const id = u.searchParams.get('m') || u.searchParams.get('match') || u.searchParams.get('fixture');
    const pathOk = /\/(?:match|matches|game|fixture)(?:\/|$)/i.test(u.pathname);
    return u.protocol === 'https:' && allowed && (pathOk || /^\d+$/.test(id || '')) ? u.href : null;
  } catch { return null; }
}
function isPlayer(value, base) {
  try {
    const u = new URL(value, base), h = u.hostname.toLowerCase();
    const allowed = ['siiir.online','sirtv.info','sirtv.top'].some(x => h === x || h.endsWith('.' + x));
    return u.protocol === 'https:' && allowed && /^\/playerv5\.php$/i.test(u.pathname) &&
      /^\d+$/.test(u.searchParams.get('match') || '') && Boolean(u.searchParams.get('key'));
  } catch { return false; }
}
function isDirectHls(value, base) {
  try {
    const u = new URL(value, base);
    return u.protocol === 'https:' && u.hostname.toLowerCase() === 'cdn.live.easybroadcast.io' &&
      /^\/abr_corp\/[a-z0-9_-]+\/[^/]+\.m3u8$/i.test(u.pathname) &&
      Boolean(u.searchParams.get('token'));
  } catch { return false; }
}
function isHard(value, base) {
  try {
    const u = new URL(value, base), h = u.hostname.toLowerCase();
    const allowed = ['tvsiir.co','tvsiiir.co','siiiir.kora-live.app','sirtv.info','siiir.online','sirtv.top','livekooravip.com']
      .some(x => h === x || h.endsWith('.' + x));
    return u.protocol === 'https:' && allowed && /^\/hard\/[a-z0-9_-]+\.html$/i.test(u.pathname);
  } catch { return false; }
}
async function getPublicMatches(day) {
  const r = await fetch(BASE_URL + '/api/matches?day=' + encodeURIComponent(day), {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(45000)
  });
  const raw = await r.text();
  let data;
  try { data = JSON.parse(raw); } catch { throw new Error('Matches API non-JSON response (' + r.status + ')'); }
  if (!r.ok || !Array.isArray(data.matches)) throw new Error('Matches API ' + r.status + ': ' + (data.error || 'invalid response'));
  return data.matches;
}
function loadSavedStreams() {
  try { return JSON.parse(fs.readFileSync(STREAMS_FILE, 'utf8')); } catch { return {}; }
}
function saveLocalStream(matchUrl, streamUrl) {
  const saved = loadSavedStreams();
  saved[matchUrl] = { streamUrl, at: Date.now() };
  fs.mkdirSync(path.dirname(STREAMS_FILE), { recursive: true });
  fs.writeFileSync(STREAMS_FILE, JSON.stringify(saved, null, 2) + '\n');
}

// Old SirTV matching: compare both team badges first, then normalized team names.
async function findFixture(page, match) {
  const home = aliases([match.home]);
  const away = aliases([match.away]);
  return page.evaluate(({ home, away, homeLogo, awayLogo }) => {
    const norm = value => String(value || '').toLowerCase().normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '').replace(/[\u064B-\u065F\u0670\u0640]/g, '')
      .replace(/[^\p{L}\p{N}]/gu, '');
    const logoKey = value => {
      try {
        const u = new URL(value, location.href);
        const f = decodeURIComponent(u.pathname.split('/').pop() || '');
        const clean = f.replace(/\.[^.]+$/, '').replace(/-\d+$/, '').toLowerCase();
        const decoded = clean.split('-').filter(x => /^[0-9a-f]+$/i.test(x) && x.length >= 4 && x.length % 2 === 0)
          .map(x => { try { return decodeURIComponent(x.match(/../g).map(y => '%' + y).join('')); } catch { return ''; } })
          .filter(x => /[\u0600-\u06FF]/.test(x)).join(' ');
        return { clean, decoded: norm(decoded) };
      } catch { return null; }
    };
    const same = (a,b) => {
      const x=logoKey(a), y=logoKey(b);
      return Boolean(x && y && ((x.clean && x.clean===y.clean) || (x.decoded && x.decoded===y.decoded)));
    };
    const cards = [...document.querySelectorAll('.AY_Match')];
    const hrefOf = card => {
      for (const a of card.querySelectorAll('a[href]')) {
        const u = new URL(a.href, location.href), h=u.hostname.toLowerCase();
        const ok = ['tvsiir.co','tvsiiir.co','siiiir.kora-live.app','sirtv.info','n2.sirtv.info']
          .some(x => h===x || h.endsWith('.'+x));
        const id = u.searchParams.get('m') || u.searchParams.get('match') || u.searchParams.get('fixture');
        if (u.protocol==='https:' && ok && (/\/(?:match|matches|game|fixture)(?:\/|$)/i.test(u.pathname) || /^\d+$/.test(id||''))) return u.href;
      }
      return null;
    };
    if (homeLogo && awayLogo) {
      const card = cards.find(c => {
        const imgs=[...c.querySelectorAll('.TM_Logo img')];
        if(imgs.length<2) return false;
        const urls=imgs.slice(0,2).map(i=>i.currentSrc||i.src||i.getAttribute('data-src')||'');
        return (same(homeLogo,urls[0])&&same(awayLogo,urls[1])) ||
               (same(homeLogo,urls[1])&&same(awayLogo,urls[0]));
      });
      if(card) return {href:hrefOf(card),method:'logo'};
    }
    const matches=(names, values)=>names.some(n=>n.length>=3&&values.some(v=>v.length>=3&&(n===v||n.includes(v)||v.includes(n))));
    const card=cards.find(c=>{
      const els=[...c.querySelectorAll('.TM_Name')].slice(0,2);
      if(els.length<2) return false;
      const vals=els.map(el=>{
        const arr=[norm(el.innerText||'')];
        const img=el.closest('.TM')?.querySelector('.TM_Logo img');
        if(img){arr.push(norm(img.alt||'')); const src=img.currentSrc||img.src||img.getAttribute('data-src')||''; const k=logoKey(src); if(k?.decoded)arr.push(k.decoded);}
        return [...new Set(arr.filter(Boolean))];
      });
      return (matches(home,vals[0])&&matches(away,vals[1]))||(matches(home,vals[1])&&matches(away,vals[0]));
    });
    return card ? {href:hrefOf(card),method:'name'} : null;
  }, { home, away, homeLogo: match.homeLogo || '', awayLogo: match.awayLogo || '' });
}
async function inspectLive(page) {
  for (const frame of page.frames()) {
    try {
      const values = await frame.evaluate(() => {
        const out=[];
        for(const el of document.querySelectorAll('*')) for(const a of ['href','src','data-src','data-href','data-url','data-link','data-iframe']){
          const v=el.getAttribute(a); if(v) out.push(v);
        }
        for(const s of document.scripts){if(s.textContent)out.push(s.textContent);if(s.src)out.push(s.src);}
        out.push(document.documentElement?.innerHTML||'');
        return out;
      });
      for(const item of values){
        const found=item.match(/(?:https?:)?\/\/[^"'\\\s<>]+\/hard\/[^"'\\\s<>]+?\.html(?:\?[^"'\\\s<>]*)?|\/hard\/[^"'\\\s<>]+?\.html(?:\?[^"'\\\s<>]*)?/gi)||[];
        for(const v of found){const url=new URL(v.replace(/&amp;/g,'&'),frame.url()).href;if(isHard(url,frame.url()))return url;}
      }
    } catch {}
  }
  return null;
}
async function findPlayer(page) {
  await sleep(7000);
  const frames = await page.evaluate(() => [...document.querySelectorAll('iframe')]
    .map(x=>x.getAttribute('src')||x.getAttribute('data-src')||'').filter(Boolean));
  for(const v of frames) if(isPlayer(v,page.url())) return new URL(v,page.url()).href;
  for(const f of page.frames()) if(isPlayer(f.url(),page.url())) return f.url();
  return null;
}
async function scrapeKnownHardPage(browser, hardUrl) {
  const page = await browser.newPage();
  await page.setUserAgent(UA);
  page.setDefaultNavigationTimeout(30000);
  let detectedHls = null;
  page.on('request', r => { if (isDirectHls(r.url(), hardUrl)) detectedHls = r.url(); });
  page.on('response', r => { if (isDirectHls(r.url(), hardUrl)) detectedHls = r.url(); });
  try {
    await page.goto(hardUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    for (let i = 0; i < 12 && !detectedHls; i++) await sleep(1000);
    return detectedHls;
  } finally { await page.close().catch(() => {}); }
}
async function scrapeOne(browser, match) {
  const page=await browser.newPage();
  await page.setUserAgent(UA);
  page.setDefaultNavigationTimeout(30000);
  let detected=null;
  let detectedHls=null;
  page.on('request',r=>{
    if(isHard(r.url(),page.url()))detected=r.url();
    if(isDirectHls(r.url(),page.url()))detectedHls=r.url();
  });
  page.on('response',r=>{
    if(isHard(r.url(),page.url()))detected=r.url();
    if(isDirectHls(r.url(),page.url()))detectedHls=r.url();
  });
  try {
    for(const listUrl of LISTS){
      try {
        await page.goto(listUrl,{waitUntil:'domcontentloaded',timeout:30000});
        await sleep(1800);
        const fixture=await findFixture(page,match);
        if(!fixture?.href) continue;
        console.log('Legacy match found by',fixture.method,'on',new URL(listUrl).hostname);
        await page.goto(fixture.href,{waitUntil:'domcontentloaded',timeout:30000});
        await sleep(2200);
        let hard=await inspectLive(page)||detected;
        if(!hard || !isHard(hard,page.url())) continue;
        await page.goto(new URL(hard,page.url()).href,{waitUntil:'domcontentloaded',timeout:30000});
        const player=await findPlayer(page);
        if(detectedHls) return detectedHls;
        if(player) return player;
      } catch(e) { console.log('Legacy source attempt failed:',e.message); }
    }
    return null;
  } finally { await page.close().catch(()=>{}); }
}
async function main() {
  // Targeted recovery: re-extract the known Arryadia fixture directly from its
  // SirTV hard page before relying on the public matches API.
  const targetMatchUrl = 'https://siiiir.kora-live.app/?m=4922882&p=87350';
  const targetHardUrl = 'https://n2.sirtv.info/hard/2908c7d4425d87350.html?match=4922882';
  const savedStreams = loadSavedStreams();
  const browser = await puppeteer.launch({headless:true,args:['--no-sandbox','--disable-setuid-sandbox','--disable-dev-shm-usage']});
  try {
    console.log('Direct Arryadia recovery: fixture 4922882');
    const direct = await scrapeKnownHardPage(browser, targetHardUrl);
    if (direct && isDirectHls(direct)) {
      saveLocalStream(targetMatchUrl, direct);
      console.log('Direct Arryadia EasyBroadcast HLS saved.');
    } else {
      console.log('Direct Arryadia HLS was not detected; keeping existing stream entry.');
    }
  } finally { await browser.close(); }
  let today = [], tomorrow = [];
  try { today = await getPublicMatches('today'); } catch (e) { console.log('Today matches API unavailable:', e.message); }
  try { tomorrow = await getPublicMatches('tomorrow'); } catch (e) { console.log('Tomorrow matches API unavailable:', e.message); }
  const savedStreams = loadSavedStreams();
  const matches = [...today, ...tomorrow].filter(match => {
    if (!match.matchUrl || match.status === 'finished') return false;
    const saved = savedStreams[match.matchUrl];
    const savedUrl = saved && saved.streamUrl || '';
    let refreshExpiringHls = false;
    try {
      const u = new URL(savedUrl);
      const expires = Number(u.searchParams.get('expires')) * 1000;
      refreshExpiringHls = isDirectHls(savedUrl) && Number.isFinite(expires) && expires > 0 && expires < Date.now() + 15 * 60 * 1000;
    } catch {}
    const fixtureId = (() => {
      try {
        const u = new URL(match.matchUrl);
        return u.searchParams.get('match') || u.searchParams.get('m') || u.searchParams.get('fixture') || '';
      } catch { return ''; }
    })();
    // This fixture already has a legacy playerv5 URL, but that player does not
    // expose the EasyBroadcast HLS source to Clean Player. Re-scrape it directly.
    const replaceLegacyPlayerForArryadia = fixtureId === '4922882' && isPlayer(savedUrl, match.matchUrl);
    return (!match.streamUrl && !saved) || refreshExpiringHls || replaceLegacyPlayerForArryadia;
  });
  console.log('Legacy fallback candidates:',matches.length);
  if(!matches.length) return;
  const browser=await puppeteer.launch({headless:true,args:['--no-sandbox','--disable-setuid-sandbox','--disable-dev-shm-usage']});
  try {
    for(const match of matches){
      console.log('Legacy fallback:',match.home,'vs',match.away);
      try{
        const streamUrl=await scrapeOne(browser,match);
        if(!streamUrl){console.log('No legacy player found; next cycle will retry.');continue;}
        if (!isDirectHls(streamUrl)) {
          const playerId=new URL(streamUrl).searchParams.get('match');
          const fixtureId=new URL(match.matchUrl).searchParams.get('match')||new URL(match.matchUrl).searchParams.get('m')||new URL(match.matchUrl).searchParams.get('fixture');
          if(fixtureId && playerId!==fixtureId){console.log('Rejected: fixture/player ID mismatch.');continue;}
        }
        saveLocalStream(match.matchUrl, streamUrl);
        console.log('Legacy fallback saved locally:',match.id);
      }catch(e){console.error('Legacy fallback failed for',match.id,':',e.message);}
    }
  } finally { await browser.close(); }
  console.log('Legacy fallback cycle completed.');
}
main().catch(e=>{console.error(e.stack||e.message);process.exit(1);});
