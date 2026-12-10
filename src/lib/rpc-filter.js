// 纯函数：RPC 命中判定 + 内容指纹去重。不依赖 chrome API，便于单测。

// 判定：目标列表里含 * 视为放行全部；否则精确匹配（大小写不敏感）
export function isWantedRpc(rpcIds, rpc) {
  const ids = Array.isArray(rpcIds) ? rpcIds : [];
  if (!ids.length) return true;
  if (ids.includes('*')) return true;
  if (!rpc) return false;
  if (ids.includes(rpc)) return true;
  const lower = String(rpc).toLowerCase();
  return ids.some(id => String(id).toLowerCase() === lower);
}

// djb2，够用且无需 crypto
export function hash36(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) {
    h = ((h << 5) + h + str.charCodeAt(i)) | 0;
  }
  return (h >>> 0).toString(36);
}

// 内容指纹：同 URL + 同请求体 + 同响应体 = 同一条。
// 回放缓存重复投递、同一条被记两次，都靠它收敛成一条。
export function sigOf(url, reqBody, resBody) {
  return hash36(`${url || ''}\u0001${reqBody || ''}\u0001${resBody || ''}`);
}

// 记录级的指纹：优先用入库时算好的 sig，老记录则按字段现算
export function sigOfRecord(rec) {
  if (!rec) return '';
  if (rec.sig) return rec.sig;
  return sigOf(rec.url, rec.postData, rec.bodyPreview);
}
