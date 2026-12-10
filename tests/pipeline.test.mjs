// 用 mock 的 chrome API 加载真实的 service-worker.js，验证整条入库链路：
// 只认 MTflnb、只留带号码的响应、内容去重、诊断计数。
// 目的是不再出现“单测通过但真实链路不生效”的情况。

const ok = (cond, label) => console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}`);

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
const badge = { text: '' };

globalThis.chrome = {
  storage: { local: memoryArea(), session: memoryArea() },
  runtime: {
    onMessage: { addListener(fn) { listeners.push(fn); } },
    lastError: null
  },
  tabs: {
    query: async () => [],                              // 没有打开的验证页
    sendMessage: async () => { throw new Error('no receiver'); },
    onUpdated: { addListener() {} }
  },
  action: {
    setBadgeText: async ({ text }) => { badge.text = text; },
    setBadgeBackgroundColor: async () => {}
  },
  notifications: {
    create: async () => {},
    clear: async () => true,
    onButtonClicked: { addListener() {} },
    onClicked: { addListener() {} }
  },
  scripting: { executeScript: async () => {} }
};

await import('../src/background/service-worker.js');
await new Promise(r => setTimeout(r, 30));   // 等 ready 跑完

function call(msg, sender) {
  return new Promise((resolve) => {
    if (!listeners.length) return resolve({ error: 'no listener' });
    listeners[0](msg, sender || {}, resolve);
  });
}

function xssi(chunk) {
  return `)]}'\n\n${Buffer.byteLength(chunk, 'utf8')}\n${chunk}\n`;
}

// ---------- 真实样本 ----------
const chunkA = String.raw`[["wrb.fr","MTflnb","[\"+32460252261\",\"原样发送此消息。(RbAe0Btaqg24)\"]",null,null,null,"generic"],["di",966],["af.httprm",966,"5889620684955725908",13]]`;
const chunkB = String.raw`[["e",4,null,null,202]]`;
const bodyMT = `)]}'\n\n${Buffer.byteLength(chunkA, 'utf8')}\n${chunkA}\n${Buffer.byteLength(chunkB, 'utf8')}\n${chunkB}\n`;

// MypxBd：白名单外
const chunkM = String.raw`[["wrb.fr","MypxBd","[\"consent\"]",null,null,null,"generic"],["di",966],["af.httprm",966,"4054857262021357058",13]]`;
const bodyMyp = xssi(chunkM);

// 命中 MTflnb，但载荷里没有号码（还没准备好短信）——应计入「未解析」，不入库
const chunkX = String.raw`[["wrb.fr","MTflnb","[\"consent\"]",null,null,null,"generic"],["di",966]]`;
const bodyMiss = xssi(chunkX);

const urlMT = 'https://accounts.google.com/devicephoneverification/_/DevicePhoneVerificationUi/data/batchexecute?rpcids=MTflnb&source-path=%2Fdevicephoneverification%2Fconsent&f.sid=5594322241864725087&hl=zh-CN&_reqid=351821&rt=c';
const urlMyp = 'https://accounts.google.com/devicephoneverification/_/DevicePhoneVerificationUi/data/batchexecute?rpcids=MypxBd&rt=c';
const urlMiss = 'https://accounts.google.com/devicephoneverification/_/DevicePhoneVerificationUi/data/batchexecute?rpcids=MTflnb&rt=c';
const reqMT = 'f.req=%5B%5B%5B%22MTflnb%22%2C%22%5B%5C%22790367e6-c4fa-418e-abe3-fa9c56379020%5C%22%5D%22%2Cnull%2C%22generic%22%5D%5D%5D&at=AHfVCRdohMTUbN1ojUQZ-gzDgavI%3A1796883820731&';

const sender = { tab: { id: 7 } };

// ---------- 1. 开启 ----------
let res = await call({ type: 'setEnabled', value: true });
ok(res.enabled === true, '开关可开启');

// ---------- 2. 命中 MTflnb：入库 ----------
res = await call({ type: 'hookCapture', data: { url: urlMT, rpcids: 'MTflnb', requestBody: reqMT, responseBody: bodyMT, status: 200, at: Date.now() } }, sender);
ok(res.sms === true, 'MTflnb 解析出短信并入库');

// ---------- 3. 同一条再来一次（回放重复投递）：去重 ----------
res = await call({ type: 'hookCapture', data: { url: urlMT, rpcids: 'MTflnb', requestBody: reqMT, responseBody: bodyMT, status: 200, at: Date.now() }, replay: true }, sender);
ok(res.sms === false, '重复条目不再入库');

// ---------- 4. MypxBd：不是 MTflnb，直接忽略 ----------
res = await call({ type: 'hookCapture', data: { url: urlMyp, rpcids: 'MypxBd', requestBody: 'f.req=x', responseBody: bodyMyp, status: 200, at: Date.now() } }, sender);
ok(res.sms === false, 'MypxBd 不入库');

// ---------- 5. MTflnb 但没解析出号码：只计数，不入库 ----------
res = await call({ type: 'hookCapture', data: { url: urlMiss, rpcids: 'MTflnb', requestBody: 'f.req=y', responseBody: bodyMiss, status: 200, at: Date.now() } }, sender);
ok(res.sms === false, '空包不入库');

// ---------- 6. 查询状态 ----------
const st = await call({ type: 'getState' });
ok(st.captures.length === 1, `最终只留 1 条记录，实际 ${st.captures.length}`);
ok(st.captures[0].meta.rpcId === 'MTflnb', '记录 rpc 是 MTflnb');
ok(st.captures[0].sms.phone === '+32460252261', `号码 ${st.captures[0].sms.phone}`);
ok(st.captures[0].sms.message === '原样发送此消息。(RbAe0Btaqg24)', '正文正确');
ok(Boolean(st.captures[0].sig), '记录带内容指纹');
// 这次捕获没有经过阶段一（没抓到 g.co/verify 链接），不该凭空标注归属
ok(st.captures[0].verifyToken === '', `无阶段一链接时不标注 token：${st.captures[0].verifyToken}`);
ok(st.rpcId === 'MTflnb', `固定监听 ${st.rpcId}`);
ok(st.diag.seen === 4, `观测 4 次，实际 ${st.diag.seen}`);
ok(st.diag.matched === 3, `命中 3 次，实际 ${st.diag.matched}`);
ok(st.diag.ignored === 1, `忽略 1 次，实际 ${st.diag.ignored}`);
ok(st.diag.missed === 1, `未解析 1 条，实际 ${st.diag.missed}`);
ok(Boolean(st.diag.lastMiss), `未解析原因可见：${st.diag.lastMiss}`);
ok(st.diag.dupes === 1, `去重 1 次，实际 ${st.diag.dupes}`);
ok(st.diag.captured === 1, `入库 1 条，实际 ${st.diag.captured}`);
ok(badge.text === '1', `徽标显示 ${badge.text}`);

// ---------- 7. 清空 ----------
await call({ type: 'clear' });
const st2 = await call({ type: 'getState' });
ok(st2.captures.length === 0 && st2.diag.captured === 0, '清空生效');
ok(st2.diag.missed === 0 && st2.diag.dupes === 0, '计数一并清零');
