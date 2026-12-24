// 网课加速神器 - 内容脚本 v2.3.0（v2.3 切讲后接管自动开播：被自动播放策略拦截时静音起播再恢复声音）
// 通用 HTML5 <video> 调速（学习通/超星、头歌等）
// + 华为人才在线 / 时习之（e.huawei.com/cn/talent、talent.shixizhi.huawei.com）课程页适配。
// 通过 manifest 的 all_frames 注入到含视频的 iframe（华为播放器在跨域 iframe 内）。
(function () {
  'use strict';

  // 单实例守卫（同一 frame 被重复注入时不重复初始化）
  if (window.__WK_ACCEL_LOADED__) return;
  window.__WK_ACCEL_LOADED__ = true;

  const VERSION = '2.3.0';
  const STEP = 0.25;
  const MIN = 0.25;
  const MAX = 16;
  const REAPPLY_MS = 700; // 周期性重设，对抗平台把倍速改回 1x 的行为

  const DEFAULTS = { rate: 1, locked: true, autoNext: true, guardPopup: true };
  const state = Object.assign({}, DEFAULTS);

  const HOST = location.hostname;
  // 华为人才在线：外层 e.huawei.com/cn/talent/outPage，播放器在跨域 iframe talent.shixizhi.huawei.com
  const IS_HUAWEI_TALENT =
    /(^|\.)shixizhi\.huawei\.com$/i.test(HOST) ||
    (/(^|\.)huawei\.com$/i.test(HOST) && /\/talent\//i.test(location.pathname));

  let panel = null;
  let rateLabel = null;
  let hideTimer = null;
  let lastPct = -2;
  let lastNextClick = 0;

  function log() {
    try {
      const args = Array.prototype.slice.call(arguments);
      console.log.apply(console, ['[网课加速 v' + VERSION + ']'].concat(args));
    } catch (e) { /* 忽略 */ }
  }

  // ---------- 排查用诊断上报 ----------
  // 每个事件写一个 chrome.storage.local 键（wkd_<key>，值为 JSON 字符串，后写覆盖先写）
  // 用于外部读取 LevelDB 日志定位「自动下一讲为什么没触发」，不收集/上传任何数据。
  function diag(key, data) {
    try {
      const isTop = window.top === window;
      const d = Object.assign({
        ver: VERSION,
        ts: Date.now(),
        top: isTop,
        loc: location.hostname + location.pathname.slice(0, 100)
      }, data || {});
      const o = {};
      o['wkd_' + key + (isTop ? '_top' : '_sub')] = JSON.stringify(d);
      chrome.storage.local.set(o);
    } catch (e) { /* 忽略 */ }
  }

  // ---------- 存储 ----------
  function loadState(cb) {
    chrome.storage.local.get(Object.keys(DEFAULTS), (s) => {
      if (typeof s.rate === 'number') state.rate = s.rate;
      if (typeof s.locked === 'boolean') state.locked = s.locked;
      if (typeof s.autoNext === 'boolean') state.autoNext = s.autoNext;
      if (typeof s.guardPopup === 'boolean') state.guardPopup = s.guardPopup;
      if (cb) cb();
    });
  }
  function saveState() {
    chrome.storage.local.set({
      rate: state.rate,
      locked: state.locked,
      autoNext: state.autoNext,
      guardPopup: state.guardPopup
    });
  }

  // ---------- 视频处理 ----------
  function getVideos() {
    return Array.prototype.slice.call(document.querySelectorAll('video'));
  }

  // 当前"活跃"的视频：正在播的 > 有时长的 > 第一个
  function pickActiveVideo() {
    const vs = getVideos();
    if (!vs.length) return null;
    const playing = vs.find((v) => !v.paused && !v.ended && v.readyState > 0);
    if (playing) return playing;
    const withDur = vs.find((v) => isFinite(v.duration) && v.duration > 0);
    return withDur || vs[0];
  }

  // 在 video 实例上劫持 playbackRate 的 setter：锁定倍速时，平台任何把倍速改回去的赋值
  // 都会被当场改写成目标倍速，不会出现哪怕一帧的 1x。
  function hookVideoRate(v) {
    if (!v || v.__wkRateHooked) return;
    try {
      let desc = null;
      let p = Object.getPrototypeOf(v);
      while (p && !desc) {
        desc = Object.getOwnPropertyDescriptor(p, 'playbackRate');
        p = Object.getPrototypeOf(p);
      }
      if (!desc || !desc.get || !desc.set) return;
      const realGet = desc.get;
      const realSet = desc.set;
      Object.defineProperty(v, 'playbackRate', {
        configurable: true,
        get() { try { return realGet.call(v); } catch (e) { return state.rate; } },
        set(x) {
          const target = state.locked ? state.rate : x;
          try { realSet.call(v, target); } catch (e) { /* 忽略 */ }
        }
      });
      v.__wkRateHooked = true;
    } catch (e) { /* 某些受保护视频不允许改写，退回轮询/事件方式 */ }
  }

  // 将当前页面所有视频设为目标倍速（仅在确有偏差时改动，避免无谓触发 ratechange）
  function applyRate() {
    let touched = false;
    for (const v of getVideos()) {
      hookVideoRate(v);
      if (v.playbackRate !== state.rate) {
        try {
          v.playbackRate = state.rate;
          touched = true;
        } catch (e) { /* 某些受保护视频会抛错，忽略 */ }
      }
    }
    if (touched) updateLabel();
  }

  // ---------- 进度显示 ----------
  function fmtTime(sec) {
    sec = Math.floor(Number(sec) || 0);
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  }

  function updateProgress() {
    if (!panel) return;
    const el = panel.querySelector('.wk-progress');
    if (!el) return;
    const v = pickActiveVideo();
    if (!v || !isFinite(v.duration) || v.duration <= 0) {
      if (lastPct !== -2) {
        lastPct = -2;
        el.textContent = '--%';
        el.title = '等待视频加载';
      }
      return;
    }
    const pct = Math.max(0, Math.min(100, Math.floor((v.currentTime / v.duration) * 100)));
    if (pct !== lastPct) {
      lastPct = pct;
      el.textContent = pct + '%';
      el.title = fmtTime(v.currentTime) + ' / ' + fmtTime(v.duration) + '（点击切换下一讲）';
    }
  }

  // ---------- 下一讲 ----------
  const NEXT_TEXTS = ['下一讲', '下一节', '下一课', '下一集', '下一个'];
  // 平台真实 DOM（时习之学习页模板）：
  //   页脚：<div class="switch-btn"><div class="pre">…上一讲</div>
  //                              <div class="next [no-drop]"><span>下一讲</span><svg/></div></div>
  //   播完覆盖层（部分播放器）：<div class="next-play"><span>播放下一个(5s)</span></div>
  // 先按类名直选（不依赖界面语言/文案），再退回文案匹配。
  const NEXT_BTN_SELECTORS = [
    '.switch-btn .next',
    '.change-btn-inner .next',
    '.outer_footer .next',
    '.next-play'
  ];

  function cleanText(s) {
    return String(s || '').replace(/[\s>»›→‹«<]/g, '');
  }
  function elClass(el) {
    const c = el && el.className;
    return c && c.baseVal !== undefined ? c.baseVal : String(c || '');
  }
  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    try {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const st = getComputedStyle(el);
      return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0';
    } catch (e) { return false; }
  }
  function isDisabled(el) {
    if (!el) return true;
    // 自身或最近几层祖先带禁用类/属性都算禁用（如平台在按钮外层 div 上加 no-drop，内部 span 本身没类）
    let n = el;
    for (let i = 0; n && n.nodeType === 1 && i < 5; i++, n = n.parentElement) {
      if (n.disabled === true) return true;
      try {
        if (n.getAttribute && n.getAttribute('aria-disabled') === 'true') return true;
        const s = elClass(n);
        // no-drop：平台在 nextCourseware 为空时给「下一讲」加的置灰类
        if (/(^|[\s_-])(disabled|is-disabled|u-disabled|btn-disabled|no-drop)([\s_-]|$)/i.test(s)) return true;
      } catch (e) { /* 忽略 */ }
    }
    return false;
  }
  function describeEl(el) {
    if (!el) return '';
    const cls = elClass(el).trim().replace(/\s+/g, '.');
    return el.tagName.toLowerCase() + (cls ? '.' + cls : '') + (el.id ? '#' + el.id : '');
  }

  // 当前页「下一讲」相关元素快照（诊断上报用）
  function snapshot() {
    const info = [];
    let list = [];
    try { list = document.querySelectorAll('.switch-btn .next'); } catch (e) {}
    for (const el of list) {
      let r = { width: 0, height: 0 };
      try { r = el.getBoundingClientRect(); } catch (e) {}
      info.push({
        cls: elClass(el).trim(),
        vis: isVisible(el),
        dis: isDisabled(el),
        w: Math.round(r.width),
        h: Math.round(r.height),
        txt: cleanText(el.textContent).slice(0, 12)
      });
    }
    let ifr = 0;
    try { ifr = document.querySelectorAll('iframe').length; } catch (e) {}
    let frames = 0;
    try { frames = window.frames.length; } catch (e) {}
    let sw = 0, np = 0, bd = '';
    try { sw = document.querySelectorAll('.switch-btn').length; } catch (e) {}
    try { np = document.querySelectorAll('.next-play').length; } catch (e) {}
    try { bd = String(document.body && document.body.className || '').slice(0, 40); } catch (e) {}
    return {
      videos: getVideos().length,
      switchNext: info,
      switchBtn: sw,
      nextPlay: np,
      iframes: ifr,
      childFrames: frames,
      bodyCls: bd
    };
  }

  function findNextButton() {
    // 1) 类名直选：平台页脚的「下一讲」/ 播完覆盖层的「播放下一个」
    for (const sel of NEXT_BTN_SELECTORS) {
      let nodes;
      try { nodes = document.querySelectorAll(sel); } catch (e) { continue; }
      for (const el of nodes) {
        if (isVisible(el) && !isDisabled(el)) return { el, via: sel };
      }
    }
    // 2) 文案兜底：只认"元素自身文本整段就是下一讲"的叶子节点，避免点到同时包住「上一讲/下一讲」的外层容器
    const sel = 'button, a, [role="button"], [onclick], span, div, li, p';
    const cands = [];
    let nodes;
    try { nodes = document.querySelectorAll(sel); } catch (e) { return null; }
    for (const el of nodes) {
      if (el.children && el.children.length > 0) continue; // 只取叶子
      const t = cleanText(el.textContent);
      if (!t || t.length > 8) continue;
      if (NEXT_TEXTS.indexOf(t) === -1) continue;
      if (!isVisible(el) || isDisabled(el)) continue;
      cands.push(el);
    }
    if (!cands.length) return null;
    // 多 Part 页面可能有多个「下一讲」：选离当前视频最近的那个
    const ref = pickActiveVideo();
    if (ref) {
      try {
        const rr = ref.getBoundingClientRect();
        const rc = rr.top + rr.height / 2;
        cands.sort((a, b) => {
          const ra = a.getBoundingClientRect();
          const rb = b.getBoundingClientRect();
          const da = Math.abs(ra.top + ra.height / 2 - rc) + (ra.top < rr.top ? 1e5 : 0);
          const db = Math.abs(rb.top + rb.height / 2 - rc) + (rb.top < rr.top ? 1e5 : 0);
          return da - db;
        });
      } catch (e) { /* 忽略 */ }
    }
    return { el: cands[0], via: 'text' };
  }

  function clickNext(reason) {
    const now = Date.now();
    if (now - lastNextClick < 1500) return false;
    const found = findNextButton();
    if (!found) {
      log('未找到可点击的「下一讲」按钮（' + (reason || '') + '）：.switch-btn .next / .next-play 与文案匹配均未命中',
        { switchNext: document.querySelectorAll('.switch-btn .next').length, nextPlay: document.querySelectorAll('.next-play').length });
      diag('click', Object.assign({ ok: false, reason: reason || '' }, snapshot()));
      return false;
    }
    lastNextClick = now;
    const btn = found.el;
    armAutoPlay();
    try { btn.scrollIntoView({ block: 'nearest' }); } catch (e) { /* 忽略 */ }
    try { btn.click(); } catch (e) { /* 忽略 */ }
    log('已点击「下一讲」（' + (reason || '') + '，命中：' + found.via + '，元素：' + describeEl(btn) + '）');
    diag('click', { ok: true, via: found.via, el: describeEl(btn), reason: reason || '' });
    return true;
  }

  // ---------- 防挂机 / 继续观看弹窗 ----------
  const POPUP_BTN_SELECTOR = [
    '.el-dialog__wrapper button',
    '.el-message-box__wrapper button',
    '.el-message-box button',
    '.dialog-footer button',
    'button[class*="confirm" i]'
  ].join(', ');

  let lastPopupClick = 0;
  function guardPopup() {
    if (!state.guardPopup) return;
    // 仅在华为人才在线生效：避免误点其它站点的确认弹窗
    if (!IS_HUAWEI_TALENT) return;
    // 只在真正含视频的 frame（播放器所在 iframe）里处理，顶层页交给它自己
    if (!getVideos().length) return;
    let btns;
    try { btns = document.querySelectorAll(POPUP_BTN_SELECTOR); } catch (e) { return; }
    for (const btn of btns) {
      if (!isVisible(btn) || isDisabled(btn)) continue;
      const t = cleanText(btn.textContent);
      if (!t || t.length > 8) continue;
      if (!/继续|确定|确认/.test(t)) continue;
      // 别把"确定退出/确认提交"之类当成挂机弹窗：仅放行 继续/继续观看/继续学习/确定/确认/我知道了
      if (!/^(继续|继续观看|继续学习|继续播放|确定|确认|我知道了)$/.test(t)) continue;
      const now = Date.now();
      if (now - lastPopupClick < 2000) return;
      lastPopupClick = now;
      try { btn.click(); } catch (e) { /* 忽略 */ }
      log('已关闭弹窗按钮：「' + t + '」');
    }
  }

  // ---------- 浮动面板 ----------
  function buildPanel() {
    if (panel) return;
    const style = document.createElement('style');
    style.textContent = `
#wk-accel-panel{position:fixed;right:16px;bottom:16px;z-index:2147483647;
  font-family:-apple-system,"Microsoft YaHei",sans-serif;
  background:rgba(20,24,33,.92);color:#fff;border-radius:10px;
  padding:6px 8px;display:flex;gap:6px;align-items:center;
  box-shadow:0 4px 16px rgba(0,0,0,.35);user-select:none;
  transition:opacity .3s;opacity:1}
#wk-accel-panel.wk-hidden{opacity:0;pointer-events:none}
#wk-accel-panel button{background:#2b6cff;color:#fff;border:none;border-radius:6px;
  width:28px;height:28px;font-size:16px;cursor:pointer;font-weight:700;line-height:1}
#wk-accel-panel button[data-act="lock"]{background:#444;font-size:13px;width:30px}
#wk-accel-panel button[data-act="next"]{background:#1f8f4e;font-size:13px;width:30px}
#wk-accel-panel .wk-rate{min-width:52px;text-align:center;
  font-variant-numeric:tabular-nums;font-weight:700}
#wk-accel-panel .wk-progress{min-width:40px;text-align:center;font-size:12px;
  font-variant-numeric:tabular-nums;opacity:.85;cursor:pointer}
#wk-accel-panel .wk-title{font-size:11px;opacity:.7;margin-right:2px}
`;
    (document.head || document.documentElement).appendChild(style);

    panel = document.createElement('div');
    panel.id = 'wk-accel-panel';
    panel.innerHTML = `
      <span class="wk-title" title="网课加速神器 v${VERSION}">加速</span>
      <button data-act="dec" title="减速 (-)">−</button>
      <span class="wk-rate">1.00x</span>
      <button data-act="inc" title="加速 (+)">+</button>
      <button data-act="reset" title="复位 1x (0)">1x</button>
      <span class="wk-progress" title="当前视频进度">--%</span>
      <button data-act="next" title="下一讲">⏭</button>
      <button data-act="lock" title="锁定倍速（防止平台重置）">🔒</button>
    `;
    (document.body || document.documentElement).appendChild(panel);
    rateLabel = panel.querySelector('.wk-rate');

    panel.addEventListener('click', (e) => {
      const btn = e.target.closest('button, .wk-progress');
      if (!btn) return;
      const act = btn.dataset.act;
      if (act === 'inc') changeRate(STEP);
      else if (act === 'dec') changeRate(-STEP);
      else if (act === 'reset') setRate(1);
      else if (act === 'next') { lastNextClick = 0; clickNext('手动'); }
      else if (btn.classList.contains('wk-progress')) { lastNextClick = 0; clickNext('点进度'); }
      else if (act === 'lock') { state.locked = !state.locked; saveState(); updateLock(); }
    });
    panel.addEventListener('mouseenter', showPanel);

    updateLock();
    updateProgress();
    showPanel();
  }

  function ensurePanel() {
    if (!panel && getVideos().length > 0) buildPanel();
  }

  function updateLabel() {
    if (rateLabel) rateLabel.textContent = state.rate.toFixed(2) + 'x';
  }
  function updateLock() {
    if (!panel) return;
    const b = panel.querySelector('[data-act="lock"]');
    if (b) b.textContent = state.locked ? '🔒' : '🔓';
    if (state.locked) applyRate();
  }
  function showPanel() {
    if (!panel) return;
    panel.classList.remove('wk-hidden');
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => panel.classList.add('wk-hidden'), 3500);
  }

  // ---------- 调速 ----------
  function setRate(r) {
    state.rate = Math.min(MAX, Math.max(MIN, Math.round(r * 100) / 100));
    saveState();
    applyRate();      // 用户主动改动：立即生效一次（无论是否锁定）
    updateLabel();
    showPanel();
  }
  function changeRate(d) { setRate(state.rate + d); }

  // ---------- 快捷键 ----------
  document.addEventListener('keydown', (e) => {
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    if (e.key === '+' || e.key === '=') { changeRate(STEP); e.preventDefault(); }
    else if (e.key === '-' || e.key === '_') { changeRate(-STEP); e.preventDefault(); }
    else if (e.key === '0') { setRate(1); e.preventDefault(); }
  });

  // ---------- 对抗平台重置 ----------
  // 观察器回调只做轻量工作（改 playbackRate 不产生 mutation，不会自激）
  let scanTimer = null;
  const observer = new MutationObserver(() => {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      ensurePanel();
      if (state.locked) applyRate();
      updateProgress();
      tryAutoPlay('DOM变化');
    }, 120);
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });

  setInterval(() => {
    if (state.locked) applyRate();
    updateProgress();
    pollVideoEnd();
    tryAutoPlay('轮询');
  }, REAPPLY_MS);

  ['play', 'playing', 'loadedmetadata', 'loadeddata', 'canplay', 'pause'].forEach((evt) => {
    document.addEventListener(evt, (e) => {
      if (state.locked) applyRate();
      updateProgress();
      tryAutoPlay(evt + ' 事件');
    }, true);
  });
  // ratechange 由平台主动改回 1x 时，锁定状态下强制拉回目标值
  document.addEventListener('ratechange', () => { if (state.locked) applyRate(); }, true);
  // 进度更新（timeupdate 不冒泡，用捕获阶段监听）
  document.addEventListener('timeupdate', () => {
    if (state.locked) applyRate();
    updateProgress();
  }, true);

  // ---------- 视频播完：自动下一讲 ----------
  // 触发来源：1) 原生 ended 事件；2) 定时轮询兜底（有些播放器到结尾只暂停、不派发 ended）
  // 策略：首次等 800ms 看平台是否自己切了；没切再点页脚「下一讲」/播完覆盖层「播放下一个」，
  //       最多重试 3 次（间隔 2s）；切到新一讲（开始播放）后自动重置。
  const END_MAX_ATTEMPTS = 3;
  const END_FIRST_DELAY = 800;
  const END_RETRY_GAP = 2000;
  const endState = { video: null, src: '', attempts: 0, lastAt: 0 };

  function videoSrc(v) {
    try { return v.currentSrc || v.src || ''; } catch (e) { return ''; }
  }

  // 判定视频停在结尾：原生 ended，或已暂停且停在最后 0.2s 内
  function isVideoAtEnd(v) {
    if (!v || !v.isConnected) return false;
    if (v.ended) return true;
    if (v.readyState === 0) return false;
    if (v.paused && isFinite(v.duration) && v.duration > 1 && v.currentTime >= v.duration - 0.2) return true;
    return false;
  }

  function resetEndState() {
    endState.video = null;
    endState.src = '';
    endState.attempts = 0;
    endState.lastAt = 0;
  }

  function noteVideoEnded(v, trigger) {
    if (!state.autoNext) return;
    const now = Date.now();
    const src = videoSrc(v);
    if (endState.video !== v || endState.src !== src) {
      endState.video = v;
      endState.src = src;
      endState.attempts = 0;
      endState.lastAt = 0;
    }
    if (endState.attempts >= END_MAX_ATTEMPTS) return;
    if (now - endState.lastAt < END_RETRY_GAP) return;
    endState.attempts++;
    endState.lastAt = now;
    const attempt = endState.attempts;
    log('视频到达结尾（' + trigger + '），准备自动下一讲，第 ' + attempt + ' 次尝试');
    diag('ended', Object.assign({
      trigger: trigger,
      attempt: attempt,
      autoNext: state.autoNext,
      ended: v.ended,
      ct: Math.round(v.currentTime || 0),
      dur: Math.round(isFinite(v.duration) ? v.duration : 0),
      paused: v.paused,
      rs: v.readyState,
      vsrc: src.slice(-60)
    }, snapshot()));
    const run = () => {
      if (!v.isConnected) { log('视频元素已移除，跳过本次自动下一讲'); return; }
      if (!isVideoAtEnd(v)) { log('视频已切换/重新播放，跳过本次自动下一讲'); return; }
      const ok = clickNext(trigger + (attempt > 1 ? '·重试' + attempt : ''));
      if (!ok && attempt >= END_MAX_ATTEMPTS) {
        log('连续 ' + END_MAX_ATTEMPTS + ' 次未点到「下一讲」，本轮停止尝试；可手动点面板 ⏭');
      }
    };
    if (attempt === 1) setTimeout(run, END_FIRST_DELAY);
    else run();
  }

  // 轮询兜底：正常播放（切到新一讲）时重置结束状态；停在结尾则触发自动下一讲
  function pollVideoEnd() {
    const v = pickActiveVideo();
    if (!v) return;
    const dur = isFinite(v.duration) ? v.duration : 0;
    const playingNormally = !v.paused && !v.ended && (!dur || v.currentTime < dur - 1);
    if (playingNormally) {
      if (endState.video === v) resetEndState();
      return;
    }
    if (state.autoNext && isVideoAtEnd(v)) noteVideoEnded(v, '轮询到结尾');
  }

  document.addEventListener('ended', (e) => {
    const v = e.target;
    if (!v || v.tagName !== 'VIDEO') return;
    updateProgress();
    diag('endedEvt', Object.assign({
      autoNext: state.autoNext,
      ended: v.ended,
      ct: Math.round(v.currentTime || 0),
      dur: Math.round(isFinite(v.duration) ? v.duration : 0)
    }, snapshot()));
    if (!state.autoNext) return;
    if (endState.video && endState.video !== v) {
      // 播放器换了新视频（下一讲已加载），重置旧状态
      resetEndState();
    }
    noteVideoEnded(v, 'ended 事件');
  }, true);

  // ---------- 切讲后自动开播 ----------
  // 华为外层页面给播放器 iframe 的 allow 属性没有 autoplay（只有 camera/microphone/display-capture），
  // 播放器又在跨域 iframe 里；我们代点的「下一讲」不算真实用户手势，平台切讲后自己调的
  // player.play() 会被自动播放策略拒绝（NotAllowedError），新视频就停在暂停状态。
  // 对策：点「下一讲」后开一个 15s 窗口，发现新视频加载好却处于暂停，就由脚本主动 play()；
  // 带声音仍被拦截时，先静音起播（静音播放不受策略限制），起播后立刻恢复声音。
  const AUTOPLAY_WINDOW_MS = 15000;
  const AUTOPLAY_MAX_TRIES = 6;
  const AUTOPLAY_MIN_GAP = 900;
  const autoPlayState = { until: 0, tries: 0, lastAt: 0, doneAt: 0, oldVideo: null, oldSrc: '' };

  // 每次点击「下一讲」前调用：记下旧视频，打开自动开播窗口
  function armAutoPlay() {
    const v = pickActiveVideo();
    autoPlayState.until = Date.now() + AUTOPLAY_WINDOW_MS;
    autoPlayState.tries = 0;
    autoPlayState.lastAt = 0;
    autoPlayState.doneAt = 0;
    autoPlayState.oldVideo = v || null;
    autoPlayState.oldSrc = v ? videoSrc(v) : '';
  }

  // 找出「切讲后等待开播」的新视频：优先新元素/新 src，其次停在开头 2s 内的暂停视频
  function findPendingVideo() {
    const vs = getVideos();
    if (!vs.length) return null;
    const fresh = vs.filter((v) => v !== autoPlayState.oldVideo || (videoSrc(v) && videoSrc(v) !== autoPlayState.oldSrc));
    const ready = fresh.filter((v) => v.isConnected && v.paused && !v.ended && v.readyState >= 1);
    if (ready.length) return ready[0];
    const atStart = vs.filter((v) => v.isConnected && v.paused && !v.ended && v.readyState >= 1 &&
      isFinite(v.duration) && v.duration > 0 && v.currentTime < 2);
    return atStart[0] || null;
  }

  function doAutoPlay(v, trigger) {
    autoPlayState.lastAt = Date.now();
    autoPlayState.tries++;
    const attempt = autoPlayState.tries;
    log('新视频未自动播放，脚本接管起播（' + trigger + '），第 ' + attempt + ' 次');
    diag('autoplay', { trigger: trigger, attempt: attempt, paused: v.paused, rs: v.readyState, muted: v.muted, vsrc: videoSrc(v).slice(-60) });
    applyRate(); // 先把倍速设好再开播，新视频第一帧就是目标倍速
    let p;
    try { p = v.play(); } catch (e) { p = null; }
    if (!p || typeof p.then !== 'function') return;
    p.then(() => {
      autoPlayState.doneAt = Date.now();
      log('已自动开始播放（' + trigger + '）');
      diag('autoplay', { trigger: trigger, attempt: attempt, ok: true, muted: v.muted });
      showPanel();
    }).catch((err) => {
      const name = (err && err.name) || '';
      if (name !== 'NotAllowedError') {
        log('自动起播失败：' + name + ' ' + ((err && err.message) || ''));
        diag('autoplay', { trigger: trigger, attempt: attempt, ok: false, err: name });
        return;
      }
      // 被自动播放策略拦截：静音起播，起播后把声音恢复
      try {
        const wasMuted = v.muted;
        v.muted = true;
        const p2 = v.play();
        if (p2 && typeof p2.then === 'function') {
          p2.then(() => {
            autoPlayState.doneAt = Date.now();
            try { if (!wasMuted && v.muted) v.muted = false; } catch (e) { /* 忽略 */ }
            log('静音起播成功，已恢复声音（' + trigger + '）');
            diag('autoplay', { trigger: trigger, attempt: attempt, ok: true, mutedFallback: true });
            showPanel();
          }).catch((err2) => {
            const n2 = (err2 && err2.name) || String(err2);
            log('静音起播也被拦截：' + n2);
            diag('autoplay', { trigger: trigger, attempt: attempt, ok: false, err: n2 });
          });
        }
      } catch (e) { /* 忽略 */ }
    });
  }

  function tryAutoPlay(trigger) {
    if (!autoPlayState.until) return;
    const now = Date.now();
    if (now > autoPlayState.until) {
      if (autoPlayState.tries > 0) {
        log('自动开播窗口结束，共尝试 ' + autoPlayState.tries + ' 次；需要时请手动点播放或面板 ⏭');
        diag('autoplay', { trigger: trigger, ok: false, expired: true, attempts: autoPlayState.tries });
      }
      autoPlayState.until = 0;
      return;
    }
    if (autoPlayState.tries >= AUTOPLAY_MAX_TRIES) return;
    if (autoPlayState.lastAt && now - autoPlayState.lastAt < AUTOPLAY_MIN_GAP) return;
    if (autoPlayState.doneAt && now - autoPlayState.doneAt < 1500) return;
    const v = findPendingVideo();
    if (!v) return;
    doAutoPlay(v, trigger);
  }

  // 心跳诊断：每 10s 记录一次当前视频与按钮快照，便于事后回看播完前后发生了什么
  setInterval(() => {
    try {
      const v = pickActiveVideo();
      diag('beat', Object.assign({
        autoNext: state.autoNext,
        hasVideo: !!v,
        ct: v ? Math.round(v.currentTime || 0) : 0,
        dur: v && isFinite(v.duration) ? Math.round(v.duration) : 0,
        paused: v ? v.paused : null,
        ended: v ? v.ended : null,
        rate: v ? v.playbackRate : null
      }, snapshot()));
    } catch (e) { /* 忽略 */ }
  }, 10000);

  // 防挂机弹窗：定时扫描（仅华为站）
  if (IS_HUAWEI_TALENT) setInterval(guardPopup, 3000);

  // ---------- 跨端同步 ----------
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.rate && typeof changes.rate.newValue === 'number') {
      state.rate = changes.rate.newValue; applyRate(); updateLabel(); showPanel();
    }
    if (changes.locked && typeof changes.locked.newValue === 'boolean') {
      state.locked = changes.locked.newValue; updateLock();
    }
    if (changes.autoNext && typeof changes.autoNext.newValue === 'boolean') {
      state.autoNext = changes.autoNext.newValue;
    }
    if (changes.guardPopup && typeof changes.guardPopup.newValue === 'boolean') {
      state.guardPopup = changes.guardPopup.newValue;
    }
  });

  // ---------- 初始化 ----------
  loadState(() => {
    log('初始化 v' + VERSION, { site: IS_HUAWEI_TALENT ? 'huawei-talent' : 'generic', top: window.top === window, rate: state.rate });
    diag('init', Object.assign({ site: IS_HUAWEI_TALENT, rate: state.rate, locked: state.locked, autoNext: state.autoNext }, snapshot()));
    ensurePanel();
    applyRate();
    updateLabel();
    updateProgress();
  });
})();
