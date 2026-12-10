// fetch-hook.js 行为测试：在 vm 里造一个最小浏览器环境，跑真实的 fetch-hook.js 代码，
// 验证它确实包装了 fetch / XMLHttpRequest，并且只放行目标 URL。

import vm from 'node:vm';
import fs from 'node:fs';

const SRC = fs.readFileSync(new URL('../src/content/fetch-hook.js', import.meta.url), 'utf8');

let pass = 0;
let fail = 0;
function ok(cond, label) {
  if (cond) { pass++; console.log('PASS  ' + label); }
  else { fail++; console.log('FAIL  ' + label); }
}

const PAGE = 'https://accounts.google.com/devicephoneverification/consent?hl=zh-CN';
const TARGET = 'https://accounts.google.com/devicephoneverification/_/DevicePhoneVerificationUi/data/batchexecute?rpcids=MTflnb&rt=c';
const OTHER_RPC = 'https://accounts.google.com/devicephoneverification/_/DevicePhoneVerificationUi/data/batchexecute?rpcids=YDtwf&rt=c';
const OFF_TARGET = 'https://accounts.google.com/OAuthLogout?rpcids=MTflnb';

const BODY = `)]}'

164
[["wrb.fr","MTflnb","[\\"+32460252261\\",\\"原样发送此消息。(RbAe0Btaqg24)\\"]",null,null,null,"generic"]]
`;

function makeEnv() {
  const messages = [];

  class FakeXHR {
    constructor() {
      this.responseType = '';
      this.responseText = '';
      this.status = 200;
      this.__l = {};
      this.__sent = null;
    }
    open(_m, u) { this.__openedUrl = u; }
    setRequestHeader(_n, _v) { /* 由 hook 记录 */ }
    addEventListener(t, fn) { (this.__l[t] = this.__l[t] || []).push(fn); }
    send(body) { this.__sent = body; }
    fire(type) { (this.__l[type] || []).forEach(f => f.call(this)); }
  }

  const sandbox = {
    console,
    setTimeout,
    URL,
    Headers,
    TextDecoder,
    // 原始 fetch：返回一个可 clone 的响应
    fetch: async (url) => ({
      status: 200,
      clone: () => ({ text: async () => BODY })
    }),
    XMLHttpRequest: FakeXHR,
    location: { href: PAGE },
    postMessage: (m) => messages.push(m),
    addEventListener: () => {}
  };
  sandbox.window = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox);

  return { sandbox, messages, FakeXHR };
}

const tick = () => new Promise(r => setTimeout(r, 0));

// ---------- 1. fetch 命中 ----------
{
  const { sandbox, messages } = makeEnv();
  await sandbox.fetch(TARGET, { method: 'POST', body: 'f.req=abc', headers: { 'x-same-domain': '1' } });
  await tick(); await tick();
  const hit = messages.find(m => m.kind === 'fetch');
  ok(Boolean(hit), 'fetch 被 hook 到并发出消息');
  ok(hit && hit.rpcids === 'MTflnb', 'fetch 消息带上 rpcids=MTflnb');
  ok(hit && hit.requestBody === 'f.req=abc', 'fetch 请求体被保留');
  ok(hit && hit.responseBody === BODY, 'fetch 响应体被完整保留');
  ok(hit && hit.headers['x-same-domain'] === '1', 'fetch 请求头被收集');
  ok(hit && hit.status === 200, 'fetch 状态码被记录');
  ok(messages.some(m => m.kind === 'ready'), 'hook 启动即广播 ready');

  // 原 fetch 的返回值没被破坏
  const res = await sandbox.fetch(TARGET, { method: 'POST', body: 'f.req=abc' });
  ok(res && res.status === 200 && typeof res.clone === 'function', '包装后仍返回原始 Response');
}

// ---------- 2. fetch 非目标 URL 不打扰 ----------
{
  const { sandbox, messages } = makeEnv();
  messages.length = 0;
  await sandbox.fetch(OFF_TARGET, { method: 'POST', body: 'x' });
  await tick(); await tick();
  ok(messages.filter(m => m.kind === 'fetch').length === 0, '非目标路径不发消息');
}

// ---------- 3. XHR 命中 ----------
{
  const { sandbox, messages, FakeXHR } = makeEnv();
  messages.length = 0;
  const xhr = new FakeXHR();
  const proto = Object.getPrototypeOf(xhr);

  // 通过包装后的 prototype 走一遍
  xhr.open('POST', TARGET);
  xhr.setRequestHeader('x-same-domain', '1');
  xhr.send('f.req=xyz');
  xhr.responseText = BODY;
  xhr.fire('load');
  await tick();

  const hit = messages.find(m => m.kind === 'xhr');
  ok(Boolean(hit), 'XHR 被 hook 到并发出消息');
  ok(hit && hit.rpcids === 'MTflnb', 'XHR 消息带上 rpcids');
  ok(hit && hit.requestBody === 'f.req=xyz', 'XHR 请求体被保留');
  ok(hit && hit.responseBody === BODY, 'XHR 响应体被完整保留');
}

// ---------- 4. XHR 非目标不打扰 ----------
{
  const { sandbox, messages, FakeXHR } = makeEnv();
  messages.length = 0;
  const xhr = new FakeXHR();
  xhr.open('POST', OTHER_RPC.replace('devicephoneverification', 'other'));
  xhr.send('a');
  xhr.responseText = BODY;
  xhr.fire('load');
  await tick();
  ok(messages.filter(m => m.kind === 'xhr').length === 0, 'XHR 非目标路径不发消息');
}

// ---------- 5. 重复加载不重复包装 ----------
{
  const { sandbox, messages } = makeEnv();
  const before = sandbox.fetch;
  vm.runInContext(SRC, sandbox);          // 第二次执行
  ok(sandbox.fetch === before, '重复执行 fetch-hook.js 不会二次包装 fetch');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
