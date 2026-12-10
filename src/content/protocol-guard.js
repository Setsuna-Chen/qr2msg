// qr2msg —— 外部协议拦截
//
// 问题（macOS 实测）：进入阶段三 devicephoneverification/verify 时，Google 的
// 页面会尝试唤起本地短信应用（sms: 协议），Chrome 随即弹出系统级确认框
// "Open Messages?  https://accounts.google.com wants to open this application."
//
// 那个框是浏览器的原生 UI，不是网页元素：
//   · 不能用 DOM 点掉（querySelector 找不到）
//   · chrome.debugger 的 Page.handleJavaScriptDialog 也管不到（那只处理
//     alert / confirm / prompt）
//   · 扩展 API 里没有"关闭外部协议对话框"的接口
//
// 所以唯一的办法是在页面里把唤起动作本身拦掉，让它压根不触发。
// 必须跑在 MAIN world + document_start：晚一步页面脚本就把 window.open 的
// 引用取走了，再改就没用。

(() => {
  'use strict';

  if (window.__dpvGuard) return;
  window.__dpvGuard = true;

  const TAG = '__dpv_hook';   // 复用 fetch-hook.js 的桥接通道，code-overlay.js 已在该通道监听

  // 只拦短信相关的协议。故意不含 tel: —— 电话是另一回事，拦了可能误伤正常功能
  const BAD = /^\s*(sms|message|messages|im):/i;

  let count = 0;

  function report(how, url) {
    count += 1;
    try {
      window.postMessage({
        __dpv: TAG,
        kind: 'guardBlock',
        how,
        url: String(url || '').slice(0, 160),
        count
      }, '*');
    } catch { /* ignore */ }
  }

  function blocked(how, url) {
    if (!url || !BAD.test(String(url))) return false;
    report(how, url);
    return true;
  }

  // ---- ① window.open('sms:...') ------------------------------------------
  try {
    const rawOpen = window.open;
    window.open = function (url, ...rest) {
      if (blocked('window.open', url)) return null;
      return rawOpen.apply(this, [url, ...rest]);
    };
  } catch { /* ignore */ }

  // ---- ② a.click() 与真实点击 --------------------------------------------
  try {
    const rawClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (blocked('a.click', this.getAttribute('href') || '')) return;
      return rawClick.apply(this, arguments);
    };
  } catch { /* ignore */ }

  // 捕获阶段拦：用户点击和合成 click 都会经过这里。
  // 只针对 href 是短信协议的 <a>，其余一律放行。
  try {
    document.addEventListener('click', (e) => {
      const t = e.target;
      const a = t && t.closest ? t.closest('a[href]') : null;
      if (!a) return;
      if (!blocked('click', a.getAttribute('href') || '')) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    }, true);
  } catch { /* ignore */ }

  // ---- ③ location.assign / replace ---------------------------------------
  // location.href 的 setter 是 unforgeable 的，改不了；但 assign / replace
  // 是普通方法属性，可以覆盖。两者都试，能拦多少算多少。
  try {
    const loc = window.location;
    const rawAssign = loc.assign;
    const rawReplace = loc.replace;

    if (typeof rawAssign === 'function') {
      loc.assign = function (url) {
        if (blocked('location.assign', url)) return;
        return rawAssign.call(loc, url);
      };
    }
    if (typeof rawReplace === 'function') {
      loc.replace = function (url) {
        if (blocked('location.replace', url)) return;
        return rawReplace.call(loc, url);
      };
    }
  } catch { /* ignore */ }

  // ---- ④ 表单 action 指向短信协议 ----------------------------------------
  try {
    document.addEventListener('submit', (e) => {
      const f = e.target;
      const action = (f && f.getAttribute && f.getAttribute('action')) || '';
      if (!blocked('form.submit', action)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    }, true);
  } catch { /* ignore */ }

  // ---- ⑤ iframe.src 指向短信协议 -----------------------------------------
  try {
    const desc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'src');
    if (desc && desc.set) {
      Object.defineProperty(HTMLIFrameElement.prototype, 'src', {
        configurable: true,
        enumerable: desc.enumerable,
        get: desc.get,
        set(v) {
          if (blocked('iframe.src', v)) return;
          desc.set.call(this, v);
        }
      });
    }
  } catch { /* ignore */ }
})();
