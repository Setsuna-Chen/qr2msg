// qr2msg —— crossflow 流程接管（阶段一 / 阶段二）
//
// 实测确认的真实路径（v2.8.1 修正）：
//   阶段一  https://accounts.google.com/lifecycle/steps/signup/crossflowverification/initial
//           doc 类型 GET，g.co/verify/<token> 内联在 AF_initDataCallback 的 data[7]
//   阶段二  https://accounts.google.com/devicephoneverification/consent?hl=..&tl=..&dsh=..
//           即 g.co/verify/<token> 302 跳过去的那一页，上面有「发送」按钮
//   阶段三  devicephoneverification 下的后续页，由 fetch-hook.js + code-overlay.js 负责抓短信
//
// 两个必须处理的实际现象：
//   1) Google 注册流程是 SPA：pushState 改地址**不会**重新注入 content script，
//      所以首次进入阶段一时脚本可能根本没跑（刷新才跑）。这里自己盯 location.href。
//   2) 链接不一定在首屏 HTML 里：可能是页面 JS 后来的 append 进 DOM。
//      所以除了扫 inline script，还挂 MutationObserver 兜住后插入的节点。
//
// 不做的事：不改请求、不改响应、不并行开多标签、不复刻 batchexecute 表单 POST
// （at / f.sid / bl / SNlM0e 每次加载轮换，重放会 400 且可能废掉这次流程）。

(() => {
  'use strict';

  if (window.__dpvLifecycle) return;
  window.__dpvLifecycle = true;

  if (window.top !== window) return;   // 只在顶层文档处理

  const LINK_TEST = /g\.co\\?\/verify/;
  const LINK_TOKEN_SRC = '(?:https?:\\/\\/)?g\\.co\\\\?\\/verify\\\\?\\/([A-Za-z0-9_-]{4,})';

  const SCRIPT_BUDGET = 30000;
  const SCRIPT_MAX = 12;
  const BUF_BUDGET = 150000;   // DOM 变更缓存上限，防止在长页面上吃内存

  // 扩展被重载/更新后，旧页面里的脚本会变成孤儿：定时器还在跑，但
  // chrome.runtime 已经失效，所有消息静默失败。用这个标记识别出来。
  let extLost = false;

  // -------------------------------------------------------------------------
  // 通信
  // -------------------------------------------------------------------------
  function send(msg) {
    try {
      const p = chrome.runtime.sendMessage(msg);
      if (p && typeof p.catch === 'function') p.catch(() => {});
      return p;
    } catch {
      extLost = true;
      return Promise.resolve(null);
    }
  }

  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  // 启动上报：用来判断「脚本到底有没有注入」。如果弹窗诊断里没有这一行，
  // 说明是注入问题而不是解析问题，排查方向完全不同。
  // 顺带取回挂起中的确认项：页面刷新后卡片要能重新弹出来。
  Promise.resolve(send({
    type: 'lifecycleBoot',
    url: location.href,
    hasDocEl: Boolean(document.documentElement),
    readyState: document.readyState
  })).then((res) => {
    if (res && res.pending && res.pending.url) showConfirm(res.pending);
  }).catch(() => {});

  // -------------------------------------------------------------------------
  // 链接来源：① inline script  ② 后插入的 DOM 节点  ③ 全文粗扫
  // -------------------------------------------------------------------------
  const buf = [];              // MutationObserver 收集到的文本碎片
  let bufChars = 0;

  function pushBuf(text) {
    if (!text) return;
    if (!LINK_TEST.test(text)) return;
    // 满了就丢掉旧的：页面「重试」后新插入的内容比几秒前的历史值钱得多，
    // 只增不减的话 buf 一旦触顶，重试产生的新数据就再也进不来了
    if (bufChars > BUF_BUDGET) {
      buf.length = 0;
      bufChars = 0;
    }
    buf.push(String(text).slice(0, SCRIPT_BUDGET));
    bufChars += Math.min(text.length, SCRIPT_BUDGET);
  }

  function scanScripts() {
    const out = [];
    try {
      for (const s of document.scripts) {
        const t = s.textContent || '';
        if (!LINK_TEST.test(t)) continue;
        out.push({ cls: s.className || '', text: t.slice(0, SCRIPT_BUDGET) });
        if (out.length >= SCRIPT_MAX) break;
      }
    } catch { /* ignore */ }
    return out;
  }

  // DOM 变更碎片包成同样形状，交给后台统一解析
  function scanBuf() {
    if (!buf.length) return [];
    return [{ cls: '__dpv_live_dom', text: buf.join('\n').slice(0, BUF_BUDGET) }];
  }

  function scanRaw() {
    const out = [];
    try {
      const html = document.documentElement ? document.documentElement.outerHTML : '';
      if (!html) return out;
      const re = new RegExp(LINK_TOKEN_SRC, 'g');
      let m;
      // 上限放到 24：多次「重试」后页面里会同时残留多个旧 token，只取前 5 个
      // 的话新 token 很容易被截断在外
      while ((m = re.exec(html)) !== null && out.length < 24) {
        if (!out.includes(m[1])) out.push(m[1]);
      }
    } catch { /* ignore */ }
    return out;
  }

  // 观察后插入的节点：Google 有可能把 AF 脚本或链接文本在 JS 里 append 进来，
  // 那一瞬间才是它唯一存在的时刻，所以要边插边记
  let mo = null;
  function watchDom() {
    if (mo) return;
    try {
      mo = new MutationObserver((records) => {
        for (const rec of records) {
          if (rec.type === 'characterData') {
            pushBuf(rec.target && rec.target.nodeValue);
            continue;
          }
          for (const node of rec.addedNodes) {
            if (node.nodeType === 3) {
              pushBuf(node.nodeValue);
            } else if (node.nodeType === 1) {
              const html = node.outerHTML || '';
              pushBuf(html);
              if (!LINK_TEST.test(html)) pushBuf(node.textContent);
            }
          }
        }
      });
      mo.observe(document, { childList: true, subtree: true, characterData: true });
    } catch { /* ignore */ }
  }

  function stopWatchDom() {
    if (!mo) return;
    try { mo.disconnect(); } catch { /* ignore */ }
    mo = null;
  }

  // -------------------------------------------------------------------------
  // 阶段一：抓 g.co/verify 链接
  //
  // 必须覆盖三个实际场景：
  //   a) document_start 时 inline 脚本还没解析完 —— 前 3 秒每 300ms 快扫
  //   b) 用户点页面上的「重试」重新拉数据 —— **URL 可能完全不变**，只是 DOM
  //      被替换、AF_initDataCallback 重新执行生成了新 token。v2.8.1 抓成功就
  //      stopWatchDom() + return，重试后彻底聋掉，只能手动刷新浏览器。
  //   c) 页面把链接 JS 后插进 DOM —— MutationObserver 兜住那一瞬间
  //
  // 所以判定依据从「URL 变了」改成「token 变了」：常驻低频轮询，扫到与上次
  // 不同的 token 才上报。同一 token 反复扫到不发消息，不骚扰后台。
  //
  // v2.8.9 修正三处「过了很久就不灵」的坑：
  //   ① 原来 for(i<600) 硬上限 ≈ 11.9 分钟就退出，靠 evaluate 重启；重启后
  //      found 被重置，freshToken 恒为空，后台退回结构化解析又拿到旧 token，
  //      被 30 分钟去重挡掉 → 卡片不弹。改成常驻 ticker + 模块级 everReported。
  //   ② 原来连续 3 次发送失败就把签名标记为「已发」，而失败最常见的原因是
  //      扩展被重载（旧脚本变孤儿）。改成失败不吞，只在明确解析失败时降频。
  //   ③ 孤儿脚本原来完全静默，现在会在页面上直接提示刷新。
  // -------------------------------------------------------------------------
  let lastSentSig = '';            // 跨轮次保留：不重复报同一份内容
  const seenTokens = new Set();    // 扫到过的全部 token（用于算签名）
  const sentTokens = new Set();    // 已成功上报的 token（用于算「新出现的」）
  let harvestAlive = false;        // 阶段一 ticker 是否在跑（供 evaluate 判断）
  let harvestTimer = null;
  let harvestGen = 0;              // 代次：换了就代表这一轮作废
  let everReported = false;        // 模块级：本页面是否已成功上报过一次

  function extAlive() {
    try { return Boolean(chrome && chrome.runtime && chrome.runtime.id); }
    catch { return false; }
  }

  function stopHarvest() {
    harvestGen += 1;
    if (harvestTimer) { clearTimeout(harvestTimer); harvestTimer = null; }
    harvestAlive = false;
  }

  function startHarvest() {
    stopHarvest();
    harvestAlive = true;
    const gen = harvestGen;
    let tick = 0;
    let fails = 0;        // 同一份内容连续失败次数
    let failSig = '';

    const step = async () => {
      if (gen !== harvestGen) return;

      // 孤儿脚本：扩展重载/更新后 chrome.runtime 已失效，消息发不出去。
      // 必须显式告知，否则用户只会看到「插件没反应」
      if (extLost || !extAlive()) {
        harvestAlive = false;
        toast('插件已更新，请刷新本页后重试', 60000);
        return;
      }

      const scripts = scanScripts().concat(scanBuf());

      // scanRaw 要序列化整个 documentElement，代价不低。前 10 拍每次都扫
      // （覆盖 inline 脚本刚解析完的窗口），之后每 3 拍一次；中间的空档由
      // MutationObserver 的 buf 顶上，实时性不受影响。
      const tokens = (tick < 10 || tick % 3 === 0) ? scanRaw() : [];
      for (const t of tokens) seenTokens.add(t);

      // 签名基于「见过的 token 全集」而不是单次扫描结果：某次没扫到 token
      // 时签名不会抖动，避免把同一份内容反复上报
      let sig = '';
      if (seenTokens.size) {
        sig = 'tk:' + Array.from(seenTokens).sort().join(',');
      } else {
        const s = scripts.map(x => (x && x.text) || '').join('');
        if (s) sig = 'sc:' + s.length + '|' + s.slice(0, 40) + '|' + s.slice(-40);
      }

      let delay = tick < 10 ? 300 : 1200;
      tick += 1;

      // 内容没变：不打扰后台。点「重试」前页面每 1.2s 都会扫到同一批 token
      if (!sig || sig === lastSentSig) {
        harvestTimer = setTimeout(step, delay);
        return;
      }

      // 换了一份内容，失败计数重来
      if (sig !== failSig) { fails = 0; failSig = sig; }

      // 重试后页面里可能残留旧 token 的 AF 块，结构化解析会拿到旧的。
      // 把「相对已上报集合新出现的 token」单独挑出来，让后台优先采用。
      const fresh = tokens.filter(t => !sentTokens.has(t));
      const ordered = fresh.concat(tokens.filter(t => sentTokens.has(t)));

      const res = await send({
        type: 'lifecycleLink',
        url: location.href,
        scripts,
        tokens: ordered,
        // 用模块级 everReported，而不是本轮的局部变量 —— 否则 ticker 重启后
        // 这里恒为 ''，重试换到的新链接就永远送不出去
        freshToken: everReported ? (fresh[0] || '') : '',
        retry: everReported,
        attempt: tick
      });

      if (gen !== harvestGen) return;

      if (res && res.ok) {
        lastSentSig = sig;
        for (const t of tokens) sentTokens.add(t);
        fails = 0;

        const isRetry = everReported;
        everReported = true;

        // 询问模式下卡片由后台推送，这里不叠 toast；但「重试」换到新链接时
        // 必须给个明确反馈，否则用户不知道已经换成另一条了
        const tag = res.token ? ' g.co/verify/' + res.token : '';
        if (res.needConfirm) {
          if (isRetry) toast(`检测到新链接${tag}`.trim());
        } else if (res.opened) {
          toast(`已自动打开验证页${tag}`.trim());
        } else {
          toast(isRetry
            ? `检测到新链接 · ${res.reason || '未自动打开'}`
            : `已抓到验证链接 · ${res.reason || '未自动打开'}`);
        }
      } else if (!res) {
        // 通道没回来（扩展重载 / service worker 冷启动失败）：**不能**把 sig
        // 标成已发，否则这条链接会被永久跳过
        extLost = !extAlive();
        fails += 1;
        delay = Math.min(3000 * fails, 15000);
      } else {
        // 后台明确回 ok:false（页面里没解析出链接）：同一份内容重试几次仍失败
        // 就放过，避免死循环刷消息
        fails += 1;
        if (fails >= 5) lastSentSig = sig;
        delay = Math.min(2000 * fails, 10000);
      }

      harvestTimer = setTimeout(step, delay);
    };

    step();
  }

  // -------------------------------------------------------------------------
  // 阶段二：找「发送」按钮并点击
  //
  // v2.8.2 关键修正 —— 上一版只做了 el.click() 就报「已点击」，实测点不动：
  //   ① Google 的 <div role="button" jsaction="..."> 监听的是完整指针序列
  //      （pointerdown → mousedown → pointerup → mouseup），单发一个 click
  //      经常什么也不做；
  //   ② 合成事件不走命中测试，元素被遮罩挡住时 click() 照样"成功"；
  //   ③ 部分关键按钮检查 event.isTrusted，合成事件直接被丢弃。
  // 现在改成：完整序列 + elementFromPoint 命中校验 + 点击后效果验证，
  // 合成无效则降级到 CDP 真实鼠标事件（isTrusted=true）。
  // -------------------------------------------------------------------------
  // 只认真正可点的元素。
  // v2.8.3 及以前把裸 [jsaction] 也算进来 —— Google 页面上几乎每个可交互容器
  // 都带 jsaction，一段说明文字（"我们会向你的手机发送短信验证码"）就会被当成
  // 按钮，点它当然毫无反应。这是「假点击」的一大来源，必须去掉。
  const BTN_SEL = [
    'button',
    '[role="button"]',
    'input[type="submit"]',
    'input[type="button"]',
    'a[jsaction]'
  ].join(',');

  const SEND_EXACT = ['发送', 'send', '发送短信', 'send message', '发送验证码', '送出'];
  const SEND_WORD = /发送|send|送出|submit/i;
  const NEXT_WORD = /继续|next|continue|下一步|确认|agree|同意/i;
  // 阶段三页面上可能有「重新发送」，含"发送"会被打高分，必须排掉 —— 误点会
  // 让 Google 再发一条短信，甚至把这次验证流程带偏
  const NOT_SEND = /重发|重新发送|重新获取|resend|retry|again/i;
  // 叙述性文字不是按钮：带标点、或含"我们/您的/将会"这类说明口吻的一律排除。
  // 真按钮文案都很短很干（"发送"/"发送短信"/"Send code"）
  const TEXT_REJECT = /[。，、；：！？,.;:!?]|我们|您的|你的|将会|请点击|以下|如果|一旦/;

  function textOf(el) {
    const t = (el.innerText || el.value || el.getAttribute('aria-label') || '').trim();
    return t.replace(/\s+/g, ' ');
  }

  function visible(el) {
    try {
      if (el.disabled) return false;
      if (el.getAttribute('aria-disabled') === 'true') return false;
      if (!el.getClientRects().length) return false;
      const cs = getComputedStyle(el);
      return cs.visibility !== 'hidden' && cs.display !== 'none' && cs.opacity !== '0';
    } catch {
      return false;
    }
  }

  function scoreOf(text) {
    if (!text) return 0;
    const low = text.toLowerCase();
    if (NOT_SEND.test(text)) return 0;
    if (TEXT_REJECT.test(text)) return 0;      // 说明文字，不是按钮
    if (text.length > 20) return 0;            // 真按钮文案都很短
    if (SEND_EXACT.includes(low)) return 100;
    if (SEND_WORD.test(text)) return 85;
    if (NEXT_WORD.test(text)) return 45;
    return 10;
  }

  function collectButtons() {
    const out = [];
    let nodes = [];
    try { nodes = Array.from(document.querySelectorAll(BTN_SEL)); } catch { return out; }

    for (const el of nodes) {
      if (out.length >= 40) break;
      if (!visible(el)) continue;
      const text = textOf(el);
      if (!text || text.length > 40) continue;
      out.push({
        text,
        score: scoreOf(text),
        tag: el.tagName.toLowerCase(),
        type: (el.getAttribute('type') || '').toLowerCase(),
        jsaction: (el.getAttribute('jsaction') || '').slice(0, 80),
        id: el.id || '',
        cls: String(el.className || '').slice(0, 60),
        inForm: Boolean(el.form || el.closest('form'))
      });
    }

    out.sort((a, b) => b.score - a.score);
    return out;
  }

  // 文本命中元素不一定是事件宿主：真实 jsaction 常常挂在祖先上
  function eventHost(el) {
    let node = el;
    for (let i = 0; i < 4 && node && node.nodeType === 1; i++) {
      if (node.hasAttribute('jsaction') || node.tagName === 'BUTTON' ||
          node.tagName === 'A' || node.getAttribute('role') === 'button') {
        return node;
      }
      node = node.parentElement;
    }
    return el;
  }

  function findElement(best) {
    let nodes = [];
    try { nodes = Array.from(document.querySelectorAll(BTN_SEL)); } catch { return null; }
    const exact = nodes.filter(el => visible(el) && textOf(el) === best.text);
    if (!exact.length) return null;
    // 同名多个时取视口内最靠上的那个，避免点到页脚重复按钮
    exact.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return (ra.top - rb.top) || (ra.left - rb.left);
    });
    return eventHost(exact[0]);
  }

  // 算出点击坐标，并用 elementFromPoint 校验这个点上真的是它 —— 被遮罩
  // 挡住的情况合成点击会"假成功"，这一步是唯一的早期发现手段
  function aim(el) {
    // behavior:'instant' 很关键：页面若设了 scroll-behavior:smooth，默认滚动
    // 是带动画的，滚动过程中 getBoundingClientRect 一直在变，算出来的坐标是错的
    try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {
      try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch { /* ignore */ }
    }

    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return null;

    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;

    let hit = null;
    try { hit = document.elementFromPoint(x, y); } catch { /* ignore */ }

    const inside = Boolean(hit && (hit === el || el.contains(hit) ||
      (hit.closest && hit.closest(BTN_SEL) === el)));

    return {
      x,
      y,
      blocked: !inside,
      hitTag: hit ? hit.tagName.toLowerCase() : '',
      hitText: hit ? textOf(hit).slice(0, 24) : ''
    };
  }

  function fire(el, type, x, y) {
    const down = type.slice(-4) === 'down';
    const init = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: x,
      clientY: y,
      screenX: x,
      screenY: y,
      button: 0,
      buttons: down ? 1 : 0,
      detail: type === 'click' ? 1 : 0
    };

    let ev = null;
    try {
      if (type.indexOf('pointer') === 0 && typeof PointerEvent === 'function') {
        ev = new PointerEvent(type, Object.assign({}, init, {
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
          width: 1,
          height: 1,
          pressure: down ? 0.5 : 0
        }));
      } else {
        ev = new MouseEvent(type, init);
      }
    } catch {
      return false;
    }

    try { return el.dispatchEvent(ev); } catch { return false; }
  }

  function fireSequence(el, x, y) {
    fire(el, 'pointerover', x, y);
    fire(el, 'pointerenter', x, y);
    fire(el, 'pointermove', x, y);
    fire(el, 'pointerdown', x, y);
    fire(el, 'mousedown', x, y);
    try { el.focus({ preventScroll: true }); } catch { /* ignore */ }
    fire(el, 'pointerup', x, y);
    fire(el, 'mouseup', x, y);
    fire(el, 'click', x, y);
  }

  // ---- 点击效果验证 ------------------------------------------------------
  // 只统计 batchexecute / lifecycle 这类关键请求，页面心跳和埋点会污染计数
  function txCount() {
    try {
      let n = 0;
      for (const e of performance.getEntriesByType('resource')) {
        if (/batchexecute|\/lifecycle\//.test(e.name)) n++;
      }
      return n;
    } catch {
      return 0;
    }
  }

  // 最硬的业务信号：出现了验证码输入框，或明确写了「已发送」。
  // 这才是「短信真的发出去了」的证据，比 DOM 长度变化可靠得多。
  function otpSeen() {
    try {
      for (const el of document.querySelectorAll('input')) {
        const ac = String(el.getAttribute('autocomplete') || '').toLowerCase();
        if (ac === 'one-time-code') return true;
        if (!visible(el)) continue;
        const type = String(el.getAttribute('type') || '').toLowerCase();
        const im = String(el.getAttribute('inputmode') || '').toLowerCase();
        if (type === 'tel' || im === 'numeric') {
          const max = Number(el.getAttribute('maxlength') || 0);
          if (max >= 4 || im === 'numeric') return true;
        }
      }
      const txt = document.body ? (document.body.innerText || '') : '';
      return /验证码已发送|已向.{0,12}发送|输入.{0,8}验证码|Enter the code|code (was )?sent|sent to your/i.test(txt);
    } catch {
      return false;
    }
  }

  function snap() {
    return {
      url: location.href,
      tx: txCount(),
      otp: otpSeen(),
      html: document.body ? document.body.innerHTML.length : 0,
      text: document.body ? (document.body.innerText || '').length : 0
    };
  }

  // 返回值分三级：
  //   url / otp  → 硬信号，确认发送成功
  //   weak       → 页面在动，但没有任何「已发送」的证据（ripple 动画、埋点、
  //                loading 都会造成这种抖动），**不能判成功**
  //   none       → 连动都没动
  async function waitEffect(before, ms) {
    const step = 250;
    let weak = '';

    for (let t = 0; t < ms; t += step) {
      await sleep(step);

      if (location.href !== before.url) return { effect: 'url', to: location.href };
      if (!before.otp && otpSeen()) return { effect: 'otp' };

      if (!weak) {
        if (txCount() > before.tx) {
          weak = 'request';
        } else {
          const now = snap();
          if (Math.abs(now.text - before.text) > 12 || Math.abs(now.html - before.html) > 60) {
            weak = 'dom';
          }
        }
      }
    }

    return { effect: weak ? 'weak' : 'none', weak };
  }

  async function clickAndVerify(best) {
    const el = findElement(best);
    if (!el) return { ok: false, method: 'none', effect: 'none', reason: '按钮已消失' };

    const spot = aim(el);
    if (!spot) return { ok: false, method: 'none', effect: 'none', reason: '按钮未渲染（尺寸为 0）' };

    const before = snap();
    fireSequence(el, spot.x, spot.y);

    let res = await waitEffect(before, 3500);
    let method = 'synthetic';
    let note = '';

    if (res.effect === 'none') {
      // 等了 3.5 秒，页面可能已经滚动或重排，坐标必须重算 —— 拿旧坐标发
      // 真实鼠标事件会点在空白处，那就白跑一趟
      const again = aim(el);
      if (!again) {
        return {
          ok: false, method: 'none', effect: 'none',
          blocked: spot.blocked, hitTag: spot.hitTag, hitText: spot.hitText,
          reason: '按钮已从视口消失'
        };
      }

      const cdp = await send({
        type: 'realClick',
        url: location.href,
        x: Math.round(again.x),
        y: Math.round(again.y)
      });

      if (cdp && cdp.ok) {
        method = 'cdp';
        res = await waitEffect(before, 4500);
      } else {
        note = (cdp && cdp.reason) || '真实点击不可用';
      }
    }

    // 只有硬信号才算成功。weak（页面在动但没证据）一律判失败 ——
    // 宁可报「没确认」也不能报「已点击」
    return {
      ok: res.effect === 'url' || res.effect === 'otp',
      method,
      effect: res.effect,
      weak: res.weak || '',
      to: res.to || '',
      blocked: spot.blocked,
      hitTag: spot.hitTag,
      hitText: spot.hitText,
      reason: note,
      // 下一轮排查要靠它：如果还是点不动，从这串 HTML 就能看出到底点的是
      // 真按钮、还是某个恰好含「发送」字样的容器
      tag: el.tagName.toLowerCase(),
      jsaction: (el.getAttribute('jsaction') || '').slice(0, 80),
      html: (el.outerHTML || '').replace(/\s+/g, ' ').slice(0, 400)
    };
  }

  async function tryAdvance(run) {
    // 必须等「高置信度」按钮出现才请示后台。先渲染出来的「取消/返回」
    // 会被当成本次候选，问完就不点了 —— 这是上一版踩过的坑。
    for (let i = 0; i < 24; i++) {
      if (run !== activeRun) return;

      const cands = collectButtons();
      const strong = cands.find(c => c.score >= 80);

      if (strong) {
        const res = await send({
          type: 'lifecyclePage',
          url: location.href,
          stage: 'advance',
          candidates: cands.slice(0, 8),
          best: strong
        });

        if (res && res.click) {
          toast(`正在点击「${strong.text}」…`);
          const hit = await clickAndVerify(strong);

          await send({
            type: 'lifecycleClick',
            url: location.href,
            label: strong.text,
            ok: hit.ok,
            method: hit.method,
            effect: hit.effect,
            blocked: hit.blocked,
            hitText: hit.hitText,
            reason: hit.reason,
            tag: hit.tag,
            jsaction: hit.jsaction,
            html: hit.html
          });

          if (hit.ok) {
            toast(hit.effect === 'url'
              ? `已点击「${strong.text}」，页面已跳转`
              : `已点击「${strong.text}」，已出现验证码输入框`);
          } else if (hit.blocked) {
            toast(`按钮被遮挡（点到了「${hit.hitText || '其他元素'}」），未生效`);
          } else if (hit.effect === 'weak') {
            // 页面在动但没有「已发送」的证据。多半是 ripple 动画或埋点，
            // 这种时候说"已点击"就是骗人，如实报未确认
            toast(`点了「${strong.text}」，页面有变化但未出现验证码框，发送状态未确认`);
          } else {
            toast(`点了「${strong.text}」但页面毫无反应${hit.reason ? '：' + hit.reason : ''}`);
          }
          return;
        }

        toast(`已找到「${strong.text}」，未自动点击${res && res.reason ? '：' + res.reason : ''}`);
        return;
      }

      await sleep(500);
    }

    const late = collectButtons();
    await send({
      type: 'lifecyclePage',
      url: location.href,
      stage: 'advance',
      candidates: late.slice(0, 8),
      best: null
    });
    toast(late.length
      ? `未找到明确的发送按钮（页面有 ${late.length} 个候选）`
      : '阶段二页面未找到可点击的发送按钮');
  }

  // -------------------------------------------------------------------------
  // 轻提示（UI 正式设计前先给个反馈）
  // -------------------------------------------------------------------------
  let toastHost = null;
  let toastTimer = null;
  // 提前声明：toast 需要知道确认卡片占了多高，好把自己排在它下面
  let confirmHost = null;

  function mountToast() {
    if (toastHost && toastHost.isConnected) return toastHost;
    // document_start 时 body / documentElement 可能都还不存在
    const root = document.body || document.documentElement;
    if (!root) return null;

    toastHost = document.createElement('div');
    toastHost.id = '__dpv_lc_toast';
    // 统一右上角（和确认卡片、短信卡片同一侧）
    toastHost.style.cssText = 'position:fixed;right:20px;top:20px;z-index:2147483647;';
    const sh = toastHost.attachShadow({ mode: 'open' });
    const st = document.createElement('style');
    st.textContent = `
      .t {
        font: 12.5px/1.55 -apple-system, BlinkMacSystemFont, "PingFang SC", system-ui, sans-serif;
        color: #1a1c26;
        /* 和短信卡片同一套玻璃：压低填充，让页面底色透上来 */
        background: rgba(255,255,255,.55);
        -webkit-backdrop-filter: blur(30px) saturate(185%);
        backdrop-filter: blur(30px) saturate(185%);
        border: 1px solid rgba(255,255,255,.44);
        border-radius: 16px;
        box-shadow:
          inset 0 1px 0 rgba(255,255,255,.6),
          0 0 0 1px rgba(20,22,45,.03),
          0 14px 34px -12px rgba(20,22,45,.26);
        padding: 9px 13px;
        max-width: 340px;
        animation: i .2s cubic-bezier(.2,.8,.3,1);
      }
      @keyframes i { from { opacity:0; transform: translateY(-8px) } to { opacity:1; transform:none } }
    `;
    const box = document.createElement('div');
    box.className = 't';
    sh.append(st, box);
    root.appendChild(toastHost);
    return toastHost;
  }

  // 确认卡片在右上角占位时，提示条要让到它下面，否则会互相盖住
  function toastOffset() {
    try {
      if (confirmHost && confirmHost.isConnected) {
        return 20 + confirmHost.getBoundingClientRect().height + 8;
      }
    } catch { /* ignore */ }
    return 20;
  }

  function toast(text, ms) {
    if (!text) return;
    try {
      const host = mountToast();
      if (!host) return;
      host.shadowRoot.querySelector('.t').textContent = text;
      host.style.top = toastOffset() + 'px';
      host.style.display = '';
      clearTimeout(toastTimer);
      // 默认 6 秒；「插件已更新」这类需要用户动手的提示给足 60 秒
      toastTimer = setTimeout(() => {
        if (toastHost && toastHost.isConnected) toastHost.style.display = 'none';
      }, ms || 6000);
    } catch { /* ignore */ }
  }

  // -------------------------------------------------------------------------
  // 确认卡片（页面右上角，贴近插件图标的位置）
  // Chrome 不允许扩展在图标下方弹自定义气泡，所以卡片放在页面右上角，
  // 另外还有系统通知（带是/否按钮）和图标徽标问号两个入口兜底。
  // confirmHost 的声明提到了 toast 之前（那里要用它的高度做避让）。
  // -------------------------------------------------------------------------
  function hideConfirm() {
    if (confirmHost && confirmHost.isConnected) confirmHost.remove();
    confirmHost = null;
  }

  function showConfirm(payload) {
    hideConfirm();
    const root = document.body || document.documentElement;
    if (!root) return;

    confirmHost = document.createElement('div');
    confirmHost.id = '__dpv_lc_confirm';
    confirmHost.style.cssText = 'position:fixed;right:20px;top:20px;z-index:2147483647;';

    const sh = confirmHost.attachShadow({ mode: 'open' });
    sh.innerHTML = `
      <style>
        .c {
          width: 316px;
          font: 13px/1.6 -apple-system, BlinkMacSystemFont, "PingFang SC", system-ui, sans-serif;
          color: #1a1c26;
          /* 和短信卡片、提示条统一：低填充 + 高饱和，玻璃跟着页面底色走 */
          background: rgba(255,255,255,.58);
          -webkit-backdrop-filter: blur(32px) saturate(190%);
          backdrop-filter: blur(32px) saturate(190%);
          border: 1px solid rgba(255,255,255,.46);
          border-radius: 20px;
          box-shadow:
            inset 0 1px 0 rgba(255,255,255,.62),
            0 0 0 1px rgba(20,22,45,.03),
            0 20px 48px -16px rgba(20,22,45,.30),
            0 4px 12px rgba(20,22,45,.06);
          overflow: hidden;
          animation: i .22s cubic-bezier(.2,.8,.3,1);
        }
        @keyframes i { from { opacity:0; transform: translateY(-8px) scale(.985) } to { opacity:1; transform:none } }
        .h { display:flex; align-items:center; gap:8px; padding: 11px 14px 9px; }
        .d { width:7px; height:7px; border-radius:50%; background:#5b57d9; box-shadow: 0 0 0 3px rgba(91,87,217,.14); flex:0 0 auto; }
        .t { font-size: 12.5px; font-weight: 600; letter-spacing:.01em; }
        .u {
          margin: 0 14px 12px; padding: 8px 11px;
          font: 11.5px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace;
          color: #4a45c6; background: rgba(255,255,255,.55);
          border-radius: 11px; word-break: break-all; user-select: all;
        }
        .q { padding: 0 14px 10px; font-size: 12px; color: #555a6b; }
        .b { display:flex; gap:8px; padding: 0 14px 13px; }
        button {
          flex:1 1 0; padding: 9px 0; cursor:pointer; font-family:inherit;
          font-size: 12.5px; font-weight: 600; line-height:1;
          border-radius: 999px; border: 1px solid transparent;
        }
        .yes { color:#fff; background: linear-gradient(135deg,#706ce8,#5b57d9); box-shadow: 0 2px 8px rgba(91,87,217,.3); }
        .yes:hover { filter: brightness(1.04); }
        .no { color:#555a6b; background: rgba(255,255,255,.62); }
        .no:hover { background: rgba(255,255,255,.86); }
      </style>
      <div class="c">
        <div class="h"><i class="d"></i><div class="t">已采集到目标链接</div></div>
        <div class="u"></div>
        <div class="q">是否在新标签页打开？</div>
        <div class="b">
          <button class="yes">是</button>
          <button class="no">否</button>
        </div>
      </div>
    `;

    sh.querySelector('.u').textContent = payload.url || '';
    sh.querySelector('.yes').addEventListener('click', () => {
      hideConfirm();
      send({ type: 'confirmOpen', accept: true });
    });
    sh.querySelector('.no').addEventListener('click', () => {
      hideConfirm();
      send({ type: 'confirmOpen', accept: false });
    });

    root.appendChild(confirmHost);
  }

  // 后台推过来的确认请求（阶段一命中后立刻弹）
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg) return;
    if (msg.type === 'dpv-confirm') {
      showConfirm(msg.payload || {});
      sendResponse({ ok: true });
      return;
    }
    // 关闭开关时后台会把挂起项一起清掉，页面上的卡片同步收起
    if (msg.type === 'dpv-clear') {
      hideConfirm();
      if (toastHost && toastHost.isConnected) toastHost.remove();
      toastHost = null;
      sendResponse({ ok: true });
      return;
    }
  });

  // -------------------------------------------------------------------------
  // 阶段判定 + SPA 路由监听
  // -------------------------------------------------------------------------
  function classify(url) {
    try {
      const u = new URL(url);
      if (u.hostname === 'g.co') return 'shortener';
      // 阶段一必须排在 crossflowverification 通配之前
      if (/\/signup\/crossflowverification\/initial/.test(u.pathname)) return 'initial';
      // 阶段二：g.co/verify 落地页真正去的地方
      if (/\/devicephoneverification\/consent/.test(u.pathname)) return 'advance';
      // 其余 crossflow 子步骤也按阶段二处理
      if (/\/crossflowverification\//.test(u.pathname)) return 'advance';
      return '';
    } catch {
      return '';
    }
  }

  let currentUrl = '';
  let currentKind = '';
  let activeRun = 0;

  function evaluate() {
    const url = location.href;
    const kind = classify(url);

    // URL 和阶段都没变时通常不动。唯一例外：还停在阶段一页、但 ticker 已经
    // 停了（被 stopHarvest 打断、或上一次启动时扩展还是孤儿）。这时必须重启，
    // 否则用户一直挂在这个页面上反复点「重试」，插件就再也看不见新 token 了。
    // extLost 时不重启 —— 重启也发不出消息，只会反复弹提示。
    const stuck = kind === 'initial' && !harvestAlive && !extLost;
    if (url === currentUrl && kind === currentKind && !stuck) return;

    currentUrl = url;
    currentKind = kind;
    const run = ++activeRun;      // 让上一轮的阶段二循环自行退出

    // 离开阶段一就必须把 ticker 停掉，否则它会在别的页面上空转
    if (kind !== 'initial') stopHarvest();

    if (kind === 'initial') {
      watchDom();
      if (!harvestAlive) startHarvest();
    } else if (kind === 'advance') {
      tryAdvance(run);
    } else if (kind === 'shortener') {
      send({ type: 'lifecyclePage', url, stage: 'shortener', candidates: [], best: null });
    }
  }

  // SPA 里 pushState 不会重新注入脚本，这里自己盯地址变化
  setInterval(evaluate, 400);
  evaluate();
})();
