/* ==========================================================================
   Storefront · white-label sales page
   Brand from brand.config.js · data from /api/public/{status,pricing,faq}
   ========================================================================== */
(function () {
  'use strict';

  var root = document.documentElement;
  var LANG_KEY = "flash-studio-lang";
  var THEME_KEY = "flash-studio-theme";
  var BRAND = Object.assign({ name: 'Flash Studio', nameEn: '', logo: '', accent: '', consoleUrl: '/app', billingUrl: '/app/user/billing', contact: {}, poweredBy: true }, window.SITE_BRAND || {});
  var reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var G = typeof window.gsap !== 'undefined' && !reduced;
  var $ = function (s, c) { return (c || document).querySelector(s); };
  var $$ = function (s, c) { return Array.prototype.slice.call((c || document).querySelectorAll(s)); };
  var lang = function () { return root.getAttribute('data-lang') === 'en' ? 'en' : 'zh'; };
  var esc = function (v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (ch) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]; }); };
  var bi = function (zh, en) { return '<span class="zh">' + zh + '</span><span class="en">' + en + '</span>'; };
  var pad = function (n) { return (n < 10 ? '0' : '') + n; };
  if (G) root.classList.add('js');

  /* ---------------- Brand ---------------- */
  function applyBrand() {
    var name = lang() === 'en' && BRAND.nameEn ? BRAND.nameEn : BRAND.name;
    $$('[data-brand-name]').forEach(function (el) { el.textContent = name; });
    document.title = name + (lang() === 'en' ? ' — Steadier, cheaper AI coding API' : ' — 更稳、更省的 AI 编程接口');
    $$('[data-console-link]').forEach(function (a) { a.setAttribute('href', BRAND.consoleUrl || '/app'); });
    if (BRAND.logo) $('#brandSeal').innerHTML = '<img src="' + esc(BRAND.logo) + '" alt="" />';
    if (BRAND.accent && /^#[0-9a-f]{3,8}$/i.test(BRAND.accent) && root.getAttribute('data-theme') !== 'dark') root.style.setProperty('--accent', BRAND.accent);
    else root.style.removeProperty('--accent');
    var powered = $('#poweredBy');
    if (powered) powered.style.display = BRAND.poweredBy === false ? 'none' : '';
    if (BRAND.headline || BRAND.headlineEn) {
      var t = $('#heroTitle');
      if (BRAND.headline) $('.zh', t).textContent = BRAND.headline;
      if (BRAND.headlineEn) $('.en', t).textContent = BRAND.headlineEn;
    }
    if (BRAND.subline) $('#heroSub .zh').textContent = BRAND.subline;
    if (BRAND.sublineEn) $('#heroSub .en').textContent = BRAND.sublineEn;
    var c = BRAND.contact || {};
    var chips = [];
    if (c.email) chips.push('<a class="contact-chip" href="mailto:' + esc(c.email) + '">' + esc(c.email) + '</a>');
    if (c.telegram) chips.push('<a class="contact-chip" href="https://t.me/' + esc(String(c.telegram).replace(/^@/, '')) + '" target="_blank" rel="noopener">Telegram ' + esc(c.telegram) + '</a>');
    if (c.wechat) chips.push('<span class="contact-chip">' + bi('微信', 'WeChat') + ' ' + esc(c.wechat) + '</span>');
    var line = $('#contactLine');
    if (line) line.innerHTML = chips.length ? bi('没找到答案？直接联系我们：', 'Still stuck? Reach us:') + '<br />' + chips.join('') : bi('更多问题可在控制台内的「接入文档与排障」查看。', 'More answers live in the console docs.');
  }
  applyBrand();

  // 后台「网关设置 → 站点品牌」优先；字段留空时回退到 brand.config.js
  fetch('/api/public/brand', { headers: { Accept: 'application/json' }, cache: 'no-cache' })
    .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
    .then(function (d) {
      var b = (d && d.brand) || {};
      var pickStr = function (v, fallback) { return typeof v === 'string' && v.trim() ? v.trim() : fallback; };
      BRAND.name = pickStr(b.name, BRAND.name);
      BRAND.nameEn = pickStr(b.nameEn, BRAND.nameEn);
      BRAND.logo = pickStr(b.logoUrl, BRAND.logo);
      BRAND.accent = pickStr(b.accent, BRAND.accent);
      BRAND.headline = pickStr(b.headline, BRAND.headline);
      BRAND.headlineEn = pickStr(b.headlineEn, BRAND.headlineEn);
      BRAND.subline = pickStr(b.subline, BRAND.subline);
      BRAND.sublineEn = pickStr(b.sublineEn, BRAND.sublineEn);
      var c = BRAND.contact || {};
      BRAND.contact = { email: pickStr(b.contactEmail, c.email), telegram: pickStr(b.contactTelegram, c.telegram), wechat: pickStr(b.contactWechat, c.wechat) };
      if (typeof b.poweredBy === 'boolean') BRAND.poweredBy = b.poweredBy;
      var headlineChanged = !!(pickStr(b.headline, '') || pickStr(b.headlineEn, ''));
      applyBrand();
      if (headlineChanged && G) gsap.fromTo('#heroTitle', { opacity: 0, filter: 'blur(8px)' }, { opacity: 1, filter: 'blur(0px)', duration: 0.8, ease: 'expo.out' });
    })
    .catch(function () { /* 保持 brand.config.js 的配置 */ });
  /* ---------------- Language & theme ---------------- */
  $('#langToggle').addEventListener('click', function () {
    var next = lang() === 'zh' ? 'en' : 'zh';
    root.setAttribute('data-lang', next);
    root.setAttribute('lang', next === 'en' ? 'en' : 'zh-CN');
    try { localStorage.setItem(LANG_KEY, next); } catch (_) {}
    applyBrand();
    if (G) gsap.set('.char', { clearProps: 'all' });
    moveInk(); moveSeg();
    if (window.ScrollTrigger) ScrollTrigger.refresh();
  });
  $('#themeToggle').addEventListener('click', function () {
    var next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    root.setAttribute('data-theme', next);
    root.setAttribute('data-theme-preference', next);
    root.style.colorScheme = next;
    try { localStorage.setItem(THEME_KEY, next); } catch (_) {}
    applyBrand();
  });

  /* ---------------- Terminal ---------------- */
  var origin = window.location.origin && window.location.origin !== 'null' ? window.location.origin : 'https://your-gateway';
  var CMDS = {
    'claude-code': [['c', '# 自动备份 ~/.claude/settings.json 并写入网关地址\n'], ['p', '$ '], ['', "curl -fsSL '" + origin + "/setup/claude-code' \\\n    | FLASH_KEY='fs-sk-...' sh\n"], ['p', '$ '], ['', 'claude']],
    codex: [['c', '# 写入 ~/.codex/config.toml，保留原配置 .bak\n'], ['p', '$ '], ['', "curl -fsSL '" + origin + "/setup/codex' \\\n    | FLASH_KEY='fs-sk-...' sh\n"], ['p', '$ '], ['', 'codex']],
    opencode: [['c', '# 合并 opencode.json，随时 /setup/opencode/rollback 还原\n'], ['p', '$ '], ['', "curl -fsSL '" + origin + "/setup/opencode' \\\n    | FLASH_KEY='fs-sk-...' sh\n"], ['p', '$ '], ['', 'opencode']],
    sdk: [['k', 'from'], ['', ' openai '], ['k', 'import'], ['', ' OpenAI\n\nclient = OpenAI(\n    base_url="' + origin + '/v1",\n    api_key="fs-sk-...",\n)\n'], ['c', '# Anthropic SDK: base_url="' + origin + '"（不加 /v1）']]
  };
  var termCode = $('#termCode');
  var curClient = 'claude-code';
  var typeTimer = null;
  function renderCmd(segs, upto) {
    var out = '', left = upto;
    for (var i = 0; i < segs.length && left > 0; i++) {
      var t = segs[i][1].slice(0, left); left -= t.length;
      out += segs[i][0] ? '<span class="' + segs[i][0] + '">' + esc(t) + '</span>' : esc(t);
    }
    return out;
  }
  function typeCmd(key, instant) {
    curClient = key;
    clearInterval(typeTimer);
    var segs = CMDS[key];
    var total = segs.reduce(function (n, s) { return n + s[1].length; }, 0);
    if (instant || !G) { termCode.innerHTML = renderCmd(segs, total); return; }
    var n = 0;
    typeTimer = setInterval(function () { n += 3; termCode.innerHTML = renderCmd(segs, n); if (n >= total) clearInterval(typeTimer); }, 16);
  }
  var tTabs = $$('#termTabs button');
  var tInk = $('.term-ink');
  function moveInk() {
    var b = $('#termTabs button.is-on');
    if (!b || !tInk) return;
    tInk.style.width = b.offsetWidth - 28 + 'px';
    tInk.style.transform = 'translateX(' + (b.offsetLeft + 14) + 'px)';
  }
  tTabs.forEach(function (b) {
    b.addEventListener('click', function () {
      tTabs.forEach(function (x) { x.classList.toggle('is-on', x === b); });
      moveInk(); typeCmd(b.getAttribute('data-client'));
    });
  });
  $('#termCopy').addEventListener('click', function () {
    var btn = this;
    var text = CMDS[curClient].filter(function (s) { return s[0] !== 'p' && s[0] !== 'c'; }).map(function (s) { return s[1]; }).join('').replace(/\\\n\s*/g, '').trim();
    var done = function () { btn.classList.add('is-done'); setTimeout(function () { btn.classList.remove('is-done'); }, 1400); };
    if (navigator.clipboard) navigator.clipboard.writeText(text).then(done, done); else done();
  });
  window.addEventListener('resize', function () { moveInk(); moveSeg(); });
  moveInk();
  typeCmd('claude-code', true);

  /* ---------------- Pricing segmented control ---------------- */
  var segBtns = $$('#priceSeg button');
  var segPill = $('.seg-pill');
  function moveSeg() {
    var b = $('#priceSeg button.is-on');
    if (!b || !segPill) return;
    segPill.style.width = b.offsetWidth + 'px';
    segPill.style.transform = 'translateX(' + b.offsetLeft + 'px)';
  }
  segBtns.forEach(function (b) {
    b.addEventListener('click', function () {
      var key = b.getAttribute('data-pane');
      segBtns.forEach(function (x) { x.classList.toggle('is-on', x === b); });
      $$('.price-pane').forEach(function (p) { p.classList.toggle('is-on', p.getAttribute('data-pane') === key); });
      moveSeg();
      var pane = $('.price-pane[data-pane="' + key + '"]');
      if (G) gsap.fromTo($$('.tag, .mt-row', pane), { opacity: 0, y: 22, rotate: function (i) { return i % 2 ? 0.8 : -0.8; } }, { opacity: 1, y: 0, rotate: 0, duration: 0.7, stagger: 0.06, ease: 'expo.out' });
    });
  });
  moveSeg();

  /* ---------------- Data: status ---------------- */
  var firstStatus = true;
  function fmtInt(n) { return Number(n || 0).toLocaleString(lang() === 'en' ? 'en-US' : 'zh-CN'); }
  function compact(n) {
    n = Number(n) || 0;
    if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
    if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'K';
    return String(n);
  }
  function renderStatus(d) {
    var dot = $('#statusPill .status-dot');
    var st = d.overallStatus === 'operational' ? 'operational' : d.overallStatus === 'down' || d.overallStatus === 'outage' ? 'down' : 'degraded';
    dot.setAttribute('data-state', st);
    var s = d.summary || {};
    var avail = s.availability24hPct != null ? s.availability24hPct + '%' : '—';
    $('#statusPillText').innerHTML = st === 'operational'
      ? bi('全部线路正常 · 24h 可用率 ' + avail, 'All routes operational · 24h ' + avail)
      : st === 'degraded'
        ? bi('部分线路拥挤，已自动切换备用 · 24h ' + avail, 'Some routes busy, auto-rerouted · 24h ' + avail)
        : bi('部分线路维护中', 'Some routes under maintenance');
    var tm = d.trustMetrics || {};
    var facts = {
      availability: avail,
      verified: tm.modelDialTestedModels != null ? (tm.modelDialVerifiedRatePct != null ? tm.modelDialVerifiedRatePct + '%' : '—') : '—',
      bpe: tm.bpeSavedTokens30d != null ? compact(tm.bpeSavedTokens30d) : '—'
    };
    $$('[data-live]').forEach(function (el) {
      var v = facts[el.getAttribute('data-live')];
      if (firstStatus && G && /^[\d.]+/.test(v)) rollText(el, v); else el.textContent = v;
    });
    var models = (d.models || []).slice(0, 6);
    var list = $('#boardList');
    if (!models.length) { list.innerHTML = '<li class="board-row"><span class="board-meta">' + bi('暂无公开模型', 'No public models yet') + '</span></li>'; return; }
    list.innerHTML = models.map(function (m) {
      var tier = m.status === 'down' || m.status === 'maintenance' ? 'down' : m.ttftTier === 'congested' ? 'congested' : 'ok';
      var pill = tier === 'down' ? '<span class="pill pill--down">' + bi('维护', 'Maint.') + '</span>'
        : tier === 'congested' ? '<span class="pill pill--warn">' + bi('拥挤', 'Busy') + '</span>'
          : '<span class="pill pill--ok">' + bi('正常', 'OK') + '</span>';
      var ttft = m.ttftP50Ms != null ? 'P50 ' + (m.ttftP50Ms >= 1000 ? (m.ttftP50Ms / 1000).toFixed(1) + 's' : m.ttftP50Ms + 'ms') : '';
      var ver = m.verificationBadge && m.verificationBadge.status === 'verified' ? '<span class="pill">' + bi('已验真', 'Verified') + '</span>' : '';
      var pct = m.availability24hPct != null ? m.availability24hPct : (tier === 'down' ? 0 : 100);
      return '<li class="board-row"><span class="board-model">' + esc(m.modelId) + '</span><span class="board-meta">' + (ttft ? esc(ttft) + ' · ' : '') + ver + pill + '</span>' +
        '<span class="board-bar"><span data-tier="' + tier + '" data-pct="' + Math.max(0, Math.min(100, pct)) + '"></span></span></li>';
    }).join('');
    var bars = $$('.board-bar span', list);
    if (G) {
      if (firstStatus) {
        ScrollTrigger.create({ trigger: list, start: 'top 85%', once: true, onEnter: function () {
          gsap.fromTo(bars, { scaleX: 0 }, { scaleX: function (i, el) { return el.getAttribute('data-pct') / 100; }, duration: 1.4, stagger: 0.1, ease: 'expo.out' });
          gsap.fromTo($$('.board-row', list), { opacity: 0, x: -14 }, { opacity: 1, x: 0, duration: 0.7, stagger: 0.08, ease: 'expo.out' });
        } });
      } else bars.forEach(function (b) { b.style.transform = 'scaleX(' + b.getAttribute('data-pct') / 100 + ')'; });
    } else bars.forEach(function (b) { b.style.transform = 'scaleX(' + b.getAttribute('data-pct') / 100 + ')'; });
    firstStatus = false;
  }
  function loadStatus() {
    fetch('/api/public/status', { headers: { Accept: 'application/json' } })
      .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
      .then(renderStatus)
      .catch(function () {
        $('#statusPill .status-dot').setAttribute('data-state', 'loading');
        $('#statusPillText').innerHTML = bi('查看实时状态', 'View live status');
        $('#boardList').innerHTML = '<li class="board-row"><span class="board-meta">' + bi('实时数据暂不可用，请稍后刷新', 'Live data unavailable, try again shortly') + '</span></li>';
      });
  }
  loadStatus();
  setInterval(function () { if (!document.hidden) loadStatus(); }, 20000);

  /* ---------------- Data: pricing ---------------- */
  var receiptNums = { noCache: 0.152, pay: 0.0438, save: 71, model: 'DeepSeek Flash' };
  function money(n) { return n >= 1 ? n.toFixed(2) : n >= 0.01 ? n.toFixed(3) : n.toFixed(4); }
  function renderPricing(d) {
    var plans = (d.codingMonthlyPlans && d.codingMonthlyPlans.plans) || [];
    var buy = esc(BRAND.billingUrl || BRAND.consoleUrl || '/app');
    $('#planGrid').innerHTML = plans.length ? plans.map(function (p, i) {
      var featured = plans.length > 2 ? i === 1 : i === plans.length - 1;
      return '<article class="tag' + (featured ? ' is-featured' : '') + '">' +
        (p.badge ? '<span class="pill tag-badge">' + esc(p.badge) + '</span>' : '') +
        '<h3 class="tag-name">' + esc(p.name) + '</h3>' +
        '<div class="tag-price"><b>¥' + esc(p.priceCny) + '</b><small>/ ' + esc(p.durationDays || 30) + bi(' 天', ' days') + '</small></div>' +
        (p.valueLeverage ? '<p class="tag-sub">' + esc(p.valueLeverage) + '</p>' : '') +
        '<p class="tag-desc">' + esc(p.targetUsers || '') + '</p>' +
        '<a class="btn ' + (featured ? 'btn--ink' : 'btn--paper') + '" href="' + buy + '">' + bi('选这张', 'Choose') + '</a></article>';
    }).join('') : '<p class="empty-note">' + bi('站点暂未开放月卡', 'No monthly plans yet') + '</p>';

    var tiers = (d.paygTopup && d.paygTopup.tiers) || [];
    var unit = (d.currencyAndUnits && d.currencyAndUnits.displayUnitLabel) || '积分';
    $('#topupGrid').innerHTML = tiers.length ? tiers.slice(0, 4).map(function (t, i) {
      var bonus = t.bonusCredits ? ' + ' + fmtInt(t.bonusCredits) + ' ' + esc(unit) : '';
      return '<article class="tag' + (i === 0 ? ' is-featured' : '') + '">' +
        (t.badge ? '<span class="pill tag-badge">' + esc(t.badge) + '</span>' : '') +
        '<h3 class="tag-name">' + esc(t.name) + '</h3>' +
        '<div class="tag-price"><b>¥' + esc(t.amountCny) + '</b></div>' +
        '<p class="tag-sub">' + fmtInt(t.baseCredits) + ' ' + esc(unit) + bonus + '</p>' +
        '<p class="tag-desc">' + esc(t.highlightNote || (d.paygTopup.validityNote || '')) + '</p>' +
        '<a class="btn ' + (i === 0 ? 'btn--ink' : 'btn--paper') + '" href="' + buy + '">' + bi('去充值', 'Top up') + '</a></article>';
    }).join('') : '<p class="empty-note">' + bi('站点暂未开放在线充值', 'Online top-up not available') + '</p>';

    var live = d.liveModelPricing || [];
    $('#modelTable').innerHTML = live.length
      ? '<div class="mt-row mt-head"><span>' + bi('模型', 'Model') + '</span><span>' + bi('输入 / 百万', 'Input / 1M') + '</span><span>' + bi('缓存读 / 百万', 'Cache read / 1M') + '</span><span>' + bi('输出 / 百万', 'Output / 1M') + '</span></div>' +
        live.map(function (m) {
          var cell = function (v) { return v == null ? '—' : '¥' + esc(v); };
          if (m.perRequestCny != null) return '<div class="mt-row"><b>' + esc(m.label) + '</b><span>' + cell(m.perRequestCny) + bi(' / 次', ' / req') + '</span><span>—</span><span>—</span></div>';
          return '<div class="mt-row"><b>' + esc(m.label) + (m.offPeakDiscount ? ' <span class="pill">' + bi('谷时 5 折', 'Off-peak 50%') + '</span>' : '') + '</b><span>' + cell(m.inputPerMCny) + '</span><span>' + cell(m.cacheReadPerMCny) + '</span><span>' + cell(m.outputPerMCny) + '</span></div>';
        }).join('')
      : '<p class="empty-note">' + bi('暂无公开单价', 'No public prices yet') + '</p>';

    // Receipt uses the first live chat model price
    var chat = live.filter(function (m) { return m.inputPerMCny != null && m.outputPerMCny != null; })[0];
    if (chat) {
      var inTok = 0.12, outTok = 0.008, hit = 0.92;
      var cr = chat.cacheReadPerMCny != null ? chat.cacheReadPerMCny : chat.inputPerMCny * 0.1;
      var no = inTok * chat.inputPerMCny + outTok * chat.outputPerMCny;
      var pay = inTok * (1 - hit) * chat.inputPerMCny + inTok * hit * cr + outTok * chat.outputPerMCny;
      receiptNums = { noCache: no, pay: pay, save: Math.round((1 - pay / no) * 100), model: chat.label };
    }
    $('#rcNoCache').textContent = money(receiptNums.noCache);
    $('#rcSave').textContent = receiptNums.save + '%';
    $('#receiptModel').textContent = receiptNums.model;
    if (!G || receiptPrinted) $('#rcPay').textContent = money(receiptNums.pay);

    var newcomer = tiers.filter(function (t) { return t.limitPerUser === 1; })[0];
    if (newcomer) $('#nightSub').innerHTML = bi('新用户 ¥' + esc(newcomer.amountCny) + ' ' + esc(newcomer.name) + '，跑通全部模型。', 'New users: ¥' + esc(newcomer.amountCny) + ' starter pack, every model included.');
  }
  fetch('/api/public/pricing', { headers: { Accept: 'application/json' } })
    .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
    .then(renderPricing)
    .catch(function () {
      ['#planGrid', '#topupGrid', '#modelTable'].forEach(function (s) { $(s).innerHTML = '<p class="empty-note">' + bi('价格加载失败，请前往 <a href="/pricing">价格页</a> 查看', 'Could not load prices — see <a href="/pricing">pricing</a>') + '</p>'; });
    });

  /* ---------------- Data: FAQ ---------------- */
  function bindFaq() {
    $$('.faq-item').forEach(function (item) {
      var q = $('.faq-q', item), a = $('.faq-a', item);
      q.addEventListener('click', function () {
        var open = !item.classList.contains('is-open');
        item.classList.toggle('is-open', open);
        q.setAttribute('aria-expanded', String(open));
        if (G) gsap.to(a, { height: open ? 'auto' : 0, duration: open ? 0.55 : 0.4, ease: open ? 'expo.out' : 'power2.inOut' });
        else a.style.height = open ? 'auto' : '0';
      });
    });
  }
  fetch('/api/public/faq', { headers: { Accept: 'application/json' } })
    .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
    .then(function (d) {
      var items = (d.faqItems || []).slice(0, 7);
      $('#faqList').innerHTML = items.map(function (f, i) {
        return '<div class="faq-item"><button type="button" class="faq-q" aria-expanded="false" aria-controls="faq-a-' + i + '"><span>' + esc(f.question) + '</span><span class="plus" aria-hidden="true"></span></button>' +
          '<div class="faq-a" id="faq-a-' + i + '"><p>' + esc(f.summary || '') + '</p></div></div>';
      }).join('');
      bindFaq();
      if (G) gsap.fromTo('.faq-item', { opacity: 0, y: 18 }, { opacity: 1, y: 0, duration: 0.8, stagger: 0.06, ease: 'expo.out', scrollTrigger: { trigger: '#faqList', start: 'top 85%', once: true } });
    })
    .catch(function () { $('#faqList').innerHTML = '<p class="empty-note">' + bi('常见问题暂时无法加载', 'FAQ unavailable right now') + '</p>'; });

  /* ---------------- Receipt time & tools tape ---------------- */
  var now = new Date();
  $('#receiptTime').textContent = pad(now.getHours()) + ':' + pad(now.getMinutes());
  var tapeTrack = $('.tools-track');
  if (tapeTrack) { var clone = tapeTrack.cloneNode(true); clone.setAttribute('aria-hidden', 'true'); tapeTrack.parentNode.appendChild(clone); }

  /* ============ Motion (GSAP) ============ */
  var receiptPrinted = false;
  if (!G) {
    $$('[data-roll]').forEach(function (el) { el.textContent = el.getAttribute('data-roll'); });
    $('#rcPay').textContent = money(receiptNums.pay);
    $$('.faq-a').forEach(function (a) { a.style.height = '0'; });
    return;
  }
  gsap.registerPlugin(ScrollTrigger, SplitText);

  function rollText(el, target) {
    var m = String(target).match(/^([\d.]+)(.*)$/);
    if (!m) { el.textContent = target; return; }
    var to = parseFloat(m[1]), dec = (m[1].split('.')[1] || '').length, suffix = m[2];
    var o = { v: 0 };
    gsap.to(o, { v: to, duration: 1.6, ease: 'expo.out', onUpdate: function () { el.textContent = o.v.toFixed(dec) + suffix; } });
  }

  // Smooth scroll
  var lenis = null;
  if (typeof window.Lenis !== 'undefined') {
    lenis = new Lenis({ duration: 1.1, smoothWheel: true });
    lenis.on('scroll', ScrollTrigger.update);
    gsap.ticker.add(function (t) { lenis.raf(t * 1000); });
    gsap.ticker.lagSmoothing(0);
    $$('a[href^="#"]').forEach(function (a) {
      a.addEventListener('click', function (e) {
        var id = a.getAttribute('href');
        var el = id.length > 1 && $(id);
        if (!el) return;
        e.preventDefault();
        lenis.scrollTo(el, { offset: id === '#top' ? 0 : -70, duration: 1.3 });
      });
    });
  }

  // Header & progress
  var header = $('#siteHeader');
  var lastY = 0;
  ScrollTrigger.create({ start: 0, end: 'max', onUpdate: function (s) {
    var y = s.scroll();
    header.classList.toggle('is-scrolled', y > 24);
    if (y > 500 && y > lastY + 2) header.classList.add('is-hidden');
    else if (y < lastY - 2) header.classList.remove('is-hidden');
    lastY = y;
    gsap.set('#scrollBar', { scaleX: s.progress });
  } });
  $$('.topnav-link').forEach(function (a) {
    var sec = $(a.getAttribute('href'));
    if (sec) ScrollTrigger.create({ trigger: sec, start: 'top 55%', end: 'bottom 55%', onToggle: function (s) { a.classList.toggle('is-active', s.isActive); } });
  });

  // Split helper with CJK punctuation glued to the previous char
  function split(el, keepWords) {
    var isEn = keepWords || !!(el.closest && el.closest('.en'));
    var chars = new SplitText(el, { type: isEn ? 'words,chars' : 'chars', charsClass: 'char', wordsClass: 'word' }).chars;
    return chars.filter(function (c, i) {
      if (i > 0 && /^[，。、：；！？,.]$/.test(c.textContent) && chars[i - 1].parentNode === c.parentNode) { chars[i - 1].textContent += c.textContent; c.remove(); return false; }
      return true;
    });
  }
  function ink(chars, o) {
    return gsap.fromTo(chars, { opacity: 0, yPercent: 40, rotate: 4, filter: 'blur(12px)' }, Object.assign({ opacity: 1, yPercent: 0, rotate: 0, filter: 'blur(0px)', duration: 1.1, stagger: 0.03, ease: 'expo.out' }, o || {}));
  }

  // Hero
  var heroChars = [];
  $$('#heroTitle .t-line').forEach(function (l) {
    $$('.t-mark', l).forEach(function (m) { heroChars = heroChars.concat(split(m, true)); });
    Array.prototype.slice.call(l.childNodes).forEach(function (n) {
      if (n.nodeType === 3 && n.textContent.trim()) {
        var span = document.createElement('span'); span.textContent = n.textContent; l.replaceChild(span, n);
      }
    });
    $$(':scope > span:not(.t-mark)', l).forEach(function (s) { heroChars = heroChars.concat(split(s, true)); });
  });
  heroChars.sort(function (a, b) { return a.compareDocumentPosition(b) & 2 ? 1 : -1; });
  gsap.set('.t-mark', { '--mark': 0 });
  var heroTl = gsap.timeline({ delay: 0.1 });
  heroTl
    .fromTo('#heroArt', { opacity: 0, scale: 1.08, filter: 'blur(10px)' }, { opacity: 1, scale: 1, filter: 'blur(0px)', duration: 2, ease: 'expo.out' }, 0)
    .fromTo('#statusPill', { opacity: 0, y: 12, filter: 'blur(6px)' }, { opacity: 1, y: 0, filter: 'blur(0px)', duration: 0.8, ease: 'expo.out' }, 0.1)
    .add(ink(heroChars), 0.2)
    .to('.t-mark', { '--mark': 1, duration: 0.9, ease: 'power3.inOut' }, 0.9)
    .fromTo('.hero-sub, .hero-cta', { opacity: 0, y: 18, filter: 'blur(6px)' }, { opacity: 1, y: 0, filter: 'blur(0px)', duration: 0.9, stagger: 0.09, ease: 'expo.out' }, 0.7)
    .set('.receipt-wrap', { opacity: 1 }, 0.6)
    .add(printReceipt, 0.7);
  gsap.to('#heroArt', { yPercent: -6, scale: 1.05, ease: 'none', scrollTrigger: { trigger: '.hero', start: 'top top', end: 'bottom top', scrub: true } });
  gsap.to('.receipt-wrap', { y: -90, rotate: 2, ease: 'none', scrollTrigger: { trigger: '.hero', start: 'top top', end: 'bottom top', scrub: true } });

  // Signature: receipt printing out of a slot, numbers rolling, stamp slam
  function printReceipt() {
    var r = $('#receipt');
    var lines = $$('.receipt-head, .receipt-title, .receipt-lines li, .receipt-foot', r);
    var stamp = $('#receiptStamp');
    var payEl = $('#rcPay');
    var rollEl = $('[data-roll]', r);
    var o = { pay: 0, roll: 0 };
    gsap.killTweensOf([r, lines, stamp, o]);
    var tl = gsap.timeline({ onComplete: function () { receiptPrinted = true; } });
    tl.fromTo(r, { clipPath: 'inset(0 0 100% 0)', y: -24 }, { clipPath: 'inset(0 0 0% 0)', y: 0, duration: 1.5, ease: 'steps(14)' }, 0)
      .fromTo(r, { rotate: 0 }, { rotate: -1.6, duration: 0.6, ease: 'back.out(3)' }, 1.45)
      .fromTo(lines, { opacity: 0 }, { opacity: 1, duration: 0.05, stagger: 0.1, ease: 'none' }, 0.05)
      .to(o, { roll: Number(rollEl.getAttribute('data-roll')), duration: 1.2, ease: 'expo.out', onUpdate: function () { rollEl.textContent = Math.round(o.roll); } }, 0.5)
      .fromTo('.r-strike', { '--strike': 0 }, { '--strike': 1, duration: 0.45, ease: 'power2.out' }, 1.1)
      .to(o, { pay: receiptNums.pay, duration: 1.1, ease: 'expo.out', onUpdate: function () { payEl.textContent = money(o.pay); } }, 1.2)
      .fromTo(stamp, { opacity: 0, scale: 2.6, rotate: -26 }, { opacity: 1, scale: 1, rotate: -12, duration: 0.42, ease: 'power4.in' }, 1.9)
      .to(stamp, { scaleX: 1.08, scaleY: 0.9, duration: 0.07 }, '>')
      .to(stamp, { scaleX: 1, scaleY: 1, duration: 0.5, ease: 'elastic.out(1, 0.5)' }, '>')
      .fromTo(r, { x: 0 }, { x: 2, duration: 0.05, repeat: 3, yoyo: true, ease: 'none' }, 2.32);
    return tl;
  }
  $('#receipt').addEventListener('click', function () { if (receiptPrinted) { receiptPrinted = false; printReceipt(); } });

  // Titles & reveals
  $$('.fx-title').forEach(function (el) {
    var chars = [];
    $$('.zh, .en', el).forEach(function (s) { chars = chars.concat(split(s)); });
    gsap.set(chars, { opacity: 0 });
    ScrollTrigger.create({ trigger: el, start: 'top 86%', once: true, onEnter: function () { ink(chars, { duration: 1, stagger: 0.025 }); } });
  });
  $$('.fx-in').forEach(function (el) {
    if (el.closest('.hero')) return;
    gsap.fromTo(el, { opacity: 0, y: 24, filter: 'blur(6px)' }, { opacity: 1, y: 0, filter: 'blur(0px)', duration: 1, ease: 'expo.out', scrollTrigger: { trigger: el, start: 'top 90%', once: true } });
  });
  ScrollTrigger.create({ trigger: '#term', start: 'top 78%', once: true, onEnter: function () { typeCmd(curClient); } });
  gsap.fromTo('#term', { rotateX: 12, transformPerspective: 1400 }, { rotateX: 0, ease: 'none', scrollTrigger: { trigger: '#term', start: 'top bottom', end: 'center center', scrub: true } });
  ScrollTrigger.create({ trigger: '#planGrid', start: 'top 88%', once: true, onEnter: function () {
    gsap.fromTo('#planGrid .tag', { opacity: 0, y: 40, rotate: function (i) { return i % 2 ? 1.5 : -1.5; } }, { opacity: 1, y: 0, rotate: 0, duration: 1, stagger: 0.1, ease: 'expo.out' });
  } });
  gsap.fromTo('.night-art', { yPercent: -8, scale: 1.08 }, { yPercent: 8, scale: 1, ease: 'none', scrollTrigger: { trigger: '.night', start: 'top bottom', end: 'bottom top', scrub: true } });
  window.addEventListener('load', function () { ScrollTrigger.refresh(); });
})();
