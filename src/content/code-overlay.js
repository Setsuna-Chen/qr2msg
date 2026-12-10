// qr2msg —— 页面侧
//
// 两件事：
//   1) 桥接：把页面主世界 fetch-hook.js 抓到的请求/响应副本转给后台；
//   2) 浮层：解析出「收件人号码 + 短信内容」时在右上角提示，两个独立复制按钮。
//      多条记录竖排堆叠（最多 3 条），每条右上角带捕获时间。
//
// 只读：不改请求、不改响应、不代为发送任何内容。

(() => {
  'use strict';

  const HOST_ID = '__dpv_toast_host';
  const MAX_RECENT = 12;      // 本地缓存最近若干条，开关打开后可回放
  const MAX_CARDS = 3;        // 页面上最多同时显示几条捕获卡片
  const CARD_TTL = 30000;     // 单条卡片的存活时间
  const recent = [];
  let bridgeEnabled = false;
  let hideTimer = null;

  // 只在顶层文档渲染浮层，避免 iframe 里重复弹
  const isTop = (() => {
    try { return window.top === window; } catch { return false; }
  })();

  // -------------------------------------------------------------------------
  // 桥接：fetch-hook.js (MAIN world) → 这里 → background
  // -------------------------------------------------------------------------
  function report(msg) {
    try {
      const p = chrome.runtime.sendMessage(msg);
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch { /* 扩展已失联，忽略 */ }
  }

  function flushRecent() {
    for (const d of recent) report({ type: 'hookCapture', data: d, replay: true });
  }

  if (!window.__dpvBridgeInstalled) {
    window.__dpvBridgeInstalled = true;

    window.addEventListener('message', (ev) => {
      const d = ev.data;
      if (!d || d.__dpv !== '__dpv_hook' || ev.source !== window) return;

      if (d.kind === 'ready') {
        report({ type: 'hookReady', url: d.url || location.href });
        return;
      }

      // 外部协议拦截回执（protocol-guard.js）：只做计数和提示，不进捕获缓存 ——
      // 它不是短信数据，混进 recent 会被当成一条记录
      if (d.kind === 'guardBlock') {
        report({ type: 'guardBlock', url: d.url, how: d.how, count: d.count, pageUrl: location.href });
        return;
      }

      // 无论开关是否打开都先缓存，打开后可回放，避免“包早发完了”
      recent.push(d);
      if (recent.length > MAX_RECENT) recent.shift();

      if (bridgeEnabled) report({ type: 'hookCapture', data: d });
    });

    // 双向握手：hook 可能先于本脚本执行，主动 ping 一次
    try { window.postMessage({ __dpv: 'ping' }, '*'); } catch { /* ignore */ }

    // 问一下后台当前开关状态
    (async () => {
      try {
        const res = await chrome.runtime.sendMessage({ type: 'contentReady', url: location.href });
        if (res && typeof res.enabled === 'boolean') bridgeEnabled = res.enabled;
      } catch { /* ignore */ }
    })();
  }

  // -------------------------------------------------------------------------
  // 浮层
  // -------------------------------------------------------------------------
  const STYLE = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .stack { display: flex; flex-direction: column; align-items: flex-end; gap: 10px; }
    .card {
      font: 13px/1.6 -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
      width: 344px;
      color: #1a1c26;
      /* 填充只留 52%：卡片背后就是 Google 页面本身，压低不透明度 + 提高
         saturate，玻璃才会跟着页面底色一起变（白页面偏白、带色块就带色） */
      background: rgba(255, 255, 255, .52);
      -webkit-backdrop-filter: blur(32px) saturate(190%);
      backdrop-filter: blur(32px) saturate(190%);
      border: 1px solid rgba(255, 255, 255, .42);
      border-radius: 20px;
      box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, .62),
        0 0 0 1px rgba(20, 22, 45, .03),
        0 20px 48px -16px rgba(20, 22, 45, .30),
        0 4px 12px rgba(20, 22, 45, .06);
      overflow: hidden;
      pointer-events: auto;
      -webkit-font-smoothing: antialiased;
      animation: dpv-in .22s cubic-bezier(.2, .8, .3, 1);
    }
    @keyframes dpv-in {
      from { opacity: 0; transform: translateY(-10px) scale(.985); }
      to   { opacity: 1; transform: translateY(0) scale(1); }
    }

    .head {
      display: flex; align-items: center; gap: 8px;
      padding: 11px 14px 10px;
      border-bottom: 1px solid rgba(26, 28, 38, .05);
    }
    .time {
      flex: 0 0 auto;
      font-size: 11px; font-weight: 600; letter-spacing: .02em;
      color: #7c8195; font-variant-numeric: tabular-nums;
      padding: 1px 7px; border-radius: 8px;
      background: rgba(255, 255, 255, .55);
    }
    .dot {
      width: 7px; height: 7px; border-radius: 50%;
      background: #5b57d9; flex: 0 0 auto;
      box-shadow: 0 0 0 3px rgba(91, 87, 217, .14);
    }
    .title {
      flex: 1 1 auto; font-size: 12.5px; font-weight: 600;
      color: #1a1c26; letter-spacing: .01em;
    }
    .close {
      flex: 0 0 auto;
      border: 0; background: none; cursor: pointer;
      padding: 2px 5px; font-size: 17px; line-height: 1;
      color: #8b90a2; border-radius: 8px;
      transition: background .15s, color .15s;
    }
    .close:hover { background: rgba(26, 28, 38, .06); color: #1a1c26; }

    .row { display: flex; align-items: center; gap: 10px; padding: 11px 14px; }
    .row + .row { border-top: 1px solid rgba(26, 28, 38, .05); }
    .field { flex: 1 1 auto; min-width: 0; }
    .lbl { font-size: 11px; color: #7c8195; margin-bottom: 4px; letter-spacing: .02em; }
    .num, .msg {
      font-size: 13.5px; font-weight: 600; line-height: 1.55;
      letter-spacing: .01em; word-break: break-word;
    }
    .num { word-break: break-all; user-select: all; font-variant-numeric: tabular-nums; }
    .msg { user-select: text; }

    button.act {
      flex: 0 0 auto; width: 64px; padding: 9px 0; text-align: center; cursor: pointer;
      font-family: inherit; font-size: 12.5px; font-weight: 600; line-height: 1;
      border-radius: 999px; border: 1px solid transparent;
      color: #4a45c6; background: rgba(91, 87, 217, .10);
      transition: background .12s, color .12s;
    }
    button.act:hover { background: rgba(91, 87, 217, .17); }
    button.act.done {
      background: linear-gradient(135deg, #706ce8, #5b57d9); color: #fff;
      box-shadow: 0 2px 8px rgba(91, 87, 217, .28);
    }

    .note {
      background: rgba(246, 190, 120, .22);
      border-top: 1px solid rgba(246, 190, 120, .16);
      color: #8a5f22; font-size: 11.5px; line-height: 1.65;
      padding: 9px 14px 10px;
    }
  `;

  function ensureHost() {
    let host = document.getElementById(HOST_ID);
    if (host && host.shadowRoot) return host;

    host = document.createElement('div');
    host.id = HOST_ID;
    // 统一放右上角（和阶段一的确认卡片同一侧）。多条记录竖排堆叠，
    // 最新的排最上面；容器本身不吃鼠标事件，卡片自己开 pointer-events。
    host.style.cssText = 'position:fixed;right:20px;top:20px;z-index:2147483647;'
      + 'display:flex;flex-direction:column;align-items:flex-end;pointer-events:none;';
    const shadow = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = STYLE;

    const stack = document.createElement('div');
    stack.className = 'stack';
    stack.dataset.role = 'stack';

    shadow.append(style, stack);
    document.documentElement.appendChild(host);
    return host;
  }

  // 先给视觉反馈、再异步写剪贴板：避免剪贴板调用慢时按钮没反应
  function copy(text, btn) {
    if (!text) return;
    if (!btn.dataset.label) btn.dataset.label = btn.textContent;
    btn.textContent = '已复制';
    btn.classList.add('done');
    clearTimeout(btn._flashTimer);
    btn._flashTimer = setTimeout(() => {
      btn.textContent = btn.dataset.label;
      btn.classList.remove('done');
    }, 1200);

    (async () => {
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.cssText = 'position:fixed;top:-9999px;opacity:0;';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
    })();
  }

  // 时间标签：同一天只显示时分秒，跨天补上「月-日」，避免多条看起来一样
  function timeLabel(ms) {
    const d = new Date(ms || Date.now());
    const p = (n) => String(n).padStart(2, '0');
    const hms = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    const today = new Date();
    return d.toDateString() === today.toDateString()
      ? hms
      : `${p(d.getMonth() + 1)}-${p(d.getDate())} ${hms}`;
  }

  function makeRow(labelText, valueRole, valueClass, btnRole) {
    const row = document.createElement('div');
    row.className = 'row';
    const field = document.createElement('div');
    field.className = 'field';
    const lbl = document.createElement('div');
    lbl.className = 'lbl';
    lbl.textContent = labelText;
    const val = document.createElement('div');
    val.className = valueClass;
    val.dataset.role = valueRole;
    field.append(lbl, val);
    const btn = document.createElement('button');
    btn.className = 'act';
    btn.textContent = '复制';
    btn.dataset.role = btnRole;
    row.append(field, btn);
    return row;
  }

  function buildCard(payload) {
    const card = document.createElement('div');
    card.className = 'card';
    card.dataset.sig = `${payload.phone || ''}|${payload.message || ''}`;

    const head = document.createElement('div');
    head.className = 'head';
    const dot = document.createElement('i');
    dot.className = 'dot';
    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = '已捕获短信内容';
    // 捕获时间放在卡片右上角：多条并存时靠它区分先后
    const time = document.createElement('div');
    time.className = 'time';
    time.dataset.role = 'time';
    time.textContent = timeLabel(payload.at);
    const close = document.createElement('button');
    close.className = 'close';
    close.textContent = '×';
    close.title = '关闭这条（Esc 关闭全部）';
    close.addEventListener('click', () => dropCard(card));
    head.append(dot, title, time, close);

    const rowNum = makeRow('收件人', 'num', 'num', 'copy-num');
    const rowMsg = makeRow('短信内容', 'msg', 'msg', 'copy-msg');

    const num = rowNum.querySelector('[data-role="num"]');
    const msg = rowMsg.querySelector('[data-role="msg"]');
    num.textContent = payload.phone || '（未取到号码）';
    msg.textContent = payload.message || '（未取到内容）';

    const bNum = rowNum.querySelector('[data-role="copy-num"]');
    const bMsg = rowMsg.querySelector('[data-role="copy-msg"]');
    bNum.onclick = () => copy(payload.phone || '', bNum);
    bMsg.onclick = () => copy(payload.message || '', bMsg);

    const note = document.createElement('div');
    note.className = 'note';
    note.textContent = '请原样发送，不要删减任何字符（包括括号）。';

    card.append(head, rowNum, rowMsg, note);

    // 单条 30 秒后自动收起，互不影响
    card._timer = setTimeout(() => dropCard(card), CARD_TTL);
    return card;
  }

  function stackEl() {
    const host = document.getElementById(HOST_ID);
    return (host && host.shadowRoot && host.shadowRoot.querySelector('[data-role="stack"]')) || null;
  }

  function dropCard(card) {
    if (!card) return;
    if (card._timer) clearTimeout(card._timer);
    if (card.isConnected) card.remove();
    const stack = stackEl();
    if (stack && !stack.children.length) hide();
  }

  function hide() {
    const host = document.getElementById(HOST_ID);
    if (host) host.remove();
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = null;
  }

  function show(payload) {
    if (!document.documentElement) return;
    const host = ensureHost();
    const stack = host.shadowRoot.querySelector('[data-role="stack"]');
    if (!stack) return;

    // 同一份内容重复推送（回放 / 页面重试）不叠第二张卡，只刷新时间。
    // 比的是「最上面那张卡的内容」，不是上一次的全局签名 —— 后者在用户
    // 手动关掉卡片后会误判成重复。
    const sig = `${payload.phone || ''}|${payload.message || ''}`;
    const first = stack.firstElementChild;
    if (first && first.dataset.sig === sig) {
      const t = first.querySelector('[data-role="time"]');
      if (t) t.textContent = timeLabel(payload.at);
      if (first._timer) clearTimeout(first._timer);
      first._timer = setTimeout(() => dropCard(first), CARD_TTL);
      return;
    }

    stack.prepend(buildCard(payload));

    // 只保留最近 MAX_CARDS 条，更早的自动让位，避免糊住整页
    while (stack.children.length > MAX_CARDS) {
      const old = stack.lastElementChild;
      if (old._timer) clearTimeout(old._timer);
      old.remove();
    }
  }

  if (isTop) {
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') hide();
    }, true);
  }

  // -------------------------------------------------------------------------
  // 统一消息入口（只有一个监听器，避免多次 sendResponse）
  // -------------------------------------------------------------------------
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg) return;

    if (msg.type === 'dpv-capture') {
      if (isTop) show(msg.payload || {});
      sendResponse({ ok: true, rendered: isTop });
      return;
    }

    if (msg.type === 'dpv-clear') {
      // 后台把记录清了，页面上的卡片也要跟着消失
      if (isTop) hide();
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'dpv-state') {
      bridgeEnabled = Boolean(msg.enabled);
      const cached = recent.length;
      if (bridgeEnabled && msg.drain) flushRecent();
      sendResponse({ ok: true, cached });
      return;
    }

    if (msg.type === 'dpv-drain') {
      flushRecent();
      sendResponse({ ok: true, cached: recent.length });
      return;
    }
  });
})();
