// 端到端链路测试：fetch-hook.js 产出的数据结构 → extractMeta → buildCurl → extractSms
// 验证新方案从头到尾能拿到「收信人号码 + 短信正文」。

import { extractMeta, buildCurl } from '../src/lib/curl-export.js';
import { extractSms } from '../src/lib/xssi-codec.js';

let pass = 0;
let fail = 0;
function ok(cond, label, extra) {
  if (cond) { pass++; console.log('PASS  ' + label); }
  else { fail++; console.log('FAIL  ' + label + (extra ? '  → ' + extra : '')); }
}

const URL_ = 'https://accounts.google.com/devicephoneverification/_/DevicePhoneVerificationUi/data/batchexecute'
  + '?rpcids=MTflnb&source-path=%2Fdevicephoneverification%2Fconsent'
  + '&f.sid=1208259872465058794&hl=zh-CN&_reqid=351821&rt=c';

const REQ = 'f.req=%5B%5B%5B%22MTflnb%22%2C%22%5B%5C%22790367e6-c4fa-418e-abe3-fa9c56379020%5C%22%2C%5C%22zh-CN%5C%22%2C%5C%22S1075528913%3A1796882605074299%5C%22%2C%5C%22v2%5C%22%2C%5C%22CN%5C%22%2C10%5D%22%2Cnull%2C%22generic%22%5D%5D%5D'
  + '&at=AHfVCRdohMTUbN1ojUQZ-gzDgavI%3A1796883820731&';

const RES = `)]}'

164
[["wrb.fr","MTflnb","[\\"+32460252261\\",\\"原样发送此消息。(RbAe0Btaqg24)\\"]",null,null,null,"generic"],["di",966],["af.httprm",966,"5889620684955725908",13]]
`;

// fetch-hook.js 实际发出的消息形状
const msg = {
  __dpv: '__dpv_hook',
  kind: 'xhr',
  url: URL_,
  rpcids: 'MTflnb',
  requestBody: REQ,
  responseBody: RES,
  headers: {
    'x-same-domain': '1',
    'x-goog-ext-391502476-jspb': '["S1075528913:1796882605074299"]'
  },
  status: 200,
  at: 1796883821531
};

const meta = extractMeta(msg.url, msg.requestBody);
const sms = extractSms(msg.responseBody, meta.rpcId);
const curl = buildCurl({ url: msg.url, method: 'POST', headers: msg.headers }, msg.requestBody);

ok(meta.rpcId === 'MTflnb', 'rpcId 解析', meta.rpcId);
ok(meta.dsh === 'S1075528913:1796882605074299', 'dsh 解析', meta.dsh);
ok(meta.fSid === '1208259872465058794', 'f.sid 解析', meta.fSid);
ok(meta.atTime === '2026/12/10 14:23:40', 'at 时间戳', meta.atTime);

ok(sms.ok === true, '短信解析成功', JSON.stringify(sms));
ok(sms.phone === '+32460252261', '收信人号码', sms.phone);
ok(sms.message === '原样发送此消息。(RbAe0Btaqg24)', '短信正文', sms.message);
ok(sms.httprm === '5889620684955725908', 'httprm 令牌', sms.httprm);

ok(curl.includes("curl --url '" + URL_ + "'"), 'curl 起手行');
ok(curl.includes("--data-raw '" + REQ + "'"), 'curl 请求体');
ok(curl.includes("-H 'x-same-domain: 1'"), 'curl 请求头');

// 无响应体时不应误判成功
const empty = extractSms('', 'MTflnb');
ok(empty.ok === false, '空响应不误判');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
