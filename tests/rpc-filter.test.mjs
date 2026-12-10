import { isWantedRpc, sigOf, sigOfRecord } from '../src/lib/rpc-filter.js';

const ok = (cond, label) => console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}`);

// ---------- 1. 命中判定（修复 MypxBd / YDtwf 误收的核心） ----------
ok(isWantedRpc(['MTflnb'], 'MTflnb') === true, '命中 MTflnb');
ok(isWantedRpc(['MTflnb'], 'MypxBd') === false, 'MypxBd 被拦下');
ok(isWantedRpc(['MTflnb'], 'YDtwf') === false, 'YDtwf 轮询被拦下');
ok(isWantedRpc(['MTflnb'], 'MTFLNB') === true, '大小写不敏感');
ok(isWantedRpc(['MTflnb'], '') === false, '没有 rpcids 也拦下');
ok(isWantedRpc(['*'], '随便什么') === true, '* 放行全部');
ok(isWantedRpc([], 'anything') === true, '空列表视为不过滤');

// ---------- 2. 内容指纹去重 ----------
const url = 'https://accounts.google.com/devicephoneverification/_/DevicePhoneVerificationUi/data/batchexecute?rpcids=MTflnb';
const req = 'f.req=%5B%5B%5B%22MTflnb%22...&at=AHfVCRdohMTUbN1ojUQZ-gzDgavI%3A1796883820731&';
const res = ')]}\'\n\n164\n[["wrb.fr","MTflnb","[\\"+32460252261\\",\\"原样发送此消息。(RbAe0Btaqg24)\\"]"]]';

const a = sigOf(url, req, res);
const b = sigOf(url, req, res);
ok(a === b, '同一条请求指纹一致');
ok(a !== sigOf(url, req, res + 'x'), '响应体变了指纹就不同');
ok(a !== sigOf(url, req + 'x', res), '请求体变了指纹就不同');
ok(sigOf('', '', '') === sigOf('', '', ''), '空输入不抛错');

const rec = { url, postData: req, bodyPreview: res, sig: a };
ok(sigOfRecord(rec) === a, '记录优先用已存指纹');
const legacy = { url, postData: req, bodyPreview: res };
ok(sigOfRecord(legacy) === a, '老记录按字段现算，能对上');
ok(sigOfRecord(null) === '', 'null 记录不抛错');
