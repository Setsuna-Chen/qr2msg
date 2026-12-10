// 纯函数：curl 还原与参数抽取。不依赖任何 chrome API，便于单测。

function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

// 与 Chrome DevTools 的 Copy as cURL 保持一致：省略伪首部与 content-length
const SKIP_HEADERS = new Set([
  ':method', ':authority', ':scheme', ':path',
  'content-length', 'host'
]);

export function buildCurl(request, postData) {
  const lines = [`curl --url ${shellQuote(request.url)}`];

  for (const [rawName, value] of Object.entries(request.headers || {})) {
    const name = String(rawName).toLowerCase();
    if (SKIP_HEADERS.has(name)) continue;
    if (name === 'cookie') {
      lines.push(`-b ${shellQuote(value)}`);
    } else {
      lines.push(`-H ${shellQuote(`${name}: ${value}`)}`);
    }
  }

  if (postData) {
    // --data-raw 隐含 POST，无需再加 -X
    lines.push(`--data-raw ${shellQuote(postData)}`);
  } else if (request.method && request.method !== 'GET') {
    lines.push(`-X ${request.method}`);
  }

  return lines.join(' \\\n  ');
}

export function extractMeta(url, postData) {
  const meta = { rpcId: '', at: '', atTime: '', dsh: '', fSid: '', reqId: '' };

  try {
    const u = new URL(url);
    meta.rpcId = u.searchParams.get('rpcids') || '';
    meta.fSid = u.searchParams.get('f.sid') || '';
    meta.reqId = u.searchParams.get('_reqid') || '';
  } catch { /* 非法 URL 忽略 */ }

  if (postData) {
    const m = postData.match(/(?:^|&)at=([^&]+)/);
    if (m) {
      meta.at = decodeURIComponent(m[1]);
      const parts = meta.at.split(':');
      const ts = Number(parts[parts.length - 1]);
      if (Number.isFinite(ts) && ts > 1e12) {
        meta.atTime = new Date(ts).toLocaleString('zh-CN', { hour12: false });
      }
    }
    const d = postData.match(/S\d{6,}%3A\d{10,}|S\d{6,}:\d{10,}/);
    if (d) meta.dsh = decodeURIComponent(d[0]);
  }

  return meta;
}
