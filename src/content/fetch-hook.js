// qr2msg —— 页面主世界 Hook
//
// 运行在页面自身的 JS 上下文（world: MAIN）里，包装 fetch 与
// XMLHttpRequest，只在命中 accounts.google.com/devicephoneverification
// 下的 batchexecute 时，把「请求体 + 响应体」副本 postMessage 给同页的
// code-overlay.js，再由它转给后台解析。
//
// 为什么在这里做：
//   - 能拿到页面自己收到的完整响应体，和 DevTools 里看到的一致；
//   - 不需要 chrome.debugger 独占接管，不会与 F12 冲突，不挂调试黄条；
//   - 不受 Service Worker 回收影响：拿到一条就发一条，不靠内存里的配对表。
//
// 只读原则：clone 一份副本读取，原请求与原响应一个字都不改。

(() => {
  'use strict';

  if (window.__dpvHook) return;
  window.__dpvHook = true;

  const HOST = 'accounts.google.com';
  const PREFIX = '/devicephoneverification';
  const TAG = '__dpv_hook';
  const MAX_BODY = 400000;   // 单条响应体上限，超出截断，避免把页面拖慢

  function abs(url) {
    try { return new URL(String(url), location.href); } catch { return null; }
  }

  function isTarget(url) {
    const u = abs(url);
    if (!u) return false;
    if (u.hostname !== HOST) return false;
    if (!u.pathname.startsWith(PREFIX)) return false;
    return u.pathname.includes('/batchexecute');
  }

  function rpcOf(url) {
    const u = abs(url);
    return u ? (u.searchParams.get('rpcids') || '') : '';
  }

  function normalizeHeaders(h) {
    const out = {};
    try {
      if (!h) return out;
      if (typeof Headers !== 'undefined' && h instanceof Headers) {
        h.forEach((v, k) => { out[String(k).toLowerCase()] = String(v); });
      } else if (Array.isArray(h)) {
        for (const pair of h) {
          if (pair && pair.length === 2) out[String(pair[0]).toLowerCase()] = String(pair[1]);
        }
      } else if (typeof h === 'object') {
        for (const k of Object.keys(h)) out[String(k).toLowerCase()] = String(h[k]);
      }
    } catch { /* ignore */ }
    return out;
  }

  function emit(kind, url, extra) {
    const e = extra || {};
    let body = typeof e.responseBody === 'string' ? e.responseBody : '';
    if (body.length > MAX_BODY) body = body.slice(0, MAX_BODY);

    try {
      window.postMessage({
        __dpv: TAG,
        kind,                                   // 'ready' | 'fetch' | 'xhr'
        url: String(url || ''),
        rpcids: rpcOf(url),
        requestBody: typeof e.requestBody === 'string' ? e.requestBody.slice(0, MAX_BODY) : '',
        responseBody: body,
        headers: e.headers || {},
        status: e.status || 0,
        at: Date.now()
      }, '*');
    } catch { /* 跨域或不可克隆时静默放弃 */ }
  }

  // 告知本页 code-overlay.js：钩子已就位（双向握手，防止它先于本脚本执行）
  emit('ready', location.href, {});
  window.addEventListener('message', (ev) => {
    const d = ev.data;
    if (!d || d.__dpv !== 'ping' || ev.source !== window) return;
    emit('ready', location.href, {});
  });

  // -------------------------------------------------------------------------
  // fetch
  // -------------------------------------------------------------------------
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input, init) {
      let url = '';
      let reqBody = '';
      let headers = {};

      try {
        if (typeof input === 'string') {
          url = input;
        } else if (input && typeof input.url === 'string') {
          url = input.url;
        }
        if (init && typeof init.body === 'string') {
          reqBody = init.body;
          headers = normalizeHeaders(init.headers);
        } else if (!init && input && typeof input.body === 'string') {
          reqBody = input.body;
          headers = normalizeHeaders(input.headers);
        }
      } catch { /* ignore */ }

      const promise = origFetch.apply(this, arguments);
      if (!isTarget(url)) return promise;

      return promise.then((res) => {
        try {
          const status = res.status;
          // clone 之后读副本，原响应留给页面自己消费
          res.clone().text()
            .then((text) => emit('fetch', url, { requestBody: reqBody, responseBody: text, headers, status }))
            .catch(() => {});
        } catch { /* body 已被占用等情况，忽略 */ }
        return res;
      });
    };
  }

  // -------------------------------------------------------------------------
  // XMLHttpRequest
  // -------------------------------------------------------------------------
  const XHR = window.XMLHttpRequest;
  if (XHR && XHR.prototype) {
    const origOpen = XHR.prototype.open;
    const origSetHeader = XHR.prototype.setRequestHeader;
    const origSend = XHR.prototype.send;

    XHR.prototype.open = function (method, url) {
      try {
        this.__dpvUrl = url;
        this.__dpvHeaders = {};
      } catch { /* ignore */ }
      return origOpen.apply(this, arguments);
    };

    if (typeof origSetHeader === 'function') {
      XHR.prototype.setRequestHeader = function (name, value) {
        try {
          if (this.__dpvHeaders) this.__dpvHeaders[String(name).toLowerCase()] = String(value);
        } catch { /* ignore */ }
        return origSetHeader.apply(this, arguments);
      };
    }

    XHR.prototype.send = function (body) {
      try {
        const url = this.__dpvUrl;
        if (isTarget(url)) {
          const reqBody = typeof body === 'string' ? body : '';
          const headers = this.__dpvHeaders || {};
          this.addEventListener('load', () => {
            let text = '';
            try {
              const rt = this.responseType;
              if (rt === '' || rt === 'text') {
                text = this.responseText || '';
              } else if (rt === 'json') {
                text = JSON.stringify(this.response);
              } else if (rt === 'arraybuffer' && this.response) {
                text = new TextDecoder('utf-8').decode(this.response);
              } else if (rt === 'blob' && this.response) {
                // 异步读 blob，赶不上就算了
                this.response.text().then(t => emit('xhr', url, { requestBody: reqBody, responseBody: t, headers, status: this.status })).catch(() => {});
                return;
              }
            } catch { /* ignore */ }
            if (text) emit('xhr', url, { requestBody: reqBody, responseBody: text, headers, status: this.status });
          });
        }
      } catch { /* ignore */ }
      return origSend.apply(this, arguments);
    };
  }
})();
