import { buildCurl, extractMeta } from '../src/lib/curl-export.js';
import { parseXssi, extractSms, isPhoneLike } from '../src/lib/xssi-codec.js';

const ok = (cond, label) => console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}`);

// ---------- 1. curl 还原 ----------
const url = 'https://accounts.google.com/devicephoneverification/_/DevicePhoneVerificationUi/data/batchexecute?rpcids=MTflnb&source-path=%2Fdevicephoneverification%2Fconsent&f.sid=1208259872465058794&bl=boq_identityfrontendauthuiserver_20261206.08_p0&hl=zh-CN&_reqid=351821&rt=c';
const postData = 'f.req=%5B%5B%5B%22MTflnb%22%2C%22%5B%5C%22790367e6-c4fa-418e-abe3-fa9c56379020%5C%22%2C%5C%22zh-CN%5C%22%2C%5C%22S1075528913%3A1796882605074299%5C%22%2C%5C%22v2%5C%22%2C%5C%22CN%5C%22%2C10%5D%22%2Cnull%2C%22generic%22%5D%5D%5D&at=AHfVCRdohMTUbN1ojUQZ-gzDgavI%3A1796883820731&';
const headers = {
  'accept': '*/*',
  'cookie': "SEARCH_SAMESITE=CgQIvaIB; OTZ=8909643_24_24__24_",
  'content-type': 'application/x-www-form-urlencoded;charset=utf-8',
  'x-goog-ext-391502476-jspb': '["S1075528913:1796882605074299"]',
  'content-length': '318',
  ':authority': 'accounts.google.com'
};

const curl = buildCurl({ url, method: 'POST', headers }, postData);
ok(curl.includes("curl --url '" + url + "'"), 'curl 起手行正确');
ok(curl.includes("-b 'SEARCH_SAMESITE"), 'Cookie 转为 -b');
ok(!curl.includes('content-length'), '省略 content-length');
ok(!curl.includes(':authority'), '省略伪首部');
ok(curl.includes("--data-raw '" + postData + "'"), '表单体完整保留');

const meta = extractMeta(url, postData);
ok(meta.rpcId === 'MTflnb', 'rpcId = MTflnb');
ok(meta.dsh === 'S1075528913:1796882605074299', 'dsh 抽取正确');
ok(meta.atTime === '2026/12/10 14:23:40', 'at 时间戳还原: ' + meta.atTime);

// ---------- 2. XSSI 解析：前缀数字正确 ----------
const chunkA = String.raw`[["wrb.fr","MTflnb","[\"+32460252261\",\"原样发送此消息。(RbAe0Btaqg24)\"]",null,null,null,"generic"],["di",966],["af.httprm",966,"5889620684955725908",13]]`;
const chunkB = String.raw`[["e",4,null,null,202]]`;
const good = `)]}'\n\n${Buffer.byteLength(chunkA, 'utf8')}\n${chunkA}\n${Buffer.byteLength(chunkB, 'utf8')}\n${chunkB}\n`;

let chunks = parseXssi(good);
ok(chunks.length === 2, '严格模式解析出 2 段，实际 ' + chunks.length);

// ---------- 3. XSSI 解析：前缀数字不正确（模拟手抄误差 150 / 25）----------
const bad = `)]}'\n\n150\n${chunkA}\n25\n${chunkB}\n`;
chunks = parseXssi(bad);
ok(chunks.length === 2, '兜底模式解析出 2 段，实际 ' + chunks.length);

// ---------- 4. 短信内容抽取 ----------
const sms = extractSms(bad, 'MTflnb');
ok(sms.ok === true, 'sms.ok = true');
ok(sms.phone === '+32460252261', '目标号码: ' + sms.phone);
ok(sms.message === '原样发送此消息。(RbAe0Btaqg24)', '短信正文: ' + sms.message);
ok(sms.httprm === '5889620684955725908', 'httprm 令牌: ' + sms.httprm);

// ---------- 5. 非目标 rpc 不应误报 ----------
ok(extractSms(good, 'XXXXXX').ok === false, 'rpc 不匹配时不误判');

// ---------- 6. 号码形态校验 ----------
ok(isPhoneLike('+32460252261') === true, '带 + 的国际号码可识别');
ok(isPhoneLike('+32 460 252 261') === true, '带空格的号码可识别');
ok(isPhoneLike('consent') === false, 'consent 不是号码');
ok(isPhoneLike('CN') === false, 'CN 不是号码');
ok(isPhoneLike('790367e6-c4fa') === false, 'uuid 不是号码');
ok(isPhoneLike('12345') === false, '过短不是号码');

// ---------- 7. MypxBd 那类载荷不该被当成短信 ----------
// 真实情况：payload 是 ["consent"]（流程标记），旧逻辑会把它显示成「短信下发目标 consent」
const chunkM = String.raw`[["wrb.fr","MypxBd","[\"consent\"]",null,null,null,"generic"],["di",966],["af.httprm",966,"4054857262021357058",13]]`;
const manyBad = `)]}'\n\n${Buffer.byteLength(chunkM, 'utf8')}\n${chunkM}\n`;
const smsM = extractSms(manyBad, 'MypxBd');
ok(smsM.ok === false, 'consent 载荷判为“非短信”');
ok(smsM.phone === '', '不会把 consent 当号码: ' + JSON.stringify(smsM.phone));
ok(Boolean(smsM.reason), '给出中文原因: ' + smsM.reason);
