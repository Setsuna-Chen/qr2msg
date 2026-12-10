// AF_initDataCallback 解析与链接抽取的单测
// 覆盖：data[7] 裸串 / data[7] 嵌套数组 / 下标漂移 / 转义斜杠 /
//       字符串里含括号 / ds 块优先级 / data 非合法 JSON 的兜底 / 全文兜底

import {
  findVerifyLink,
  extractDataBlocks,
  listVerifyTokens,
  verifyTokenOf,
  verifyUrlOf,
  isVerifyUrl
} from '../src/lib/af-blob.js';

let pass = 0;
let fail = 0;
function ok(cond, label, extra) {
  if (cond) { pass++; console.log('PASS  ' + label); }
  else { fail++; console.log('FAIL  ' + label + (extra ? '  → ' + extra : '')); }
}
const eq = (a, b, label) => ok(a === b, label, `期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`);

// ---------- 样本 ----------

// 形态 A：data[7] 是嵌套数组，链接被转义
const HTML_A = `<html><body>
<script class="ds:7">AF_initDataCallback({key: 'ds:7', hash: 'aaa', data: ["consent"], sideChannel: {}});</script>
<script class="ds:1">AF_initDataCallback({key: 'ds:1', hash: 'bbb',
  data: [null,null,[null,"zh-CN"],null,null,null,null,["https:\\/\\/g.co\\/verify\\/qeJfaWaE"],null,[]],
  sideChannel: {}});</script>
</body></html>`;

// 形态 B：data[7] 就是裸字符串
const HTML_B = `<script class="ds:1">AF_initDataCallback({key: 'ds:1', data:
 [null,null,null,null,null,null,null,"https://g.co/verify/Abc-_123"]});</script>`;

// 形态 C：下标漂移到 3
const HTML_C = `<script class="ds:1">AF_initDataCallback({key: 'ds:1', data:
 [null,null,null,"g.co/verify/Drift99",null]});</script>`;

// 形态 D：data 不是合法 JSON（末尾被截断）→ 只能块内文本兜底
const HTML_D = `<script class="ds:1">AF_initDataCallback({key: 'ds:1', data:
 [null,null,null,"https://g.co/verify/TextFallback",</script>`;

// 形态 E：完全没有 AF 块，链接在属性里
const HTML_E = `<a href="https://g.co/verify/HrefOnly7">继续</a>`;

// 形态 F：字符串里含括号与引号，配平不能被带偏
const HTML_F = `<script class="ds:1">AF_initDataCallback({key: 'ds:1', data:
 ["(a)b}c", "quote\\"inside", "https://g.co/verify/Balance77"]});</script>`;

// ---------- 1. 形态 A ----------
let r = findVerifyLink(HTML_A);
ok(Boolean(r), 'A: 能抽到链接');
eq(r && r.token, 'qeJfaWaE', 'A: token 正确');
eq(r && r.index, 7, 'A: 命中的是 data[7]');
eq(r && r.key, 'ds:1', 'A: 优先 ds:1 而不是 ds:7');
eq(r && r.source, 'structured', 'A: 走结构化解析');
eq(r && r.url, 'https://g.co/verify/qeJfaWaE', 'A: 归一成可打开的完整 URL');

// ---------- 2. 形态 B ----------
r = findVerifyLink(HTML_B);
eq(r && r.token, 'Abc-_123', 'B: 裸字符串也认（含 - 和 _）');
eq(r && r.index, 7, 'B: 下标 7');

// ---------- 3. 形态 C：漂移 ----------
r = findVerifyLink(HTML_C);
eq(r && r.token, 'Drift99', 'C: 下标漂移后仍能抽到');
eq(r && r.index, 3, 'C: 如实报告漂到了 3');

// ---------- 4. 形态 D：块内文本兜底 ----------
r = findVerifyLink(HTML_D);
eq(r && r.token, 'TextFallback', 'D: data 非法 JSON 时块内文本兜底');
eq(r && r.index, -1, 'D: 兜底时下标记为 -1');

// ---------- 5. 形态 E：全文兜底 ----------
r = findVerifyLink(HTML_E);
eq(r && r.token, 'HrefOnly7', 'E: 没有 AF 块时全文扫描兜底');
eq(r && r.source, 'raw-html', 'E: 标记来源 raw-html');

// ---------- 6. 形态 F：括号干扰 ----------
r = findVerifyLink(HTML_F);
eq(r && r.token, 'Balance77', 'F: 字符串里的括号/转义引号不影响配平');

// ---------- 7. 空输入 ----------
eq(findVerifyLink(''), null, '空串返回 null');
eq(findVerifyLink(null), null, 'null 返回 null');
eq(findVerifyLink('<html>nothing here</html>'), null, '没有链接时返回 null');

// ---------- 8. 块解析细节 ----------
const blocks = extractDataBlocks(HTML_A);
eq(blocks.length, 2, 'A: 解析出 2 个 AF 块');
eq(blocks[0].key, 'ds:7', 'A: 第 1 块 key=ds:7');
eq(blocks[1].key, 'ds:1', 'A: 第 2 块 key=ds:1');
ok(Array.isArray(blocks[1].data), 'A: ds:1 的 data 被解析成数组');
eq(blocks[1].data && blocks[1].data.length, 10, 'A: data 长度 10');

// ---------- 9. token 工具 ----------
eq(verifyTokenOf('https://g.co/verify/xyz789'), 'xyz789', 'verifyTokenOf 抽 token');
eq(verifyTokenOf('g.co/verify/xyz789'), 'xyz789', 'verifyTokenOf 允许无协议头');
eq(verifyTokenOf('https:\\/\\/g.co\\/verify\\/esc123'), 'esc123', 'verifyTokenOf 还原转义斜杠');
eq(verifyTokenOf('https://g.co/verify/'), '', 'token 太短不认');
eq(verifyTokenOf('https://accounts.google.com/devicephoneverification/x'), '', '别的 URL 不误判');
eq(verifyUrlOf('abc'), 'https://g.co/verify/abc', 'verifyUrlOf 拼接');
eq(verifyUrlOf(''), '', 'verifyUrlOf 空 token 返回空');
ok(isVerifyUrl('https://g.co/verify/qeJfaWaE'), 'isVerifyUrl 正例');
ok(!isVerifyUrl('https://g.co/verify'), 'isVerifyUrl 反例（无 token）');

// ---------- 10. 诊断列表 ----------
const toks = listVerifyTokens(HTML_C + HTML_E);
ok(toks.includes('Drift99') && toks.includes('HrefOnly7'), 'listVerifyTokens 汇总页面里所有 token');
eq(new Set(toks).size, toks.length, 'listVerifyTokens 去重');

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
