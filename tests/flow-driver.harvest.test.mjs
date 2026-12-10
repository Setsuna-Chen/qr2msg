// 阶段一 ticker 的行为测试（假时钟 + 最小 DOM）
//
// 为什么单独建一个套件：v2.8.8 之前的 harvestLink 是 for(i<600) 的有限循环，
// 跑满约 11.9 分钟就退出，靠 evaluate 重启；而重启后 found 被重置，freshToken
// 恒为空 —— 表现就是「过了很久点重试，有新链接但卡片不弹」。
// 这个套件用可控时钟把「重启」精确复现出来，防止回归。

import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CODE = fs.readFileSync(path.join(__dirname, '..', 'src', 'content', 'flow-driver.js'), 'utf8');

let pass = 0;
let fail = 0;
function ok(cond, label) {
  if (cond) { pass += 1; console.log('PASS', label); }
  else { fail += 1; console.log('FAIL', label); }
}

const INITIAL = 'https://accounts.google.com/lifecycle/steps/signup/crossflowverification/initial';
const OTHER = 'https://accounts.google.com/lifecycle/steps/signup/other';

// ---------------------------------------------------------------------------
// 沙箱：假时钟 + 可控 DOM
// ---------------------------------------------------------------------------
function boot({ send, html = '' } = {}) {
  let now = 0;
  let seq = 0;
  const timers = new Map();

  const fakeSetTimeout = (fn, ms) => {
    const id = ++seq;
    timers.set(id, { at: now + (ms || 0), fn, every: 0 });
    return id;
  };
  const fakeSetInterval = (fn, ms) => {
    const id = ++seq;
    timers.set(id, { at: now + (ms || 1), fn, every: ms || 1 });
    return id;
  };
  const fakeClear = (id) => { timers.delete(id); };

  const flush = async () => {
    for (let i = 0; i < 30; i++) await Promise.resolve();
  };

  // 推进时钟：按到期顺序执行回调，每次执行后让 await 链推进
  const advance = async (ms) => {
    const target = now + ms;
    for (;;) {
      let pickId = null;
      let pick = null;
      for (const [id, t] of timers) {
        if (t.at > target) continue;
        if (!pick || t.at < pick.at) { pick = t; pickId = id; }
      }
      if (!pick) break;
      now = pick.at;
      if (pick.every) pick.at = now + pick.every;
      else timers.delete(pickId);
      try { pick.fn(); } catch { /* 沙箱里 DOM 桩不全，忽略 */ }
      await flush();
    }
    now = target;
    await flush();
  };

  const page = { html, url: INITIAL };
  const sent = [];

  const doc = {
    get documentElement() { return { outerHTML: page.html }; },
    get scripts() { return []; },
    body: null,
    querySelectorAll: () => [],
    createElement: () => { throw new Error('no dom in sandbox'); },
    addEventListener: () => {}
  };

  const sandbox = {
    console,
    URL,
    Date,
    Promise,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClear,
    setInterval: fakeSetInterval,
    clearInterval: fakeClear,
    MutationObserver: class { observe() {} disconnect() {} },
    performance: { getEntriesByType: () => [] },
    document: doc,
    location: {
      get href() { return page.url; },
      set href(v) { page.url = v; }
    },
    chrome: {
      runtime: {
        id: 'test-extension',
        sendMessage(msg) {
          sent.push(msg);
          return send ? send(msg, sent) : Promise.resolve({ ok: true, needConfirm: true, token: 'T' });
        },
        onMessage: { addListener() {} }
      }
    }
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;
  sandbox.globalThis = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(CODE, sandbox, { filename: 'flow-driver.js' });

  return {
    page, sent, advance, flush,
    setHtml: (h) => { page.html = h; },
    setUrl: (u) => { page.url = u; },
    links: () => sent.filter(m => m.type === 'lifecycleLink'),
    breakRuntime: () => { sandbox.chrome.runtime.id = undefined; }
  };
}

const htmlWith = (...tokens) =>
  `<html><body>${tokens.map(t => `<a href="https://g.co/verify/${t}">x</a>`).join('')}</body></html>`;

// ---------------------------------------------------------------------------
// 1. 首次扫描：上报但不带 freshToken（此时还没有「上一次」可比）
// ---------------------------------------------------------------------------
{
  const t = boot({ html: htmlWith('TOKOLD1') });
  await t.advance(0);

  const first = t.links()[0];
  ok(Boolean(first), '首次扫描会上报 lifecycleLink');
  ok(first && first.freshToken === '', '首次上报不带 freshToken');
  ok(first && first.retry === false, '首次上报 retry=false');
  ok(first && first.tokens.includes('TOKOLD1'), `首次上报带 token：${first && first.tokens}`);
}

// ---------------------------------------------------------------------------
// 2. 同页「重试」出新 token → freshToken 必须是新的那个
// ---------------------------------------------------------------------------
{
  const t = boot({ html: htmlWith('TOKOLD1') });
  await t.advance(0);

  t.setHtml(htmlWith('TOKOLD1', 'TOKNEW2'));
  await t.advance(400);

  const list = t.links();
  ok(list.length === 2, `重试后追加了一次上报（共 ${list.length} 次）`);
  ok(list[1] && list[1].freshToken === 'TOKNEW2', `重试上报的 freshToken：${list[1] && list[1].freshToken}`);
  ok(list[1] && list[1].retry === true, '重试上报 retry=true');
}

// ---------------------------------------------------------------------------
// 3. 关键回归：ticker 重启后仍能正确算出 freshToken
//    （旧实现 found 是局部变量，重启后恒为 ''，新链接送不出去）
// ---------------------------------------------------------------------------
{
  const t = boot({ html: htmlWith('TOKOLD1') });
  await t.advance(0);
  t.setHtml(htmlWith('TOKOLD1', 'TOKNEW2'));
  await t.advance(400);

  // 模拟「离开阶段一页面，再回来」—— 这正是 ticker 被 stop 再 start 的路径
  t.setUrl(OTHER);
  await t.advance(400);
  t.setUrl(INITIAL);
  t.setHtml(htmlWith('TOKOLD1', 'TOKNEW2', 'TOKNEW3'));
  await t.advance(400);

  const last = t.links().at(-1);
  ok(last && last.freshToken === 'TOKNEW3',
    `重启后 freshToken 仍指向新 token：${last && last.freshToken}`);
  ok(last && last.retry === true, '重启后 retry 仍为 true');
}

// ---------------------------------------------------------------------------
// 4. 发送通道失败不能被当成「已上报」
//    （旧实现连败 3 次就把签名标记为已发，之后永远跳过）
// ---------------------------------------------------------------------------
{
  let mode = 'down';
  const t = boot({
    html: htmlWith('TOKDOWN'),
    send: () => (mode === 'down' ? Promise.resolve(null) : Promise.resolve({ ok: true, needConfirm: true, token: 'TOKDOWN' }))
  });

  await t.advance(0);
  const n1 = t.links().length;
  await t.advance(4000);
  const n2 = t.links().length;
  ok(n2 > n1, `通道失败后会重试（${n1} → ${n2}）`);

  // 通道恢复后，同一份内容必须还能上报成功
  mode = 'up';
  const before = t.links().length;
  await t.advance(20000);
  const after = t.links().length;
  ok(after > before, `通道恢复后同一内容仍会上报（${before} → ${after}）`);
  ok(t.links().at(-1).freshToken !== undefined, '恢复后的上报报文结构完整');
}

// ---------------------------------------------------------------------------
// 5. 扩展重载（孤儿脚本）：识别出来并停止，不再空转
// ---------------------------------------------------------------------------
{
  const t = boot({ html: htmlWith('TOKORPHAN') });
  await t.advance(0);

  t.breakRuntime();
  t.setHtml(htmlWith('TOKORPHAN', 'TOKLATER'));
  await t.advance(2000);
  const n1 = t.links().length;

  await t.advance(60000);
  const n2 = t.links().length;
  ok(n2 === n1, `孤儿状态下不再发送（${n1} → ${n2}）`);
}

// ---------------------------------------------------------------------------
// 6. 内容没变时不重复打扰后台
// ---------------------------------------------------------------------------
{
  const t = boot({ html: htmlWith('TOKSAME') });
  await t.advance(0);
  const n1 = t.links().length;
  await t.advance(30000);
  const n2 = t.links().length;
  ok(n1 === 1 && n2 === 1, `同一内容 30 秒内只上报一次（${n2} 次）`);
}

// ---------------------------------------------------------------------------
// 7. 长时间静默后 ticker 仍在（不再有 600 拍上限）
// ---------------------------------------------------------------------------
{
  const t = boot({ html: htmlWith('TOKLONG1') });
  await t.advance(0);

  // 空转到 20 分钟（旧实现 11.9 分钟就退出）
  await t.advance(20 * 60 * 1000);

  t.setHtml(htmlWith('TOKLONG1', 'TOKLONG2'));
  await t.advance(1500);

  const last = t.links().at(-1);
  ok(last && last.freshToken === 'TOKLONG2',
    `20 分钟后仍能抓到新链接：${last && last.freshToken}`);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
