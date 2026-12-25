// ==UserScript==
// @name         مشغّل نظيف — بدون إعلانات
// @namespace    zaka-clean-player
// @version      1.0.0
// @description  يزيل كل الإعلانات والنوافذ المنبثقة من مشغّل البث المباشر ويترك الفيديو فقط
// @author       Zaka
// @match        *://*.siiir.online/*
// @match        *://*.livekooravip.com/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  /* ── 1) انتحال هوية تلفاز ذكي ────────────────────────────────
     سكربت الصفحة يفحص نوع الجهاز: إذا كان تلفازاً يتخطّى تحميل
     كل سكربتات الإعلانات نهائياً. نخدعه ليأخذ هذا المسار.        */
  const TV_UA = 'Mozilla/5.0 (SMART-TV; Linux; Tizen 6.0) AppleWebKit/537.36 (KHTML, like Gecko) 85.0.4183.93/6.0 TV Safari/537.36';
  try {
    Object.defineProperty(navigator, 'userAgent', { get: () => TV_UA, configurable: true });
    Object.defineProperty(navigator, 'appVersion', { get: () => TV_UA.replace('Mozilla/', ''), configurable: true });
  } catch (e) {}

  /* ── 2) قائمة حظر شبكات الإعلانات ─────────────────────────── */
  const BLOCK = [
    'llvpn.com', 'rtmark.net', 'luugy.com', 'popads.net', 'popcash.net',
    'onclickads.net', 'clickadu.com', 'propellerads.com', 'adsterra.com',
    'hilltopads.net', 'juicyads.com', 'exoclick.com', 'trafficjunky.net',
    'doubleclick.net', 'googlesyndication.com', 'adservice.google.com',
    'disqus.com/embed', 'mgid.com', 'revcontent.com', 'taboola.com',
    'outbrain.com', 'zedo.com', 'adnxs.com', 'pubmatic.com', 'criteo.com',
    'b7e2d91f4a8c3065e2sc7d9f1a4b8c3e', 'disable-devtools.js', '/pbc?'
  ];
  const blocked = (url) => {
    if (!url) return false;
    const s = String(url).toLowerCase();
    return BLOCK.some((d) => s.includes(d));
  };

  /* ── 3) منع النوافذ المنبثقة ───────────────────────────────── */
  try {
    const noop = function () { return null; };
    window.open = noop;
    window.open.mockresolvedValue = () => {};
    // بعض السكربتات تنادي open عبر iframe مخفي
    Object.defineProperty(window, 'open', { value: noop, writable: false, configurable: false });
  } catch (e) {}

  /* ── 4) اعتراض fetch ───────────────────────────────────────── */
  try {
    const _fetch = window.fetch;
    window.fetch = function (input, init) {
      const u = typeof input === 'string' ? input : (input && input.url) || '';
      if (blocked(u)) return Promise.reject(new Error('blocked'));
      return _fetch.apply(this, arguments);
    };
  } catch (e) {}

  /* ── 5) اعتراض XMLHttpRequest ──────────────────────────────── */
  try {
    const _open = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url) {
      if (blocked(url)) { this.__blocked = true; return; }
      return _open.apply(this, arguments);
    };
    const _send = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function () {
      if (this.__blocked) { try { this.abort(); } catch (e) {} return; }
      return _send.apply(this, arguments);
    };
  } catch (e) {}

  /* ── 6) منع إدراج <script> الإعلاني ───────────────────────── */
  try {
    const _appendChild = Node.prototype.appendChild;
    Node.prototype.appendChild = function (node) {
      try {
        if (node && node.tagName === 'SCRIPT' && blocked(node.src)) return node;
        if (node && node.tagName === 'IFRAME' && blocked(node.src)) return node;
      } catch (e) {}
      return _appendChild.call(this, node);
    };
    const _setAttribute = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (name, value) {
      try {
        if (name === 'src' && (this.tagName === 'SCRIPT' || this.tagName === 'IFRAME') && blocked(value)) return;
      } catch (e) {}
      return _setAttribute.apply(this, arguments);
    };
  } catch (e) {}

  /* ── 7) تنظيف الصفحة من أي بقايا إعلانية ───────────────────── */
  const AD_SELECTORS = [
    'iframe[src*="llvpn"]', 'iframe[src*="rtmark"]', 'iframe[src*="luugy"]',
    'iframe[src*="popads"]', 'iframe[src*="doubleclick"]', 'iframe[src*="adservice"]',
    'script[src*="llvpn"]', 'script[src*="rtmark"]', 'script[src*="luugy"]',
    'script[src*="tag.min.js"]', '[id*="ad-"]', '[class*="ad-overlay"]',
    '[class*="popunder"]', '[id*="popunder"]', 'ins.adsbygoogle'
  ].join(',');

  function scrub() {
    try {
      document.querySelectorAll(AD_SELECTORS).forEach((el) => {
        try { el.remove(); } catch (e) {}
      });
    } catch (e) {}
  }

  const startWatch = () => {
    scrub();
    try {
      new MutationObserver(scrub).observe(document.documentElement, { childList: true, subtree: true });
    } catch (e) {}
    // إعادة التنظيف دورياً ضد أي إعلان يُحقن متأخراً
    setInterval(scrub, 1500);
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startWatch, { once: true });
  } else {
    startWatch();
  }

  /* ── 8) شارة صغيرة تأكيد أن الحماية شغّالة ─────────────────── */
  window.addEventListener('load', () => {
    try {
      const b = document.createElement('div');
      b.textContent = '✓ نظيف';
      b.style.cssText = 'position:fixed;bottom:10px;right:10px;z-index:2147483647;' +
        'background:rgba(74,222,128,.15);border:1px solid rgba(74,222,128,.45);' +
        'color:#4ade80;font:700 11px/1 -apple-system,sans-serif;padding:6px 10px;' +
        'border-radius:99px;pointer-events:none;backdrop-filter:blur(6px)';
      document.body.appendChild(b);
      setTimeout(() => b.remove(), 4000);
    } catch (e) {}
  });
})();
