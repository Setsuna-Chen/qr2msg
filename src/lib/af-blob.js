// AF_initDataCallback 数据块解析 + 目标验证链接抽取
//
// 纯函数，不依赖 chrome / DOM，便于单测。
//
// 目标页面（stage 1）：
//   https://accounts.google.com/lifecycle/steps/signup/crossflowverification/initial
//   这是个 doc 类型 GET，响应 HTML 里内联着：
//     <script class="ds:1">AF_initDataCallback({key: 'ds:1', hash: '...',
//       data: [ ... , "https://g.co/verify/qeJfaWaE", ... ],
//       sideChannel: {}});</script>
//   目标链接落在 data 数组的第 7 个元素（0 基下标 7）里。
//
// 但“第 7 个”这个位置会随 Google 改版漂移，而且 data 是 JS 对象字面量
// （键不带引号），不保证能被 JSON.parse。所以抽取分三级降级：
//   ① 结构命中：解析出 data 数组 → 优先取 [7]，没有就取首个像链接的顶层元素
//   ② 块内文本：data 解析不出来，就在这一块的原文里正则扫
//   ③ 全文文本：连块都找不到，就在整页 HTML 里扫
// 每一级都记录命中的位置，写进诊断，方便下次改版时一眼看出漂到了哪。

const VERIFY_PATH = 'g.co/verify/';

// ---- 小工具 ---------------------------------------------------------------

// 页面里的链接可能被转义成 https:\/\/g.co\/verify\/xxx，先还原斜杠
export function normalizeSlashes(s) {
  return String(s == null ? '' : s).replace(/\\\//g, '/');
}

function tokenRe() {
  return /(?:https?:\/\/)?g\.co\/verify\/([A-Za-z0-9_-]{4,})/g;
}

export function verifyTokenOf(value) {
  if (typeof value !== 'string') return '';
  const m = tokenRe().exec(normalizeSlashes(value));
  return m ? m[1] : '';
}

export function isVerifyUrl(url) {
  return Boolean(verifyTokenOf(url));
}

export function verifyUrlOf(token) {
  return token ? 'https://' + VERIFY_PATH + token : '';
}

// 从 i 处的 ( / [ / { 开始做括号配平，返回内部文本与结束下标。
// 必须感知引号与转义，否则 data 里的 ")" 或 "}" 会把配平带偏。
function sliceBalanced(src, startIdx) {
  const open = src[startIdx];
  if (open !== '(' && open !== '[' && open !== '{') return null;
  const close = open === '(' ? ')' : open === '[' ? ']' : '}';

  let depth = 0;
  let quote = '';
  for (let i = startIdx; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === open) {
      depth++;
    } else if (ch === close) {
      depth--;
      if (depth === 0) return { text: src.slice(startIdx + 1, i), end: i };
    }
  }
  return null;
}

// 在 AF 块内部找 data: 后面的数组文本
// 注意 sliceBalanced 返回的是括号**内部**，这里要补回方括号，
// 否则 JSON.parse 拿到的是 "null,null,..." 这种残片，必然失败
function dataValueOf(body) {
  const m = /(?:^|[,{\s])['"]?data['"]?\s*:/.exec(body);
  if (!m) return '';
  let i = m.index + m[0].length;
  while (i < body.length && /\s/.test(body[i])) i++;
  if (body[i] !== '[') return '';
  const span = sliceBalanced(body, i);
  return span ? '[' + span.text + ']' : '';
}

// ---- 块解析 ---------------------------------------------------------------

export function extractDataBlocks(html) {
  // 先还原 https:\/\/... 这类转义，否则 JSON.parse 拿到的是带转义的斜杠串
  const src = normalizeSlashes(String(html || ''));
  const blocks = [];
  const re = /AF_initDataCallback\s*\(/g;
  let m;

  while ((m = re.exec(src)) !== null) {
    const paren = m.index + m[0].length - 1;
    const obj = sliceBalanced(src, paren);
    if (!obj) continue;

    const body = obj.text;
    const keyM = /\bkey\s*:\s*['"]([^'"]*)['"]/.exec(body);
    const dataText = dataValueOf(body);

    let data = null;
    if (dataText) {
      try { data = JSON.parse(dataText); } catch { data = null; }
    }

    blocks.push({
      key: keyM ? keyM[1] : '',
      dataText,
      data,
      start: m.index
    });
  }

  return blocks;
}

// 在任意节点里向下找第一个验证 token（元素本身可能是字符串，也可能是
// 包了一层的数组/对象，比如 ["https://g.co/verify/x"]）
function deepToken(node, budget) {
  const stack = [node];
  let n = 0;
  while (stack.length && n++ < (budget || 200)) {
    const cur = stack.pop();
    if (typeof cur === 'string') {
      const t = verifyTokenOf(cur);
      if (t) return t;
      continue;
    }
    if (Array.isArray(cur)) {
      for (const v of cur) stack.push(v);
      continue;
    }
    if (cur && typeof cur === 'object') {
      for (const v of Object.values(cur)) stack.push(v);
    }
  }
  return '';
}

// data 数组顶层里第一个含验证链接的元素：返回 { index, token }
// 看好顶层下标而不是深层的路径 —— 改版时容易一眼看出「第 7 个」漂到了哪
function topLevelHit(data) {
  if (!Array.isArray(data)) return null;
  for (let i = 0; i < data.length; i++) {
    const t = deepToken(data[i], 60);
    if (t) return { index: i, token: t };
  }
  return null;
}

function firstToken(text) {
  const m = tokenRe().exec(normalizeSlashes(text));
  return m ? m[1] : '';
}

// ---- 主入口 ---------------------------------------------------------------

// 返回 { url, token, key, index, source } 或 null
//   source: 'structured' | 'block-text' | 'raw-html'
export function findVerifyLink(html, opts) {
  const o = opts || {};
  const wantKey = o.key === undefined ? 'ds:1' : o.key;
  const preferIndex = Number.isInteger(o.preferIndex) ? o.preferIndex : 7;

  // 先还原转义斜杠再交给 JSON.parse，否则 "https:\/\/..." 解析后仍是转义串
  const view = normalizeSlashes(html);
  const blocks = extractDataBlocks(view);

  const cands = [];

  // ① 结构命中
  for (const b of blocks) {
    const hit = topLevelHit(b.data);
    if (hit) {
      cands.push({ block: b, index: hit.index, token: hit.token, source: 'structured' });
    }
  }

  // ② 块内文本（data 不是合法 JSON 时的兜底）
  if (!cands.length) {
    for (const b of blocks) {
      const t = firstToken(b.dataText);
      if (t) cands.push({ block: b, index: -1, token: t, source: 'block-text' });
    }
  }

  // ③ 全文文本
  if (!cands.length) {
    const t = firstToken(view);
    if (t) return { url: verifyUrlOf(t), token: t, key: '', index: -1, source: 'raw-html' };
    return null;
  }

  const rank = (c) => {
    const keyHit = wantKey && c.block.key === wantKey;
    const idxHit = preferIndex >= 0 && c.index === preferIndex;
    if (c.source === 'structured' && keyHit && idxHit) return 100;
    if (c.source === 'structured' && keyHit) return 90;
    if (c.source === 'structured' && idxHit) return 80;
    if (c.source === 'structured') return 70;
    return 60;
  };

  cands.sort((a, b) => rank(b) - rank(a));
  const best = cands[0];

  return {
    url: verifyUrlOf(best.token),
    token: best.token,
    key: best.block.key,
    index: best.index,
    source: best.source
  };
}

// 诊断用：把页面里所有出现过的 token 列出来（去重，最多 5 个）
export function listVerifyTokens(html) {
  const out = [];
  const re = tokenRe();
  const src = normalizeSlashes(html);
  let m;
  while ((m = re.exec(src)) !== null && out.length < 5) {
    if (!out.includes(m[1])) out.push(m[1]);
  }
  return out;
}
