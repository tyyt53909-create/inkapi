/* ==========================================================================
   Flash Studio · Project Landing — ink & paper motion engine
   GSAP + ScrollTrigger + SplitText + DrawSVG + Lenis (all vendored locally)
   ========================================================================== */
(function () {
  'use strict';

  var root = document.documentElement;
  var reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var hasGsap = typeof window.gsap !== 'undefined';
  var $ = function (s, c) { return (c || document).querySelector(s); };
  var $$ = function (s, c) { return Array.prototype.slice.call((c || document).querySelectorAll(s)); };
  var lang = function () { return root.getAttribute('data-lang') === 'en' ? 'en' : 'zh'; };
  var pad = function (n) { return (n < 10 ? '0' : '') + n; };
  var clock = function () { var d = new Date(); return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()); };

  /* ---------------- Language ---------------- */
  var langBtn = $('#langToggle');
  if (langBtn) {
    langBtn.addEventListener('click', function () {
      var next = lang() === 'zh' ? 'en' : 'zh';
      root.setAttribute('data-lang', next);
      root.setAttribute('lang', next === 'en' ? 'en' : 'zh-CN');
      try { localStorage.setItem('fs-landing-lang', next); } catch (_) {}
      if (hasGsap) {
        gsap.set('.char, .hero-in, .reveal', { clearProps: 'filter', opacity: 1, y: 0, yPercent: 0, rotate: 0 });
        window.ScrollTrigger && ScrollTrigger.refresh();
      }
      typeCommand(currentCmd, true);
    });
  }

  /* ---------------- Terminal ---------------- */
  var COMMANDS = [
    [
      ['p', '$ '], ['', 'git clone https://github.com/tyyt53909-create/flash-studio.git\n'],
      ['p', '$ '], ['', 'cd flash-studio && cp .env.example .env\n'],
      ['p', '$ '], ['', 'docker compose up -d --build\n'],
      ['c', '# ✓ gateway listening on http://localhost:3456']
    ],
    [
      ['p', '$ '], ['', 'npm install && npm --prefix web install\n'],
      ['p', '$ '], ['', 'npm run build\n'],
      ['p', '$ '], ['', 'npm start\n'],
      ['c', '# ✓ console ready at http://127.0.0.1:3456/app']
    ],
    [
      ['p', '$ '], ['', "curl -fsSL 'https://your-gateway/setup/claude-code' \\\n    | FLASH_KEY='fs-sk-...' sh\n"],
      ['c', '# ✓ settings merged · .bak saved · connectivity OK\n'],
      ['p', '$ '], ['', 'claude']
    ]
  ];
  var termCode = $('#termCode');
  var currentCmd = 0;
  var typeTimer = null;
  function plainCommand(i) {
    return COMMANDS[i].filter(function (s) { return s[0] !== 'p' && s[0] !== 'c'; }).map(function (s) { return s[1].replace(/\\\n\s*/g, ''); }).join('').trim();
  }
  function renderSegments(segs, upto) {
    var html = '';
    var left = upto;
    for (var k = 0; k < segs.length && left > 0; k++) {
      var t = segs[k][1].slice(0, left);
      left -= t.length;
      var esc = t.replace(/&/g, '&amp;').replace(/</g, '&lt;');
      html += segs[k][0] ? '<span class="' + segs[k][0] + '">' + esc + '</span>' : esc;
    }
    return html;
  }
  function typeCommand(i, instant) {
    if (!termCode) return;
    currentCmd = i;
    clearInterval(typeTimer);
    var segs = COMMANDS[i];
    var total = segs.reduce(function (n, s) { return n + s[1].length; }, 0);
    if (instant || reduced) { termCode.innerHTML = renderSegments(segs, total); return; }
    var n = 0;
    typeTimer = setInterval(function () {
      n += 2;
      termCode.innerHTML = renderSegments(segs, n);
      if (n >= total) clearInterval(typeTimer);
    }, 16);
  }
  var tabs = $$('.term-tabs button');
  var tabInk = $('.term-tab-ink');
  function moveTabInk(btn) {
    if (!tabInk || !btn) return;
    tabInk.style.width = btn.offsetWidth - 28 + 'px';
    tabInk.style.transform = 'translateX(' + (btn.offsetLeft + 14) + 'px)';
  }
  tabs.forEach(function (b) {
    b.addEventListener('click', function () {
      tabs.forEach(function (x) { x.classList.toggle('is-on', x === b); });
      moveTabInk(b);
      typeCommand(Number(b.getAttribute('data-cmd')));
    });
  });
  window.addEventListener('resize', function () { moveTabInk($('.term-tabs button.is-on')); });
  moveTabInk(tabs[0]);
  var copyBtn = $('#termCopy');
  if (copyBtn) {
    copyBtn.addEventListener('click', function () {
      var text = plainCommand(currentCmd);
      var done = function () {
        copyBtn.classList.add('is-done');
        setTimeout(function () { copyBtn.classList.remove('is-done'); }, 1400);
      };
      if (navigator.clipboard) navigator.clipboard.writeText(text).then(done, done); else done();
    });
  }

  /* ---------------- Fallback without GSAP / reduced motion ---------------- */
  if (!hasGsap || reduced) {
    root.classList.remove('js');
    typeCommand(0, true);
    $$('.odo').forEach(function (el) { el.textContent = (el.dataset.prefix || '') + el.dataset.to + (el.dataset.suffix || ''); });
    initGuardStatic();
    return;
  }

  gsap.registerPlugin(ScrollTrigger, SplitText, DrawSVGPlugin);
  gsap.defaults({ ease: 'expo.out' });

  /* ---------------- Smooth scroll (Lenis) ---------------- */
  var lenis = null;
  if (typeof window.Lenis !== 'undefined') {
    lenis = new Lenis({ duration: 1.15, smoothWheel: true, wheelMultiplier: 0.95 });
    lenis.on('scroll', ScrollTrigger.update);
    gsap.ticker.add(function (t) { lenis.raf(t * 1000); });
    gsap.ticker.lagSmoothing(0);
    $$('a[href^="#"]').forEach(function (a) {
      a.addEventListener('click', function (e) {
        var id = a.getAttribute('href');
        var target = id.length > 1 && $(id);
        if (!target) return;
        e.preventDefault();
        lenis.scrollTo(target, { offset: id === '#top' ? 0 : -40, duration: 1.4 });
      });
    });
  }

  /* ---------------- Nav + scroll line ---------------- */
  var nav = $('#nav');
  var lastY = 0;
  ScrollTrigger.create({
    start: 0, end: 'max',
    onUpdate: function (self) {
      var y = self.scroll();
      nav.classList.toggle('is-scrolled', y > 24);
      nav.classList.toggle('is-hidden', y > 600 && y > lastY + 2);
      if (y < lastY - 2) nav.classList.remove('is-hidden');
      lastY = y;
      gsap.set('#scrollLine', { scaleX: self.progress });
    }
  });
  $$('.nav-links a').forEach(function (a) {
    var sec = $(a.getAttribute('href'));
    if (!sec) return;
    ScrollTrigger.create({
      trigger: sec, start: 'top 55%', end: 'bottom 55%',
      onToggle: function (s) { a.classList.toggle('is-active', s.isActive); }
    });
  });

  /* ---------------- Split helpers: ink-bleed characters ---------------- */
  function splitChars(el) {
    // English: keep words intact; Chinese: allow wrapping between characters
    var isEn = el.classList.contains('en') || !!(el.closest && el.closest('.en'));
    var chars = new SplitText(el, { type: isEn ? 'words,chars' : 'chars', charsClass: 'char', wordsClass: 'word' }).chars;
    // Kinsoku: glue CJK closing punctuation to the previous character so it never starts a line
    return chars.filter(function (c, i) {
      if (i > 0 && /^[，。、：；！？」』）》,.]$/.test(c.textContent) && chars[i - 1].parentNode === c.parentNode) {
        chars[i - 1].textContent += c.textContent;
        c.remove();
        return false;
      }
      return true;
    });
  }
  function inkBleed(chars, opts) {
    return gsap.fromTo(chars,
      { opacity: 0, yPercent: 42, rotate: 4, filter: 'blur(14px)' },
      Object.assign({ opacity: 1, yPercent: 0, rotate: 0, filter: 'blur(0px)', duration: 1.15, stagger: 0.035, ease: 'expo.out' }, opts || {}));
  }

  /* ---------------- Hero intro ---------------- */
  var heroChars = [];
  $$('.hero-title .split').forEach(function (el) { heroChars = heroChars.concat(splitChars(el)); });
  var heroTl = gsap.timeline({ delay: 0.15 });
  heroTl
    .fromTo('.hero-art-img', { opacity: 0, scale: 1.08, filter: 'blur(10px)' }, { opacity: 0.78, scale: 1, filter: 'blur(0px)', duration: 2.2, ease: 'expo.out' }, 0)
    .fromTo('.hero-in.eyebrow', { opacity: 0, y: 14, filter: 'blur(6px)' }, { opacity: 1, y: 0, filter: 'blur(0px)', duration: 0.8 }, 0.1)
    .add(inkBleed(heroChars), 0.2)
    .fromTo('.ink-word .brush path', { drawSVG: '0%' }, { drawSVG: '100%', duration: 1.1, ease: 'power3.inOut' }, 0.95)
    .fromTo('.hero-sub, .hero-cta', { opacity: 0, y: 18, filter: 'blur(6px)' }, { opacity: 1, y: 0, filter: 'blur(0px)', duration: 0.9, stagger: 0.09 }, 0.75)
    .fromTo('.router', { opacity: 0, y: 40, rotate: 2.5, filter: 'blur(8px)' }, { opacity: 1, y: 0, rotate: -1.2, filter: 'blur(0px)', duration: 1.3 }, 0.55)
    .fromTo('.lane', { drawSVG: '0%' }, { drawSVG: '100%', duration: 1.2, stagger: 0.06, ease: 'power2.inOut' }, 0.9)
    .fromTo('.nodes .node', { opacity: 0, scale: 0.6, transformOrigin: '50% 50%' }, { opacity: 1, scale: 1, duration: 0.7, stagger: 0.05, ease: 'back.out(2)' }, 1.0)
    .fromTo('.core', { scale: 0, transformOrigin: '50% 50%' }, { scale: 1, duration: 0.8, ease: 'back.out(2.2)' }, 1.15)
    .add(function () { startRouter(); }, 1.9);

  // Hero parallax on scroll
  gsap.to('.hero-art-img', { yPercent: -8, scale: 1.06, ease: 'none', scrollTrigger: { trigger: '.hero', start: 'top top', end: 'bottom top', scrub: true } });
  gsap.to('.hero-copy', { y: -60, opacity: 0.2, ease: 'none', scrollTrigger: { trigger: '.hero', start: 'top top', end: 'bottom top', scrub: true } });
  gsap.to('.router', { y: -110, rotate: -3, ease: 'none', scrollTrigger: { trigger: '.hero', start: 'top top', end: 'bottom top', scrub: true } });

  /* ---------------- Router simulation (signature) ---------------- */
  var dropsG = $('#drops');
  var laneIn = [0, 1, 2, 3].map(function (i) { return $('#c' + i); });
  var laneOut = [0, 1, 2, 3, 4].map(function (i) { return $('#u' + i); });
  var upNodes = $$('.node.up');
  var stamp = $('#limitStamp');
  var logTime = $('#logTime');
  var logText = $('#logText');
  var SVGNS = 'http://www.w3.org/2000/svg';
  var sticky = [0, 1, 2, 3];
  var blocked = -1;
  var routerOn = false;
  var spawnTimer = null;
  var eventTimer = null;
  var UP_NAMES = ['Claude Max', 'Codex Pro', 'vLLM · 4090', 'DeepSeek', 'Gemini'];
  var FALLBACK = { 0: 3, 1: 4 };

  function setLog(zh, en) {
    if (!logText) return;
    logTime.textContent = clock();
    gsap.fromTo(logText, { opacity: 0, y: 6 }, { opacity: 1, y: 0, duration: 0.45, ease: 'power2.out' });
    logText.innerHTML = '<span class="zh">' + zh + '</span><span class="en">' + en + '</span>';
  }
  function along(path, dot, dur, onDone) {
    var len = path.getTotalLength();
    var o = { t: 0 };
    return gsap.to(o, {
      t: 1, duration: dur, ease: 'sine.inOut',
      onUpdate: function () {
        var p = path.getPointAtLength(o.t * len);
        dot.setAttribute('cx', p.x); dot.setAttribute('cy', p.y);
      },
      onComplete: onDone
    });
  }
  function spawnDrop() {
    if (!routerOn) return;
    var c = Math.floor(Math.random() * 4);
    var u = sticky[c];
    var hot = blocked >= 0 && FALLBACK[blocked] === u && (c === blocked);
    var dot = document.createElementNS(SVGNS, 'circle');
    dot.setAttribute('r', hot ? 5 : 4);
    dot.setAttribute('class', 'drop' + (hot ? ' drop-hot' : ''));
    dropsG.appendChild(dot);
    gsap.fromTo(dot, { opacity: 0 }, { opacity: 1, duration: 0.2 });
    along(laneIn[c], dot, 0.95, function () {
      gsap.fromTo('.core-ring', { scale: 0.9, opacity: 0.55 }, { scale: 1.35, opacity: 0, duration: 0.9, stagger: 0.15, ease: 'expo.out', overwrite: true });
      along(laneOut[u], dot, 0.95, function () {
        var node = upNodes[u];
        node.classList.add('is-hit');
        setTimeout(function () { node.classList.remove('is-hit'); }, 260);
        gsap.to(dot, { opacity: 0, attr: { r: 9 }, duration: 0.35, ease: 'power2.out', onComplete: function () { dot.remove(); } });
      });
    });
  }
  function block(u) {
    blocked = u;
    var node = upNodes[u];
    node.classList.add('is-blocked');
    laneOut[u].classList.add('is-blocked');
    var fb = FALLBACK[u];
    laneOut[fb].classList.add('is-hot');
    sticky = sticky.map(function (x) { return x === u ? fb : x; });
    var bb = node.getBBox();
    var tr = node.transform.baseVal.consolidate().matrix;
    gsap.set(stamp, { attr: { transform: 'translate(' + (tr.e + bb.width / 2) + ' ' + (tr.f + bb.height / 2) + ') rotate(-10)' } });
    gsap.fromTo(stamp, { opacity: 0, scale: 2.2, transformOrigin: '50% 50%' }, { opacity: 1, scale: 1, duration: 0.45, ease: 'back.out(3)' });
    setLog(
      UP_NAMES[u] + ' 返回 <b>429</b> → 0.2s 内切到 <em>' + UP_NAMES[fb] + '</em> · 会话不断',
      UP_NAMES[u] + ' returned <b>429</b> → moved to <em>' + UP_NAMES[fb] + '</em> in 0.2s · session intact'
    );
  }
  function unblock() {
    if (blocked < 0) return;
    var u = blocked;
    upNodes[u].classList.remove('is-blocked');
    laneOut[u].classList.remove('is-blocked');
    laneOut[FALLBACK[u]].classList.remove('is-hot');
    sticky = [0, 1, 2, 3];
    blocked = -1;
    gsap.to(stamp, { opacity: 0, scale: 0.8, duration: 0.35 });
    setLog(UP_NAMES[u] + ' 冷却结束，会话回流原上游', UP_NAMES[u] + ' cooled down, sessions flow back');
  }
  function cycle() {
    if (!routerOn) return;
    var u = Math.random() < 0.5 ? 0 : 1;
    block(u);
    eventTimer = setTimeout(function () {
      unblock();
      eventTimer = setTimeout(cycle, 4200);
    }, 3600);
  }
  function startRouter() {
    if (routerOn) return;
    routerOn = true;
    if (logTime) logTime.textContent = clock();
    spawnTimer = setInterval(spawnDrop, 340);
    eventTimer = setTimeout(cycle, 2600);
  }
  function stopRouter() {
    routerOn = false;
    clearInterval(spawnTimer);
    clearTimeout(eventTimer);
  }
  ScrollTrigger.create({
    trigger: '.hero', start: 'top bottom', end: 'bottom top',
    onLeave: stopRouter, onLeaveBack: stopRouter,
    onEnterBack: function () { if (heroTl.progress() === 1) startRouter(); }
  });
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) stopRouter();
    else if (heroTl.progress() === 1 && ScrollTrigger.isInViewport('.hero')) startRouter();
  });

  /* ---------------- Protocol tape (velocity-reactive marquee) ---------------- */
  var tapeTweens = $$('.tape-row').map(function (row) {
    var track = $('.tape-track', row);
    track.parentNode.appendChild(track.cloneNode(true));
    var tracks = $$('.tape-track', row);
    var dir = Number(row.getAttribute('data-dir')) || -1;
    return gsap.fromTo(tracks, { xPercent: dir < 0 ? 0 : -100 }, { xPercent: dir < 0 ? -100 : 0, duration: dir < 0 ? 46 : 38, ease: 'none', repeat: -1 });
  });
  if (lenis) {
    lenis.on('scroll', function (e) {
      var v = Math.min(Math.abs(e.velocity || 0), 60);
      var ts = 1 + v / 6;
      tapeTweens.forEach(function (t) { gsap.to(t, { timeScale: ts, duration: 0.3, overwrite: true }); });
      gsap.to(tapeTweens, { timeScale: 1, duration: 1.2, delay: 0.3, overwrite: false });
    });
  }

  /* ---------------- Section titles + reveals ---------------- */
  $$('.reveal-title').forEach(function (el) {
    var chars = [];
    $$('.zh, .en', el).forEach(function (s) { chars = chars.concat(splitChars(s)); });
    gsap.set(chars, { opacity: 0 });
    ScrollTrigger.create({
      trigger: el, start: 'top 85%', once: true,
      onEnter: function () { inkBleed(chars, { duration: 1, stagger: 0.025 }); }
    });
  });
  $$('.reveal').forEach(function (el) {
    gsap.fromTo(el, { opacity: 0, y: 24, filter: 'blur(6px)' }, {
      opacity: 1, y: 0, filter: 'blur(0px)', duration: 1, ease: 'expo.out',
      scrollTrigger: { trigger: el, start: 'top 88%', once: true }
    });
  });

  var mm = gsap.matchMedia();

  /* ---------------- Sources: pinned horizontal paper rail ---------------- */
  mm.add('(min-width: 821px)', function () {
    var track = $('#sourcesTrack');
    var dist = function () { return Math.max(0, track.scrollWidth - window.innerWidth); };
    var hTween = gsap.to(track, {
      x: function () { return -dist(); }, ease: 'none',
      scrollTrigger: { trigger: '#sourcesPin', start: 'top top+=' + 90, end: function () { return '+=' + dist(); }, pin: true, scrub: 0.8, invalidateOnRefresh: true, anticipatePin: 1 }
    });
    $$('.src-card', track).forEach(function (card, i) {
      gsap.fromTo(card, { rotate: i % 2 ? 1.6 : -1.6, y: 30 }, {
        rotate: 0, y: 0, ease: 'none',
        scrollTrigger: { trigger: card, containerAnimation: hTween, start: 'left right', end: 'center center', scrub: true }
      });
      var img = $('img', card);
      if (img) {
        gsap.fromTo(img, { xPercent: -6, yPercent: -6 }, {
          xPercent: 6, yPercent: -10, ease: 'none',
          scrollTrigger: { trigger: card, containerAnimation: hTween, start: 'left right', end: 'right left', scrub: true }
        });
      }
    });
    return function () { gsap.set(track, { clearProps: 'transform' }); };
  });
  mm.add('(max-width: 820px)', function () {
    $$('.src-card').forEach(function (card) {
      gsap.fromTo(card, { opacity: 0, y: 50, rotate: -1.5 }, { opacity: 1, y: 0, rotate: 0, duration: 1, scrollTrigger: { trigger: card, start: 'top 90%', once: true } });
    });
  });

  /* ---------------- Guard: sticky sheet, page-flip demos ---------------- */
  var demos = $$('.demo');
  var steps = $$('.g-step');
  var dots = $$('.stage-dots i');
  var activeDemo = -1;
  var demoPlayed = {};

  function odometer(el, delay) {
    var to = Number(el.dataset.to) || 0;
    var o = { v: 0 };
    gsap.to(o, {
      v: to, duration: 1.6, delay: delay || 0, ease: 'expo.out',
      onUpdate: function () { el.textContent = (el.dataset.prefix || '') + Math.round(o.v) + (el.dataset.suffix || ''); }
    });
  }
  function runFailover() {
    var demo = demos[1];
    var drop = $('.fl-drop', demo);
    var a = $('.fl-a', demo), b = $('.fl-b', demo), tag = $('.fl-tag-a', demo);
    gsap.killTweensOf([drop, tag]);
    a.classList.remove('is-blocked'); b.classList.remove('is-hot');
    gsap.set(tag, { opacity: 0 });
    var o = { t: 0 };
    var la = a.getTotalLength(), lb = b.getTotalLength();
    var tl = gsap.timeline();
    tl.to(o, { t: 0.62, duration: 0.8, ease: 'sine.in', onUpdate: function () { var p = a.getPointAtLength(o.t * la); drop.setAttribute('cx', p.x); drop.setAttribute('cy', p.y); } })
      .add(function () { a.classList.add('is-blocked'); })
      .fromTo(tag, { opacity: 0, scale: 2, transformOrigin: '50% 50%' }, { opacity: 1, scale: 1, duration: 0.35, ease: 'back.out(3)' })
      .add(function () { b.classList.add('is-hot'); o.t = 0; })
      .to(o, { t: 1, duration: 0.9, ease: 'expo.out', onUpdate: function () { var p = b.getPointAtLength(o.t * lb); drop.setAttribute('cx', p.x); drop.setAttribute('cy', p.y); } }, '+=0.05');
  }
  function stampIn(el, delay) {
    return gsap.fromTo(el, { opacity: 0, scale: 2.4, rotate: -24 }, { opacity: 1, scale: 1, rotate: -12, duration: 0.5, delay: delay || 0, ease: 'back.out(2.6)' });
  }
  function playDemo(i) {
    var d = demos[i];
    if (i === 0) {
      gsap.fromTo($$('.bubble', d), { opacity: 0, y: 14, scale: 0.96 }, { opacity: 1, y: 0, scale: 1, duration: 0.6, stagger: 0.12, ease: 'back.out(1.6)' });
      $$('.odo', d).forEach(function (el, k) { odometer(el, 0.3 + k * 0.15); });
    } else if (i === 1) {
      runFailover();
    } else if (i === 2) {
      gsap.fromTo($$('.ledger-row', d), { opacity: 0, x: -16 }, { opacity: 1, x: 0, duration: 0.55, stagger: 0.14, ease: 'expo.out' });
      stampIn($('.stamp', d), 0.75);
    } else if (i === 3) {
      gsap.fromTo($$('.fingerprint path', d), { drawSVG: '0%' }, { drawSVG: '100%', duration: 1.2, stagger: 0.05, ease: 'power2.inOut' });
      stampIn($('.stamp', d), 1.0);
    }
  }
  function showDemo(i) {
    if (i === activeDemo) return;
    var prev = demos[activeDemo];
    var next = demos[i];
    var dir = i > activeDemo ? 1 : -1;
    if (prev) {
      gsap.to(prev, { rotateY: -14 * dir, x: -40 * dir, opacity: 0, filter: 'blur(4px)', duration: 0.45, ease: 'power2.in', transformOrigin: dir > 0 ? '0% 50%' : '100% 50%', onComplete: function () { prev.classList.remove('is-active'); } });
    }
    next.classList.add('is-active');
    gsap.fromTo(next, { rotateY: 16 * dir, x: 50 * dir, opacity: 0, filter: 'blur(6px)' }, { rotateY: 0, x: 0, opacity: 1, filter: 'blur(0px)', duration: 0.8, delay: prev ? 0.18 : 0, ease: 'expo.out', transformOrigin: dir > 0 ? '100% 50%' : '0% 50%' });
    activeDemo = i;
    dots.forEach(function (d, k) { d.classList.toggle('is-on', k === i); });
    steps.forEach(function (s, k) { s.classList.toggle('is-on', k === i); });
    playDemo(i);
  }
  demos.forEach(function (d) { d.classList.remove('is-active'); gsap.set(d, { opacity: 0 }); });
  steps.forEach(function (s, i) {
    ScrollTrigger.create({
      trigger: s, start: 'top 60%', end: 'bottom 60%',
      onEnter: function () { showDemo(i); },
      onEnterBack: function () { showDemo(i); }
    });
  });
  ScrollTrigger.create({ trigger: '.guard-grid', start: 'top 80%', once: true, onEnter: function () { if (activeDemo < 0) showDemo(0); } });
  var failBtn = $('#failBtn');
  if (failBtn) failBtn.addEventListener('click', runFailover);

  /* ---------------- Portals: pinned page-turn deck ---------------- */
  var pages = $$('.deck-page');
  var ptabs = $$('#portalTabs li');
  function setTab(k) { ptabs.forEach(function (t, j) { t.classList.toggle('is-on', j === k); }); }
  mm.add('(min-width: 821px)', function () {
    var tl = gsap.timeline({
      scrollTrigger: {
        trigger: '#portalsPin', start: 'top top', end: '+=' + (pages.length - 1) * 75 + '%', pin: true, scrub: 0.9, anticipatePin: 1,
        onUpdate: function (s) { setTab(Math.min(pages.length - 1, Math.round(s.progress * (pages.length - 1)))); }
      }
    });
    pages.forEach(function (p, i) {
      if (i === pages.length - 1) return;
      var at = i;
      tl.to(p, { rotateX: 78, y: -120, opacity: 0, filter: 'blur(2px)', duration: 1, ease: 'power2.in' }, at);
      pages.slice(i + 1).forEach(function (q, j) {
        tl.to(q, { y: j * 14, scale: 1 - j * 0.035, duration: 1, ease: 'power2.out' }, at + 0.15);
      });
    });
    ptabs.forEach(function (t, k) {
      t.addEventListener('click', function () {
        var st = tl.scrollTrigger;
        var y = st.start + (st.end - st.start) * (k / (pages.length - 1)) + 2;
        if (lenis) lenis.scrollTo(y, { duration: 1.2 }); else window.scrollTo({ top: y, behavior: 'smooth' });
      });
    });
    return function () { gsap.set(pages, { clearProps: 'all' }); };
  });
  mm.add('(max-width: 820px)', function () {
    var idx = 0;
    function show(k) {
      idx = k; setTab(k);
      pages.forEach(function (p, j) {
        var rel = j - k;
        gsap.to(p, { opacity: rel < 0 ? 0 : 1, y: rel < 0 ? -60 : rel * 12, rotateX: rel < 0 ? 60 : 0, scale: rel < 0 ? 1 : 1 - rel * 0.035, duration: 0.6, ease: 'expo.out' });
      });
    }
    ptabs.forEach(function (t, k) { t.addEventListener('click', function () { show(k); }); });
    show(idx);
  });
  gsap.fromTo('.deck', { opacity: 0, y: 80, rotateX: 18, transformPerspective: 1600 }, { opacity: 1, y: 0, rotateX: 0, duration: 1.4, ease: 'expo.out', scrollTrigger: { trigger: '.portals-head', start: 'top 60%', once: true } });

  /* ---------------- Numbers ---------------- */
  $$('.numbers .odo').forEach(function (el, k) {
    ScrollTrigger.create({ trigger: el, start: 'top 88%', once: true, onEnter: function () { odometer(el, k * 0.12); } });
  });
  gsap.fromTo('.num', { opacity: 0, y: 30 }, { opacity: 1, y: 0, duration: 1, stagger: 0.1, scrollTrigger: { trigger: '.numbers', start: 'top 80%', once: true } });

  /* ---------------- Terminal ---------------- */
  termCode.innerHTML = '';
  ScrollTrigger.create({ trigger: '#term', start: 'top 75%', once: true, onEnter: function () { typeCommand(0); } });
  gsap.fromTo('#term', { rotateX: 14, transformPerspective: 1400, y: 60 }, { rotateX: 0, y: 0, ease: 'none', scrollTrigger: { trigger: '#term', start: 'top bottom', end: 'center center', scrub: true } });

  /* ---------------- License books ---------------- */
  gsap.fromTo('.book', { opacity: 0, y: 80, rotateY: -40, rotateZ: function (i) { return i ? 6 : -6; } }, {
    opacity: 1, y: 0, rotateY: 0, rotateZ: 0, duration: 1.4, stagger: 0.15, ease: 'expo.out',
    scrollTrigger: { trigger: '.books', start: 'top 85%', once: true }
  });

  /* ---------------- Night: lantern parallax + seal stamp ---------------- */
  gsap.fromTo('.night-art', { yPercent: -8, scale: 1.08 }, { yPercent: 8, scale: 1, ease: 'none', scrollTrigger: { trigger: '.night', start: 'top bottom', end: 'bottom top', scrub: true } });
  var sealTl = gsap.timeline({ scrollTrigger: { trigger: '.night', start: 'top 60%', once: true } });
  sealTl
    .fromTo('#sealDrop', { opacity: 0, scale: 2.6, rotate: -18, y: -40 }, { opacity: 1, scale: 1, rotate: 0, y: 0, duration: 0.55, ease: 'power4.in' })
    .to('#sealDrop', { scaleX: 1.08, scaleY: 0.92, duration: 0.08, ease: 'power1.out' })
    .to('#sealDrop', { scaleX: 1, scaleY: 1, duration: 0.6, ease: 'elastic.out(1, 0.45)' })
    .fromTo('#sealDrop', { boxShadow: '0 0 0 0 rgba(242,196,90,0.5), 0 20px 50px rgba(0,0,0,0.5)' }, { boxShadow: '0 0 0 60px rgba(242,196,90,0), 0 20px 50px rgba(0,0,0,0.5)', duration: 1.2, ease: 'expo.out' }, '<');

  /* ---------------- Magnetic buttons ---------------- */
  if (window.matchMedia('(pointer: fine)').matches) {
    $$('.magnetic').forEach(function (btn) {
      var xTo = gsap.quickTo(btn, 'x', { duration: 0.5, ease: 'expo.out' });
      var yTo = gsap.quickTo(btn, 'y', { duration: 0.5, ease: 'expo.out' });
      btn.addEventListener('pointermove', function (e) {
        var r = btn.getBoundingClientRect();
        xTo((e.clientX - r.left - r.width / 2) * 0.18);
        yTo((e.clientY - r.top - r.height / 2) * 0.28);
      });
      btn.addEventListener('pointerleave', function () { xTo(0); yTo(0); });
    });
  }

  window.addEventListener('load', function () { ScrollTrigger.refresh(); });

  /* ---------------- Static guard fallback ---------------- */
  function initGuardStatic() {
    var ds = $$('.demo'), ss = $$('.g-step'), dd = $$('.stage-dots i');
    if (!('IntersectionObserver' in window)) { ss.forEach(function (s) { s.classList.add('is-on'); }); return; }
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (!en.isIntersecting) return;
        var i = ss.indexOf(en.target);
        ds.forEach(function (d, k) { d.classList.toggle('is-active', k === i); });
        ss.forEach(function (s, k) { s.classList.toggle('is-on', k === i); });
        dd.forEach(function (d, k) { d.classList.toggle('is-on', k === i); });
      });
    }, { rootMargin: '-45% 0px -45% 0px' });
    ss.forEach(function (s) { io.observe(s); });
    $$('.stamp').forEach(function (s) { s.style.opacity = 1; });
  }
})();
