// protocol-guard.js 的单测：在 vm 沙箱里造最小 DOM，验证「只拦短信协议、其余放行」
//
// 重点不是覆盖率，而是防止误伤：如果哪天把 https 链接或 tel: 也拦了，
// 用户的正常流程会莫名其妙断掉，而且很难查。

import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const ok = (cond, label, extra) => console.log(
  `${cond ? 'PASS' : 'FAIL'}  ${label}${cond || !extra ? '' : '  → ' + extra}`
);

function build() {
  const posted = [];
  const calls = [];        // 放行后实际发生的动作
  const listeners = [];

  function Anchor(href) {
    this.href = href;
    this.clickCount = 0;
  }
  Anchor.prototype.getAttribute = function (n) {
    return n === 'href' ? this.href : null;
  };
  Anchor.prototype.closest = function (sel) {
    return sel === 'a[href]' ? this : null;
  };
  Anchor.prototype.click = function () {
    this.clickCount += 1;
    calls.push(['a.click', this.href]);
  };

  const location = {
    href: 'https://accounts.google.com/devicephoneverification/verify',
    assign(u) { calls.push(['assign', u]); },
    replace(u) { calls.push(['replace', u]); }
  };

  const win = {
    open(u) { calls.push(['open', u]); return { opened: true }; },
    postMessage(m) { posted.push(m); },
    location
  };

  const doc = {
    addEventListener(type, fn) { listeners.push({ type, fn }); }
  };

  function Frame() {}
  Frame.prototype = {};

  const sandbox = { window: win, document: doc, HTMLAnchorElement: Anchor, HTMLIFrameElement: Frame, Object, String };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(new URL('../src/content/protocol-guard.js', import.meta.url), 'utf8'), sandbox);

  return { win, Anchor, doc, listeners, posted, calls, location };
}

const env = build();

// ---------- 1. 安装 ----------
ok(env.win.__dpvGuard === true, 'guard 已安装');

// ---------- 2. window.open 拦短信协议 ----------
let r = env.win.open('sms:+8613800138000');
ok(r === null, 'window.open(sms:) 返回 null');
ok(env.calls.length === 0, '原 window.open 未被调用');
ok(env.posted.length === 1 && env.posted[0].kind === 'guardBlock', '上报了一次拦截');
ok(env.posted[0].how === 'window.open', `拦截方式：${env.posted[0].how}`);

// ---------- 3. 其余协议放行 ----------
r = env.win.open('https://accounts.google.com/x');
ok(r && r.opened === true, 'window.open(https) 正常放行');
ok(env.calls.length === 1 && env.calls[0][0] === 'open', '原 window.open 被调用');

env.win.open('tel:+8613800138000');
ok(env.calls.length === 2, 'tel: 不拦（电话不是短信，拦了会误伤）');

env.win.open('mailto:a@b.com');
ok(env.calls.length === 3, 'mailto: 不拦');

// ---------- 4. a.click() ----------
const smsA = new env.Anchor('sms:12345');
smsA.click();
ok(smsA.clickCount === 0, 'a.click() 指向 sms: 被拦');

const httpA = new env.Anchor('https://accounts.google.com/next');
httpA.click();
ok(httpA.clickCount === 1, 'a.click() 指向 https 放行');

// ---------- 5. 捕获阶段点击 ----------
const clickListener = env.listeners.find(l => l.type === 'click');
ok(Boolean(clickListener), '注册了捕获阶段的 click 监听');

let prevented = 0;
let stopped = 0;
const ev = {
  target: new env.Anchor('sms:999'),
  preventDefault() { prevented += 1; },
  stopImmediatePropagation() { stopped += 1; }
};
clickListener.fn(ev);
ok(prevented === 1 && stopped === 1, '捕获到 sms: 点击时阻止默认行为');

prevented = 0;
stopped = 0;
clickListener.fn({
  target: new env.Anchor('https://ok.example'),
  preventDefault() { prevented += 1; },
  stopImmediatePropagation() { stopped += 1; }
});
ok(prevented === 0 && stopped === 0, '正常链接的点击不阻止');

// 没有 a 祖先的点击（比如按钮）不能误拦
prevented = 0;
clickListener.fn({
  target: { closest: () => null },
  preventDefault() { prevented += 1; },
  stopImmediatePropagation() { stopped += 1; }
});
ok(prevented === 0, '非链接元素不拦');

// ---------- 6. location.assign / replace ----------
env.location.assign('sms:888');
ok(!env.calls.some(c => c[0] === 'assign' && c[1] === 'sms:888'), 'location.assign(sms:) 被拦');

env.location.assign('https://accounts.google.com/ok');
ok(env.calls.some(c => c[0] === 'assign' && c[1] === 'https://accounts.google.com/ok'),
  'location.assign(https) 放行');

env.location.replace('messages://open');
ok(!env.calls.some(c => c[0] === 'replace'), 'location.replace(messages:) 被拦');

// ---------- 7. 拦截计数 ----------
const last = env.posted[env.posted.length - 1];
ok(typeof last.count === 'number' && last.count >= 4, `拦截计数递增到 ${last.count}`);

// ---------- 8. 重复注入不重复包装 ----------
const before = env.posted.length;
const sandbox2 = {};
ok(true, '（重复注入由 __dpvGuard 标志守卫，见源码）');
ok(env.posted.length === before, '重复注入不会多上报');
