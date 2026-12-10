// 页面浮层的 DOM 级回归：右上角堆叠、每条带时间、超过 3 条让位、清空生效。
// code-overlay.js 依赖 DOM 和 chrome API，这里用一个只覆盖它实际用到的 API 的
// 极简桩跑起来，避免为了三个交互引入整套 jsdom。

const ok = (cond, label) => console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}`);

// ---------------------------------------------------------------------------
// 极简 DOM
// ---------------------------------------------------------------------------
class El {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.style = {};
    this.className = '';
    this.shadowRoot = null;
    this._text = '';
    this._id = '';
    this._listeners = {};
    this.classList = {
      add() {}, remove() {}, toggle() {}, contains: () => false
    };
  }
  set id(v) { this._id = v; }
  get id() { return this._id; }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text; }
  append(...nodes) { for (const n of nodes) this.appendChild(n); }
  appendChild(n) { this.children.push(n); n.parentNode = this; return n; }
  prepend(n) { this.children.unshift(n); n.parentNode = this; return n; }
  remove() {
    if (!this.parentNode) return;
    const i = this.parentNode.children.indexOf(this);
    if (i >= 0) this.parentNode.children.splice(i, 1);
    this.parentNode = null;
  }
  get isConnected() {
    let n = this;
    while (n.parentNode) n = n.parentNode;
    return n === document.documentElement;
  }
  get firstElementChild() { return this.children[0] || null; }
  get lastElementChild() { return this.children[this.children.length - 1] || null; }
  attachShadow() { this.shadowRoot = new El('#shadow'); this.shadowRoot.parentNode = this; return this.shadowRoot; }
  addEventListener() {}
  setAttribute() {}
  getAttribute() { return null; }
  querySelector(sel) { return find(this, sel); }
}

// 只支持 [data-role="x"] 这一种选择器（code-overlay.js 只用这种）
function find(root, sel) {
  const m = /^\[data-role="([^"]+)"\]$/.exec(sel);
  if (!m) return null;
  const want = m[1];
  const walk = (node) => {
    for (const c of node.children) {
      if (c.dataset && c.dataset.role === want) return c;
      const hit = walk(c);
      if (hit) return hit;
    }
    return null;
  };
  return walk(root);
}

const docEl = new El('html');
const bodyEl = new El('body');
docEl.appendChild(bodyEl);

const document = {
  documentElement: docEl,
  body: bodyEl,
  createElement: (t) => new El(t),
  getElementById(id) {
    const walk = (n) => {
      for (const c of n.children) {
        if (c._id === id) return c;
        const hit = walk(c);
        if (hit) return hit;
      }
      return null;
    };
    return walk(docEl);
  }
};

// 30 秒自动收起会把 node 进程挂住，这里不真正调度
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = () => 0;
globalThis.clearTimeout = () => {};

const messageListeners = [];
const sentToBg = [];

const window = {
  addEventListener() {},
  top: null,
  postMessage() {}
};
window.top = window;

globalThis.window = window;
globalThis.document = document;
globalThis.location = { href: 'https://accounts.google.com/devicephoneverification/consent?x=1' };
// 测试里不点复制按钮，剪贴板不会被用到；navigator 在 node 22 是只读的，跳过
globalThis.chrome = {
  runtime: {
    sendMessage: (msg) => { sentToBg.push(msg); return Promise.resolve({ enabled: true }); },
    onMessage: { addListener: (fn) => messageListeners.push(fn) }
  }
};

// ---------------------------------------------------------------------------
// 载入 code-overlay.js
// ---------------------------------------------------------------------------
const { pathToFileURL } = await import('node:url');
const path = new URL('../src/content/code-overlay.js', import.meta.url);
await import(pathToFileURL(path.pathname).href);

const onMsg = messageListeners[0];
ok(typeof onMsg === 'function', 'code-overlay.js 注册了消息监听');

const push = (payload) => onMsg({ type: 'dpv-capture', payload }, null, () => {});
const clear = () => onMsg({ type: 'dpv-clear' }, null, () => {});

function host() { return document.getElementById('__dpv_toast_host'); }
function stack() {
  const h = host();
  return h && h.shadowRoot ? h.shadowRoot.querySelector('[data-role="stack"]') : null;
}

// ---------- 1. 首次弹卡：右上角 ----------
push({ phone: '+8613800000001', message: '验证码 111111', at: Date.now() });
let h = host();
ok(Boolean(h), '卡片宿主已创建');
ok(/top:\s*20px/.test(h.style.cssText), `宿主定位在顶部：${h.style.cssText.slice(0, 60)}`);
ok(!/bottom/.test(h.style.cssText), '宿主不再使用底部定位');
ok(/flex-direction:column/.test(h.style.cssText), '宿主是竖排堆叠容器');

let st = stack();
ok(st.children.length === 1, `第一张卡：${st.children.length}`);

// ---------- 2. 时间标签 ----------
const card1 = st.children[0];
const time1 = card1.querySelector('[data-role="time"]');
ok(Boolean(time1), '卡片带时间元素');
ok(/^\d{2}:\d{2}:\d{2}$/.test(time1.textContent), `时间是时分秒：${time1.textContent}`);
const head = card1.children[0];
ok(head.children.indexOf(time1) > 0 && head.children.indexOf(time1) < head.children.length - 1,
  '时间在标题和关闭按钮之间（视觉上的右上角）');

// ---------- 3. 第二条不同内容 → 堆叠，新的在上 ----------
push({ phone: '+8613800000002', message: '验证码 222222', at: Date.now() + 1000 });
st = stack();
ok(st.children.length === 2, `两张卡并存：${st.children.length}`);
ok(st.children[0].querySelector('[data-role="num"]').textContent === '+8613800000002',
  '最新的排在最上面');
ok(st.children[1].querySelector('[data-role="num"]').textContent === '+8613800000001',
  '旧的排下面');

// ---------- 4. 重复内容不叠卡，只刷新时间 ----------
push({ phone: '+8613800000002', message: '验证码 222222', at: Date.now() + 5000 });
st = stack();
ok(st.children.length === 2, `重复内容不新增卡：${st.children.length}`);

// ---------- 5. 超过 3 条，最旧的让位 ----------
push({ phone: '+8613800000003', message: '验证码 333333', at: Date.now() + 2000 });
push({ phone: '+8613800000004', message: '验证码 444444', at: Date.now() + 3000 });
st = stack();
ok(st.children.length === 3, `最多保留 3 条：${st.children.length}`);
const nums = st.children.map(c => c.querySelector('[data-role="num"]').textContent);
ok(nums[0] === '+8613800000004', `最上面是最新：${nums[0]}`);
ok(!nums.includes('+8613800000001'), '最早那条被挤掉');

// ---------- 6. 清空 ----------
clear();
ok(host() === null, 'dpv-clear 后宿主被移除');

// ---------- 7. 清空后还能重新弹 ----------
push({ phone: '+8613800000009', message: '验证码 999999', at: Date.now() });
ok(stack() && stack().children.length === 1, '清空后新捕获能重新显示');

// ---------- 8. 跨天时间带日期 ----------
const yesterday = Date.now() - 26 * 3600 * 1000;
push({ phone: '+8613800000010', message: '验证码 101010', at: yesterday });
const t2 = stack().children[0].querySelector('[data-role="time"]');
ok(/\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(t2.textContent), `跨天带日期：${t2.textContent}`);

globalThis.setTimeout = realSetTimeout;
process.exit(0);
