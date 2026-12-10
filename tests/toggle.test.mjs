// 回归测试：拨一次开关 ≠ 捕获一次。
// 现象是历史记录还在时，开关一开就会在页面里重新弹一次提示，
// 原因是 setEnabled(true) 里主动对已有记录补了一次 toast。
// 这里锁死：开启时只广播状态，绝不下发 dpv-capture；真新包才弹。

const ok = (cond, label) => console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}`);

function memoryArea(seed) {
  const data = { ...(seed || {}) };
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

const TAB_ID = 7;
const storedRec = {
  id: 'old-1',
  sig: 'sig-old',
  capturedAt: 1796883821531,
  replay: false,
  tabId: TAB_ID,
  url: 'https://accounts.google.com/devicephoneverification/_/DevicePhoneVerificationUi/data/batchexecute?rpcids=MTflnb&rt=c',
  httpStatus: 200,
  meta: { rpcId: 'MTflnb', dsh: 'S-1', atTime: '2026/12/10 14:23:40', fSid: '1' },
  sms: { ok: true, phone: '+32460252261', message: '原样发送此消息。(RbAe0Btaqg24)', httprm: '', reason: '' },
  bodyPreview: ''
};

const listeners = [];
const sent = [];          // 后台 → 页面 的所有消息

globalThis.chrome = {
  storage: { local: memoryArea({ captures: [storedRec] }), session: memoryArea() },
  runtime: { onMessage: { addListener(fn) { listeners.push(fn); } }, lastError: null },
  tabs: {
    query: async () => [{
      id: TAB_ID,
      url: 'https://accounts.google.com/devicephoneverification/consent?hl=zh-CN&flow=browser'
    }],
    sendMessage: async (tabId, msg) => {
      sent.push({ tabId, msg });
      if (msg && msg.type === 'dpv-state') return { ok: true, cached: 3 };
      return { ok: true };
    },
    onUpdated: { addListener() {} }
  },
  action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
  notifications: {
    create: async () => {},
    clear: async () => true,
    onButtonClicked: { addListener() {} },
    onClicked: { addListener() {} }
  },
  scripting: { executeScript: async () => {} }
};

await import('../src/background/service-worker.js');
await new Promise(r => setTimeout(r, 30));

function call(msg, sender) {
  return new Promise((resolve) => listeners[0](msg, sender || {}, resolve));
}

const countToast = () => sent.filter(s => s.msg && s.msg.type === 'dpv-capture').length;

// ---------- 1. 开启：只广播，不弹提示 ----------
let res = await call({ type: 'setEnabled', value: true });
ok(res.enabled === true, '开关可开启');
ok(countToast() === 0, `开启时不下发页面提示，实际 ${countToast()} 次`);
ok(sent.some(s => s.msg.type === 'dpv-state' && s.msg.enabled === true && s.msg.drain === true),
   '开启时向页面广播了 enabled + drain');

// ---------- 2. 真实新包：照常弹 ----------
const chunk = String.raw`[["wrb.fr","MTflnb","[\"+32460252055\",\"原样发送此消息。(9OLLWXMhrNaJ)\"]",null,null,null,"generic"]]`;
const body = `)]}'\n\n${Buffer.byteLength(chunk, 'utf8')}\n${chunk}\n`;
const url = 'https://accounts.google.com/devicephoneverification/_/DevicePhoneVerificationUi/data/batchexecute?rpcids=MTflnb&rt=c';

res = await call({ type: 'hookCapture', data: { url, rpcids: 'MTflnb', requestBody: 'f.req=z', responseBody: body, status: 200, at: Date.now() } }, { tab: { id: TAB_ID } });
ok(res.sms === true, '新包解析出短信');
ok(countToast() === 1, `新包弹 1 次提示，实际 ${countToast()} 次`);
ok(sent[sent.length - 1].msg.payload.phone === '+32460252055', '提示里是本次新号码');

// ---------- 3. 关闭：不弹、不再回放、记录与诊断一起归零 ----------
sent.length = 0;
res = await call({ type: 'setEnabled', value: false });
ok(countToast() === 0, '关闭时不下发提示');
ok(sent.some(s => s.msg.type === 'dpv-state' && s.msg.enabled === false), '关闭广播了开关状态');
ok(sent.some(s => s.msg.type === 'dpv-clear'), '关闭时让页面收起已弹的浮层');
ok(sent.every(s => s.msg.type === 'dpv-state' || s.msg.type === 'dpv-clear'), '关闭只做这两件事，不带捕获内容');

// 关闭即清空：下次打开是干净状态
const afterOff = await call({ type: 'getState' });
ok(afterOff.captures.length === 0, `关闭后记录已清空，剩 ${afterOff.captures.length} 条`);
ok(afterOff.diag.captured === 0 && afterOff.diag.seen === 0, '关闭后诊断计数已归零');
ok(afterOff.link === null, '关闭后阶段一链接已清空');
ok(afterOff.pending === null, '关闭后挂起的确认项已清空');
ok(sent.every(s => !s.msg.drain), '关闭时不回放缓存');
