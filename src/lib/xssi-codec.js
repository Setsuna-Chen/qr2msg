// Google batchexecute 响应解析
// 响应形如 XSSI 前缀 + 长度分块：
//   )]}'
//   <字节数>
//   <json>
//   25
//   [["e",4,null,null,202]]

const XSSI_PREFIX = /^\)\]\}'\s*/;

function byteLen(ch) {
  // 单个码点的 UTF-8 字节数
  const cp = ch.codePointAt(0);
  if (cp < 0x80) return 1;
  if (cp < 0x800) return 2;
  if (cp < 0x10000) return 3;
  return 4;
}

// 按“字节长度”切分字符串（长度前缀是字节数，而 JS 字符串按 UTF-16 计数，
// 含中文时两者不等，必须字节感知）
function takeBytes(src, start, byteCount) {
  let used = 0;
  let i = start;
  while (i < src.length && used < byteCount) {
    const cp = src.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    used += byteLen(ch);
    i += ch.length;
  }
  return { text: src.slice(start, i), next: i };
}

// 主策略：按「长度前缀 + 精确字节切分」解析。
// 只要有任何一段切出来的内容不是合法 JSON，就判定前缀不可信，整体放弃交给兜底策略。
function parseByLength(src) {
  const chunks = [];
  let i = 0;

  while (i < src.length) {
    while (i < src.length && /\s/.test(src[i])) i++;
    if (i >= src.length) break;

    const m = /^(\d{1,9})\s*/.exec(src.slice(i, i + 12));
    if (!m) return [];
    const len = Number(m[1]);
    i += m[0].length;

    while (i < src.length && (src[i] === '\n' || src[i] === '\r')) i++;

    const { text, next } = takeBytes(src, i, len);
    try {
      chunks.push(JSON.parse(text));
    } catch {
      return [];
    }
    i = next;
  }

  return chunks;
}

// 兜底策略：忽略长度前缀，逐行尝试 JSON.parse。
// 应对长度前缀被截断、被改动或跨行格式化的情况。
function parseByLine(src) {
  const out = [];
  for (const raw of src.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^\d+$/.test(line)) continue;
    if (line[0] !== '[' && line[0] !== '{') continue;
    try { out.push(JSON.parse(line)); } catch { /* 不是完整 JSON，跳过 */ }
  }
  return out;
}

export function parseXssi(body) {
  if (typeof body !== 'string' || !body.trim()) return [];
  const src = body.replace(XSSI_PREFIX, '');
  const strict = parseByLength(src);
  if (strict.length) return strict;
  return parseByLine(src);
}

// 从分块里找到指定 rpc 的 wrb.fr 载荷
export function findRpcPayload(chunks, rpcId) {
  for (const chunk of chunks) {
    if (!Array.isArray(chunk)) continue;
    for (const item of chunk) {
      if (!Array.isArray(item)) continue;
      if (item[0] !== 'wrb.fr') continue;
      if (rpcId && item[1] !== rpcId) continue;
      let inner = item[2];
      if (typeof inner === 'string') {
        try { inner = JSON.parse(inner); } catch { /* 保留原串 */ }
      }
      return inner;
    }
  }
  return null;
}

// 抽取 httprm 里的令牌（形如 ["af.httprm",966,"5889620684955725908",13]）
export function findHttpRm(chunks) {
  for (const chunk of chunks) {
    if (!Array.isArray(chunk)) continue;
    for (const item of chunk) {
      if (Array.isArray(item) && item[0] === 'af.httprm') {
        return { code: item[1], token: item[2] };
      }
    }
  }
  return null;
}

// 号码形态校验。
// 只接受「可带 +，允许空格/连字符/括号，数字主体 6–15 位」的字符串。
// 这一步是必需的：某些 rpc 的载荷首元素是 "consent" 这类流程标记，
// 若不加校验会被当成本次短信的收信人号码，页面上就显示成
// 「短信下发目标 consent」这种垃圾内容。
export function isPhoneLike(value) {
  if (typeof value !== 'string') return false;
  const s = value.trim();
  if (!s || s.length > 24) return false;
  if (!/^\+?[\d\s\-().]+$/.test(s)) return false;
  const digits = s.replace(/\D/g, '');
  return digits.length >= 6 && digits.length <= 15;
}

// 这些短串是 rpc 的流程标记/字段枚举，不是短信正文
const NOT_MESSAGE = /^(generic|consent|v2|zh-CN|zh|CN|[A-Z]{2,4}|\d+)$/i;

// 把响应归纳成“短信下发内容”
export function extractSms(body, rpcId) {
  const chunks = parseXssi(body);
  const payload = findRpcPayload(chunks, rpcId);
  const httprm = findHttpRm(chunks);

  const out = {
    ok: false,
    phone: '',
    message: '',
    reason: '',
    payload: payload,
    httprm: httprm ? httprm.token : '',
    chunkCount: chunks.length
  };

  if (payload == null) {
    out.reason = '响应里没有该 rpc 的 wrb.fr 载荷';
    return out;
  }

  // 常见形态：字符串数组 [目标号码, 短信正文, ...]
  if (Array.isArray(payload)) {
    const strings = payload.filter(v => typeof v === 'string' && v.trim());
    const phone = strings.find(isPhoneLike);
    if (!phone) {
      out.reason = '载荷里没有像手机号的字段';
      return out;
    }
    out.phone = phone.trim();

    const text = strings.find(s =>
      s !== phone && !isPhoneLike(s) && s.trim().length >= 2 && !NOT_MESSAGE.test(s.trim())
    );
    if (text) out.message = text.trim();

    out.ok = true;
    return out;
  }

  // 载荷本身是纯文本（少数 rpc 如此）
  if (typeof payload === 'string') {
    if (isPhoneLike(payload)) {
      out.phone = payload.trim();
      out.ok = true;
    } else {
      out.reason = '载荷是文本但不是号码';
    }
    return out;
  }

  // 兜底：在对象结构里递归找「像号码」的字符串
  const stack = [payload];
  let guard = 0;
  while (stack.length && guard++ < 400) {
    const node = stack.pop();
    if (typeof node === 'string') {
      if (!out.phone && isPhoneLike(node)) out.phone = node.trim();
      continue;
    }
    if (Array.isArray(node)) {
      for (const v of node) stack.push(v);
      continue;
    }
    if (node && typeof node === 'object') {
      for (const v of Object.values(node)) stack.push(v);
    }
  }

  if (out.phone) out.ok = true;
  else out.reason = '载荷里没有像手机号的字段';
  return out;
}
