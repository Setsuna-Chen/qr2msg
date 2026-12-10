// flow-driver 接管链路的单测：用 mock 的 chrome API 加载真实 service-worker.js
// 覆盖：阶段一抽链接 → 询问确认（是/否）→ 打开标签 → 防重复/防循环 → 阶段二点击裁决

const ok = (cond, label, extra) => console.log(
  `${cond ? 'PASS' : 'FAIL'}  ${label}${cond || !extra ? '' : '  → ' + extra}`
);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ---------- mock chrome ----------
function memoryArea() {
  const data = {};
  return {
    _data: data,
    async get(defaults) {
      if (typeof defaults === 'string') return { [defaults]: data[defaults] };
      const out = {};
      for (const k of Object.keys(defaults || {})) {
        out[k] = data[k] === undefined ? defaults[k] : data[k];
      }
      return out;
    },
    async set(patch) { Object.assign(data, patch); },
    async remove(key) {
      for (const k of (Array.isArray(key) ? key : [key])) delete data[k];
    }
  };
}

const listeners = [];
const created = [];          // tabs.create 的记录
const openTabs = [];         // tabs.query 看到的标签页
const notifs = [];           // notifications.create 的记录
const notifBtn = [];         // onButtonClicked 回调
const notifClick = [];       // onClicked 回调
const badge = { text: '', color: '' };
let nextTabId = 100;
let pushOk = false;          // 页面确认卡片是否送达

globalThis.chrome = {
  storage: { local: memoryArea(), session: memoryArea() },
  runtime: {
    onMessage: { addListener(fn) { listeners.push(fn); } },
    lastError: null
  },
  tabs: {
    async query() { return openTabs.slice(); },
    async create({ url }) {
      const tab = { id: nextTabId++, url };
      created.push(tab);
      openTabs.push(tab);
      return tab;
    },
    async sendMessage() {
      if (!pushOk) throw new Error('no receiver');
      return { ok: true };
    },
    onUpdated: { addListener() {} }
  },
  action: {
    setBadgeText: async ({ text }) => { badge.text = text; },
    setBadgeBackgroundColor: async ({ color }) => { badge.color = color; }
  },
  notifications: {
    create: async (id, opts) => { notifs.push({ id, opts }); return id; },
    clear: async () => true,
    onButtonClicked: { addListener(fn) { notifBtn.push(fn); } },
    onClicked: { addListener(fn) { notifClick.push(fn); } }
  },
  scripting: { executeScript: async () => {} }
};

// CDP 兜底点击的记录器
const dbg = { attached: [], detached: [], commands: [], failAttach: null };

globalThis.chrome.debugger = {
  async attach(target, ver) {
    if (dbg.failAttach) throw new Error(dbg.failAttach);
    dbg.attached.push({ tabId: target.tabId, ver });
  },
  async sendCommand(target, method, params) {
    dbg.commands.push({ tabId: target.tabId, method, params });
    return {};
  },
  async detach(target) { dbg.detached.push({ tabId: target.tabId }); }
};

globalThis.chrome.tabs.update = async (tabId, props) => ({ id: tabId, ...props });

await import('../src/background/service-worker.js');
await new Promise(r => setTimeout(r, 40));

function call(msg, sender) {
  return new Promise((resolve) => {
    if (!listeners.length) return resolve({ error: 'no listener' });
    listeners[0](msg, sender || { tab: { id: 7 } }, resolve);
  });
}

// ---------- 阶段一样本 ----------
const SCRIPT_DS1 = `AF_initDataCallback({key: 'ds:1', hash: 'h',
  data: [null,null,[null,"zh-CN"],null,null,null,null,["https:\\/\\/g.co\\/verify\\/qeJfaWaE"],null,[]],
  sideChannel: {}});`;

const linkMsg = (token, extra) => ({
  type: 'lifecycleLink',
  url: 'https://accounts.google.com/lifecycle/steps/signup/crossflowverification/initial',
  scripts: [{ cls: 'ds:1', text: SCRIPT_DS1.replace(/qeJfaWaE/g, token) }],
  tokens: [],
  ...extra
});

const advance = (best, url) => ({
  type: 'lifecyclePage',
  url: url || 'https://accounts.google.com/devicephoneverification/consent?hl=zh-CN&flow=browser',
  stage: 'advance',
  candidates: best ? [best] : [],
  best: best || null
});

// ---------- 0. 开启 ----------
let res = await call({ type: 'setEnabled', value: true });
ok(res.enabled === true, '开关可开启');

// ---------- 1. 当前标签页就是该链接 → 不重复开 ----------
res = await call(linkMsg('TOKSELF'), { tab: { id: 7, url: 'https://g.co/verify/TOKSELF' } });
ok(res.opened === false && res.reason === '当前标签页就是该链接', `当前页即链接：${res.reason}`);

// ---------- 2. 已有同 token 标签页 → 不重复开 ----------
openTabs.push({ id: 55, url: 'https://accounts.google.com/devicephoneverification/consent?t=TOKDUP' });
res = await call(linkMsg('TOKDUP'));
ok(res.opened === false && /已有标签页/.test(res.reason || ''), `已有标签页：${res.reason}`);

// ---------- 3. 默认询问模式：不直接开，弹确认 ----------
const beforeAsk = created.length;
pushOk = false;   // 页面卡片送不出去 → 应退到系统通知
res = await call(linkMsg('qeJfaWaE'));
ok(res.ok === true && res.needConfirm === true, '默认进入询问模式');
ok(res.opened === false && created.length === beforeAsk, '询问模式下不自动开标签');
ok(res.url === 'https://g.co/verify/qeJfaWaE', `回传待确认 URL：${res.url}`);
ok(res.token === 'qeJfaWaE', '回传 token');
ok(badge.text === '?', `徽标变成问号：${badge.text}`);
ok(notifs.length === 1 && notifs[0].id === 'dpv-confirm', '页面卡片失败时补发系统通知');
ok((notifs[0].opts.buttons || []).length === 2, '通知带两个按钮');
ok(notifs[0].opts.buttons[0].title.includes('是'), `按钮文案：${notifs[0].opts.buttons[0].title}`);

// ---------- 4. 挂起项写进存储，刷新后能找回 ----------
const st0 = await call({ type: 'lifecycleBoot', url: 'https://accounts.google.com/lifecycle/x' });
ok(st0.pending && st0.pending.token === 'qeJfaWaE', '启动上报会带回挂起项');
const local = await chrome.storage.local.get({ pendingConfirm: null });
ok(local.pendingConfirm && local.pendingConfirm.url, '挂起项已落盘');

// ---------- 5. 点「是」→ 打开 ----------
const beforeYes = created.length;
res = await call({ type: 'confirmOpen', accept: true });
ok(res.opened === true && created.length === beforeYes + 1, '选「是」后打开标签页');
ok(created[created.length - 1].url === 'https://g.co/verify/qeJfaWaE', '打开的是待确认 URL');
ok(badge.text !== '?', '确认后徽标恢复');

// ---------- 6. 重复确认不报错 ----------
res = await call({ type: 'confirmOpen', accept: true });
ok(res.ok === false && res.opened === false, `无挂起项时：${res.reason}`);

// ---------- 7. 点「否」→ 不打开，记录选择 ----------
res = await call(linkMsg('TokenNo99'));
ok(res.needConfirm === true, '新链接再次询问');
res = await call({ type: 'confirmOpen', accept: false });
ok(res.opened === false && res.reason === '用户取消', '选「否」不打开');
const stNo = await call({ type: 'getState' });
ok(stNo.diag.lastConfirm === '否', `记录选择：${stNo.diag.lastConfirm}`);
ok(stNo.pending === null, '取消后挂起项清空');

// ---------- 8. 页面卡片能送达时，不再发系统通知 ----------
pushOk = true;
const notifBefore = notifs.length;
res = await call(linkMsg('TokenPush7'));
ok(res.needConfirm === true, '卡片送达时同样进入询问');
ok(notifs.length === notifBefore, '卡片送达则不重复发通知');
await call({ type: 'confirmOpen', accept: false });
pushOk = false;

// ---------- 9. 自动模式：直接开 ----------
await call({ type: 'setPrefs', openMode: 'auto' });
await sleep(5200);   // 等过 OPEN_COOLDOWN，自动模式才不会被节流挡掉
res = await call(linkMsg('TokenAuto8'));
ok(res.opened === true && !res.needConfirm, '自动模式直接打开');
res = await call(linkMsg('TokenAuto8'));
ok(res.opened === false && /过快|已经打开过/.test(res.reason || ''), `自动模式去重：${res.reason}`);

// ---------- 10. 只记录模式 ----------
await call({ type: 'setPrefs', openMode: 'off' });
res = await call(linkMsg('TokenOff10'));
ok(res.opened === false && res.reason === '只记录，不跳转', `只记录模式：${res.reason}`);
await call({ type: 'setPrefs', openMode: 'ask' });

// ---------- 11. 空页面 ----------
res = await call({ type: 'lifecycleLink', scripts: [], tokens: [], url: 'x' });
ok(res.ok === false && Boolean(res.reason), `没有链接时给出原因：${res.reason}`);

// ---------- 12. 阶段二：高置信度按钮 → 准点 ----------
res = await call(advance({ text: '发送', score: 100 }));
ok(res.click === true, '高置信度「发送」准许点击');
res = await call(advance({ text: '发送', score: 100 }));
ok(res.click === false && /点过/.test(res.reason), `同页第二次：${res.reason}`);

// ---------- 13. 置信度不足 / 关闭自动点击 / 非阶段二 ----------
res = await call(advance({ text: '继续', score: 45 }, 'https://accounts.google.com/devicephoneverification/consent?x=2'));
ok(res.click === false && /置信度/.test(res.reason), `低置信度拒绝：${res.reason}`);

await call({ type: 'setPrefs', autoSend: false });
res = await call(advance({ text: '发送', score: 100 }, 'https://accounts.google.com/devicephoneverification/consent?x=3'));
ok(res.click === false && res.reason === '自动点击已关闭', `关掉后：${res.reason}`);
await call({ type: 'setPrefs', autoSend: true });

res = await call({ type: 'lifecyclePage', url: 'https://g.co/verify/x', stage: 'shortener', candidates: [], best: null });
ok(res.click === false, '短链落地页不点击');

// ---------- 14. 总开关关闭 → 不点、不问、并且归零 ----------
await call({ type: 'setEnabled', value: false });

// 关闭即清空（新行为）：记录、诊断、挂起项都不留。
// 必须在关闭后立刻查 —— 后面的 advance/linkMsg 会重新写诊断字段，
// 那是「关闭之后新发生的事」，不代表清空没生效。
const stOff = await call({ type: 'getState' });
ok(stOff.diag.linkSeen === 0 && stOff.diag.bootCount === 0, `关闭后诊断计数归零：linkSeen=${stOff.diag.linkSeen} boot=${stOff.diag.bootCount}`);
ok(stOff.link === null, '关闭后最近链接清空');
ok(stOff.pending === null, '关闭后挂起确认清空');

res = await call(advance({ text: '发送', score: 100 }, 'https://accounts.google.com/devicephoneverification/consent?x=4'));
ok(res.click === false && res.reason === '总开关未开启', `总开关关闭：${res.reason}`);
res = await call(linkMsg('TokenDisabled5'));
ok(res.ok === true && res.opened === false && res.reason === '总开关未开启', '关闭时不弹确认');

await call({ type: 'setEnabled', value: true });
// 归零后计数重新累计，这里补一条启动上报，用来验证回读链路仍然通
await call({
  type: 'lifecycleBoot',
  url: 'https://accounts.google.com/devicephoneverification/consent?x=4',
  hasDocEl: true,
  readyState: 'complete'
});

// ---------- 15. 通知按钮入口 ----------
res = await call(linkMsg('TokenNotif6'));
ok(res.needConfirm === true, '为通知按钮测试准备挂起项');
const beforeNotifClick = created.length;
if (notifBtn.length) notifBtn[0]('dpv-confirm', 0);
await new Promise(r => setTimeout(r, 20));
ok(created.length === beforeNotifClick + 1, '点通知上的「是」也能打开');
ok(created[created.length - 1].url === 'https://g.co/verify/TokenNotif6', '打开的是对应 URL');

// ---------- 16. 状态回读 ----------
const st = await call({ type: 'getState' });
ok(st.openMode === 'ask', `openMode 可回读：${st.openMode}`);
ok(st.link && st.link.token === 'TokenNotif6', `最近链接：${st.link && st.link.token}`);
ok(st.link.index === 7, `命中下标：${st.link && st.link.index}`);
ok(st.diag.bootCount >= 1, `脚本启动计数：${st.diag.bootCount}`);
ok(st.diag.linkSeen >= 1, `阶段一命中计数：${st.diag.linkSeen}`);

// ---------- 17. 手动打开 ----------
const c2 = created.length;
res = await call({ type: 'openVerify' });
ok(res.ok === true && created.length === c2 + 1, '手动打开沿用最近一次链接');

// ---------- 18. 清空后重开可再点 ----------
await call({ type: 'clear' });
await call({ type: 'setEnabled', value: true });
res = await call(advance({ text: '发送', score: 100 }, 'https://accounts.google.com/devicephoneverification/consent?x=9'));
ok(res.click === true, '清空并重开后允许再判一次点击');

// ---------- 19. 批准 ≠ 点成功（v2.8.2 修正的核心） ----------
// 上一版在批准那一刻就把 lastClick.ok 写成 true，于是点不动也报「已点击」
const CU1 = 'https://accounts.google.com/devicephoneverification/consent?x=20';
await call({ type: 'clear' });
await call({ type: 'setEnabled', value: true });

res = await call(advance({ text: '发送短信', score: 85 }, CU1));
ok(res.click === true, '高置信度按钮批准点击');

let s2 = await call({ type: 'getState' });
ok(s2.diag.lastClick && s2.diag.lastClick.stage === 'approved', '批准后状态标记为 approved');
ok(s2.diag.lastClick.ok === null, '批准时 ok 必须为 null（不能预设成功）');

// 页面回执：点了，但页面毫无反应
await call({
  type: 'lifecycleClick',
  url: CU1,
  label: '发送短信',
  ok: false,
  method: 'synthetic',
  effect: 'none',
  blocked: false,
  reason: '调试器已被占用（请先关掉 F12 面板）'
});
s2 = await call({ type: 'getState' });
ok(s2.diag.lastClick.ok === false, '无反应时 ok=false');
ok(s2.diag.lastClick.effect === 'none', `记录生效方式 none：${s2.diag.lastClick.effect}`);
ok(/调试器/.test(s2.diag.lastClick.reason || ''), `记录失败原因：${s2.diag.lastClick.reason}`);
ok(s2.diag.lastClick.stage === undefined, '真实回执覆盖掉 approved 标记');

// ---------- 20. 真实点击成功的回执 ----------
const CU2 = 'https://accounts.google.com/devicephoneverification/consent?x=21';
await call({ type: 'clear' });
await call(advance({ text: '发送', score: 100 }, CU2));
await call({
  type: 'lifecycleClick',
  url: CU2,
  label: '发送',
  ok: true,
  method: 'cdp',
  effect: 'request'
});
s2 = await call({ type: 'getState' });
ok(s2.diag.lastClick.ok === true && s2.diag.lastClick.method === 'cdp', '记录走的是真实鼠标路径');
ok(s2.diag.lastClick.effect === 'request', `记录生效方式 request：${s2.diag.lastClick.effect}`);

// ---------- 21. 被遮挡的回执 ----------
const CU3 = 'https://accounts.google.com/devicephoneverification/consent?x=22';
await call({ type: 'clear' });
await call(advance({ text: '发送', score: 100 }, CU3));
await call({
  type: 'lifecycleClick',
  url: CU3,
  label: '发送',
  ok: false,
  method: 'none',
  effect: 'none',
  blocked: true,
  hitText: '同意并继续',
  tag: 'div',
  jsaction: 'click:cOuCgd'
});
s2 = await call({ type: 'getState' });
ok(s2.diag.lastClick.blocked === true, '记录被遮挡');
ok(s2.diag.lastClick.hitText === '同意并继续', `记录实际点到的元素：${s2.diag.lastClick.hitText}`);
ok(s2.diag.lastClick.tag === 'div' && s2.diag.lastClick.jsaction === 'click:cOuCgd',
  `记录点击元素身份：${s2.diag.lastClick.tag} · ${s2.diag.lastClick.jsaction}`);

// ---------- 22. CDP 真实点击兜底 ----------
const base = { a: dbg.attached.length, c: dbg.commands.length, d: dbg.detached.length };

res = await call({ type: 'realClick', x: 120, y: 340 });
ok(res.ok === true, `真实点击返回成功：${JSON.stringify(res)}`);
ok(dbg.attached.length === base.a + 1, 'attach 了一次调试会话');
ok(dbg.attached[base.a].ver === '1.3', `协议版本：${dbg.attached[base.a].ver}`);

const seq = dbg.commands.slice(base.c).map(c => c.params.type);
ok(seq.join(',') === 'mouseMoved,mousePressed,mouseReleased', `鼠标事件序列：${seq.join(',')}`);

const pressed = dbg.commands.slice(base.c).find(c => c.params.type === 'mousePressed');
ok(pressed.params.x === 120 && pressed.params.y === 340, '坐标原样下发');
ok(pressed.params.button === 'left' && pressed.params.buttons === 1, '左键按下');

const released = dbg.commands.slice(base.c).find(c => c.params.type === 'mouseReleased');
ok(released.params.buttons === 0, '抬起时 buttons 归零');

ok(dbg.detached.length === base.d + 1, '用完立刻 detach，不留调试横幅');

// ---------- 23. 调试器被 F12 占用 ----------
dbg.failAttach = 'Another debugger is already attached to the tab with id: 7.';
res = await call({ type: 'realClick', x: 1, y: 2 });
ok(res.ok === false && /F12/.test(res.reason), `占用时给出可读原因：${res.reason}`);
ok(dbg.detached.length === base.d + 1, 'attach 失败时不去 detach 别人的会话');
dbg.failAttach = null;

// ---------- 24. 没有 debugger 接口 ----------
const savedDbg = globalThis.chrome.debugger;
delete globalThis.chrome.debugger;
res = await call({ type: 'realClick', x: 5, y: 6 });
ok(res.ok === false && /调试接口/.test(res.reason), `缺接口时降级说明：${res.reason}`);
globalThis.chrome.debugger = savedDbg;

// ---------- 25. 页面「重试」后新 token 优先 ----------
// 用户实测：点阶段一页面的「重试」会换一条新链接，但 URL 可能完全不变。
// 页面里旧的 AF 块不一定被移除，结构化解析会命中旧 token，所以页面侧算出
// 的「本次新出现的 token」必须能覆盖它。
await call({ type: 'clear' });
await call({ type: 'setEnabled', value: true });
await call({ type: 'setPrefs', openMode: 'off' });   // 只记录，方便直接看 token

res = await call(linkMsg('TokenFirst1'));
ok(res.ok === true && res.token === 'TokenFirst1', `首次结构化命中：${res.token}`);

// 重试：旧 AF 块还在，新 token 出现在别处
res = await call(linkMsg('TokenFirst1', {
  tokens: ['TokenSecond2', 'TokenFirst1'],
  freshToken: 'TokenSecond2',
  retry: true
}));
ok(res.token === 'TokenSecond2', `重试后采用新 token：${res.token}`);

let s3 = await call({ type: 'getState' });
ok(s3.link && s3.link.token === 'TokenSecond2', `状态里换成新 token：${s3.link && s3.link.token}`);
ok(s3.link.source === 'fresh', `诊断标记为重试新链接：${s3.link.source}`);

// 没有 freshToken 的重试：仍按结构化解析，不能改变原有行为
res = await call(linkMsg('TokenThird3', { tokens: ['TokenThird3'], retry: true }));
ok(res.token === 'TokenThird3', `无 freshToken 时仍走结构化：${res.token}`);

// 页面没有 AF 块，只有粗扫 token
res = await call({
  type: 'lifecycleLink',
  url: 'https://accounts.google.com/lifecycle/steps/signup/crossflowverification/initial',
  scripts: [],
  tokens: ['TokenScan4']
});
ok(res.ok === true && res.token === 'TokenScan4', `纯粗扫兜底：${res.token}`);

await call({ type: 'setPrefs', openMode: 'ask' });

// ---------- 26. 重试拿到新 token 时会再弹一次确认 ----------
await call({ type: 'clear' });
await call({ type: 'setEnabled', value: true });
pushOk = false;

res = await call(linkMsg('RetryA'));
ok(res.needConfirm === true, '首次命中弹出确认');

res = await call(linkMsg('RetryA', {
  tokens: ['RetryB', 'RetryA'],
  freshToken: 'RetryB',
  retry: true
}));
ok(res.needConfirm === true, '重试换到新 token 后再次请求确认');
ok(res.token === 'RetryB', `确认的是新链接：${res.token}`);

const st2 = await call({ type: 'getState' });
ok(st2.link && st2.link.token === 'RetryB',
  `状态里的链接同步为新 token：${st2.link && st2.link.token}`);
ok(st2.diag.linkSeen >= 2, `重试也计入阶段一命中：${st2.diag.linkSeen}`);

// ---------- 27. 捕获记录关联到本次流程的阶段一链接 ----------
// 完整走一遍：阶段一拿 token → 确认打开（新标签页）→ 从该标签页捕获。
// popup 列表用这个 token 代替序号，因为它属于那一次流程、不会位移。
await call({ type: 'clear' });
await call({ type: 'setEnabled', value: true });
await call({ type: 'setPrefs', openMode: 'ask' });

const beforeFlow = created.length;
await call(linkMsg('FlowTok9'));
res = await call({ type: 'confirmOpen', accept: true });
ok(res.opened === true && created.length === beforeFlow + 1, '流程：确认后打开标签页');
const flowTab = created[created.length - 1];

function smsBody(phone, text) {
  const chunk = `[["wrb.fr","MTflnb","[\\"${phone}\\",\\"${text}\\"]",null,null,null,"generic"],["di",966]]`;
  return `)]}'\n\n${Buffer.byteLength(chunk, 'utf8')}\n${chunk}\n`;
}

const urlCapture = 'https://accounts.google.com/devicephoneverification/_/DevicePhoneVerificationUi/data/batchexecute?rpcids=MTflnb&rt=c';
const captureFrom = (tabId, phone, text, req) => call({
  type: 'hookCapture',
  data: {
    url: urlCapture,
    rpcids: 'MTflnb',
    requestBody: req,
    responseBody: smsBody(phone, text),
    status: 200,
    at: Date.now()
  }
}, { tab: { id: tabId } });

await captureFrom(flowTab.id, '+8613900000009', '验证码 909090', 'f.req=flow1');
let stF = await call({ type: 'getState' });
let rec = stF.captures.find(c => c.sms && c.sms.phone === '+8613900000009');
ok(Boolean(rec), '流程内的短信已入库');
ok(rec.verifyToken === 'FlowTok9', `记录关联到本次 token：${rec.verifyToken}`);
ok(rec.verifyUrl === 'https://g.co/verify/FlowTok9', `记录带完整链接：${rec.verifyUrl}`);

// 同一次流程里再来一条（不同内容）→ 同一个 token
await captureFrom(flowTab.id, '+8613900000010', '验证码 101010', 'f.req=flow2');
stF = await call({ type: 'getState' });
const rec2 = stF.captures.find(c => c.sms && c.sms.phone === '+8613900000010');
ok(Boolean(rec2) && rec2.verifyToken === 'FlowTok9', '同一流程的多条记录共用一个 token');

// 从别的标签页捕获：标签页对不上，但链接是刚抓的，仍归到本次流程
// （用户可能手动复制链接另开了标签，这时不该标成「未关联」）
await captureFrom(7777, '+8613900000011', '验证码 111111', 'f.req=flow3');
stF = await call({ type: 'getState' });
const rec3 = stF.captures.find(c => c.sms && c.sms.phone === '+8613900000011');
ok(Boolean(rec3) && rec3.verifyToken === 'FlowTok9', '标签页对不上但链接刚抓，仍关联');

// 关闭开关 → 记录与 token 一起清空，重新打开不会继承上一轮的归属
await call({ type: 'setEnabled', value: false });
await call({ type: 'setEnabled', value: true });
stF = await call({ type: 'getState' });
ok(stF.captures.length === 0, `关闭后记录已清空：${stF.captures.length}`);
ok(stF.link === null, '关闭后不再保留旧 token');
