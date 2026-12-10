// qr2msg —— 后台服务
//
// 捕获方式：页面主世界 fetch-hook.js 包装 fetch / XMLHttpRequest，把命中
// accounts.google.com/devicephoneverification 下 batchexecute 的
// 「请求体 + 响应体」副本交给同页 code-overlay.js，再由它转发到这里解析入库。
//
// 为什么不再用 chrome.debugger：
//   1. debugger 是独占接管，与 F12 互斥，被占住就一个事件都收不到；
//   2. Service Worker 一被回收，内存里 requestId → 请求 的配对表就没了，
//      loadingFinished 回来时查不到 entry，静默丢包；
//   3. 它只看得见 attach 之后发出的新请求，开关晚开一拍就永远抓不到。
// 以上任一条都会表现成“开关打开了却什么都没发生”。

import { extractMeta } from '../lib/curl-export.js';
import { extractSms } from '../lib/xssi-codec.js';
import { isWantedRpc, sigOf, sigOfRecord } from '../lib/rpc-filter.js';
import { findVerifyLink, listVerifyTokens, verifyUrlOf } from '../lib/af-blob.js';

const TARGET_PREFIX = 'https://accounts.google.com/devicephoneverification';
const MAX_CAPTURES = 20;
const CONFIG_VERSION = 6;

// 自动打开阶段二标签页的节流：同一 token 30 分钟内不重复打开，
// 全局 5 秒冷却，避免页面重放/重复投递把标签页刷出一串
const OPEN_COOLDOWN = 5000;
const OPEN_TOKEN_TTL = 30 * 60 * 1000;

// 唯一监听目标。页面换了 rpc 就改这一行（诊断里的「见过的 RPC」会显示实际出现的值）。
const TARGET_RPC_IDS = ['MTflnb'];

const state = {
  enabled: false,
  hookReady: false,
  seen: 0,             // 收到的 batchexecute 总数
  matched: 0,          // 命中 MTflnb 的条数
  ignored: 0,          // 因 rpc 不是 MTflnb 被丢弃的条数
  missed: 0,           // 命中但没解析出号码+正文的条数（不入库，只看计数）
  captured: 0,         // 落库条数
  dupes: 0,            // 内容重复被去重跳过的条数
  lastRpc: '',         // 最近一次见到的 rpcids
  lastMiss: '',        // 最近一次“命中但没解析出短信”的原因
  lastAt: 0,
  lastError: '',
  rpcStats: {},        // rpcids -> 次数，用来发现页面换了 RPC
  sigs: [],            // 最近已入库内容指纹，用于去重
  seq: 0,

  // ---- 阶段一 / 阶段二（crossflow 流程接管）----
  // openMode: 'ask' 抓到链接先问「是否跳转」 | 'auto' 直接开 | 'off' 只记录
  openMode: 'ask',
  autoSend: true,      // 阶段二自动点击「发送」
  pending: null,       // { token, url, at, tabId } 等待用户确认的链接
  linkSeen: 0,         // 阶段一页面报告过多少次链接
  lastLink: null,      // { url, token, key, index, source, at, tabId }
  lastLinkTokens: [],  // 诊断：页面里出现过的所有 token
  lastOpenReason: '',  // 最近一次「没自动打开」的原因
  lastConfirm: '',     // 用户对确认气泡的选择（是 / 否）
  openedAt: 0,         // 上次自动打开的时间戳（节流用）
  openedTabId: 0,      // 上次为流程打开的标签页 id（阶段三据此认领 token）
  openedToken: '',     // 上次打开的是哪个 token
  openedTokens: {},    // token -> 打开时间，用于 30 分钟去重
  bootAt: 0,           // 页面脚本最后一次启动上报的时间（判断有没有注入）
  bootUrl: '',
  bootCount: 0,
  pageStage: '',       // content 上报的阶段（advance / shortener）
  pageUrl: '',
  pageCandidates: [],
  pageAt: 0,
  lastClick: null,     // { label, ok, at }
  clicked: {},         // `${tabId}|${url}` -> 时间，本页只点一次
  guardBlocks: 0,      // 拦掉的 sms: 唤起次数（macOS 的 "Open Messages?" 弹窗）
  lastGuard: null      // { how, url, at }
};

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------
function rememberSig(sig) {
  if (!sig) return;
  state.sigs = state.sigs.filter(s => s !== sig);
  state.sigs.push(sig);
  if (state.sigs.length > 80) state.sigs = state.sigs.slice(-80);
  chrome.storage.session.set({ sigs: state.sigs }).catch(() => {});
}

// ---------------------------------------------------------------------------
// 启动时恢复配置
// ---------------------------------------------------------------------------
const ready = (async () => {
  const cfg = await chrome.storage.local.get({
    enabled: false,
    hookReady: false,
    cfgVersion: 0,
    openMode: 'ask',
    autoSend: true,
    lastVerify: null,
    pendingConfirm: null
  });
  state.enabled = Boolean(cfg.enabled);
  state.hookReady = Boolean(cfg.hookReady);
  state.openMode = ['ask', 'auto', 'off'].includes(cfg.openMode) ? cfg.openMode : 'ask';
  state.autoSend = cfg.autoSend !== false;
  state.lastLink = cfg.lastVerify && cfg.lastVerify.token ? cfg.lastVerify : null;
  state.pending = cfg.pendingConfirm && cfg.pendingConfirm.url ? cfg.pendingConfirm : null;

  // 早期版本把「监听哪些 rpc」「只记短信」做成了可配置项，现在固定下来，
  // 这里清掉遗留键，避免旧值误导排查。
  if (cfg.cfgVersion !== CONFIG_VERSION) {
    await chrome.storage.local.remove(['rpcIds', 'smsOnly']);
    await chrome.storage.local.set({ cfgVersion: CONFIG_VERSION });
  }

  // 统计数字放在 session 存储里：Service Worker 被回收后重启不会归零，
  // 否则弹窗里的“观测 N 次”会莫名重置，看起来像没工作
  const sess = await chrome.storage.session.get({ stats: null, sigs: [], openedTokens: null });
  const s = sess.stats;
  if (s && typeof s === 'object') {
    state.seen = s.seen || 0;
    state.matched = s.matched || 0;
    state.ignored = s.ignored || 0;
    state.missed = s.missed || 0;
    state.captured = s.captured || 0;
    state.dupes = s.dupes || 0;
    state.lastRpc = s.lastRpc || '';
    state.lastMiss = s.lastMiss || '';
    state.lastAt = s.lastAt || 0;
    state.rpcStats = s.rpcStats || {};
    state.linkSeen = s.linkSeen || 0;
    state.pageStage = s.pageStage || '';
    state.pageUrl = s.pageUrl || '';
    state.pageCandidates = Array.isArray(s.pageCandidates) ? s.pageCandidates : [];
    state.pageAt = s.pageAt || 0;
    state.lastOpenReason = s.lastOpenReason || '';
    state.lastConfirm = s.lastConfirm || '';
    state.lastClick = s.lastClick || null;
    state.openedAt = s.openedAt || 0;
    state.bootAt = s.bootAt || 0;
    state.bootUrl = s.bootUrl || '';
    state.bootCount = s.bootCount || 0;
    state.guardBlocks = s.guardBlocks || 0;
    state.lastGuard = s.lastGuard || null;
  }
  state.sigs = Array.isArray(sess.sigs) ? sess.sigs : [];
  state.openedTokens = sess.openedTokens && typeof sess.openedTokens === 'object' ? sess.openedTokens : {};

  await dedupeStored();
})();

// 清掉历史里已经重复入库的记录（v2.0.0 回放重复投递留下的），
// 顺便把指纹补进内存表，避免同一批数据再次重复进来
async function dedupeStored() {
  const { captures = [] } = await chrome.storage.local.get({ captures: [] });
  if (!captures.length) return;

  const seen = new Set();
  const kept = [];
  for (const rec of captures) {
    const sig = sigOfRecord(rec);
    if (seen.has(sig)) continue;
    seen.add(sig);
    kept.push(rec.sig ? rec : { ...rec, sig });
  }
  for (const sig of seen) rememberSig(sig);

  if (kept.length !== captures.length) {
    await chrome.storage.local.set({ captures: kept });
    setBadge(kept.length);
    console.log('[DPV] 清理重复记录', captures.length - kept.length, '条');
  }
}

function persistStats() {
  chrome.storage.session.set({
    stats: {
      seen: state.seen,
      matched: state.matched,
      ignored: state.ignored,
      missed: state.missed,
      captured: state.captured,
      dupes: state.dupes,
      lastRpc: state.lastRpc,
      lastMiss: state.lastMiss,
      lastAt: state.lastAt,
      rpcStats: state.rpcStats,
      linkSeen: state.linkSeen,
      pageStage: state.pageStage,
      pageUrl: state.pageUrl,
      pageCandidates: state.pageCandidates,
      pageAt: state.pageAt,
      lastOpenReason: state.lastOpenReason,
      lastConfirm: state.lastConfirm,
      lastClick: state.lastClick,
      openedAt: state.openedAt,
      bootAt: state.bootAt,
      bootUrl: state.bootUrl,
      bootCount: state.bootCount,
      guardBlocks: state.guardBlocks,
      lastGuard: state.lastGuard
    }
  }).catch(() => {});
}

// ---------------------------------------------------------------------------
// 徽标 / 存储
// ---------------------------------------------------------------------------
function getVersion() {
  try { return chrome.runtime.getManifest().version; } catch { return ''; }
}

function setBadge(n) {
  chrome.action.setBadgeText({ text: n ? String(n) : '' }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: '#188038' }).catch(() => {});
}

// 有待确认的链接时，徽标优先显示问号 —— 这是用户唯一能看见的「图标上的提示」
async function refreshBadge() {
  if (state.pending) {
    chrome.action.setBadgeText({ text: '?' }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: '#b06f00' }).catch(() => {});
    return;
  }
  const { captures = [] } = await chrome.storage.local.get({ captures: [] });
  setBadge(captures.length);
}

// 这条捕获属于哪一次验证流程？
// 优先看「是不是阶段一为本次流程开的那个标签页」；标签页对不上时（用户可能
// 手动复制链接另开了标签）退一步看链接是不是刚抓的，避免把新流程的记录标到
// 上一轮的 token 上。
function verifyOf(tabId) {
  const link = state.lastLink;
  if (!link || !link.token) return { token: '', url: '' };

  if (tabId && state.openedTabId && tabId === state.openedTabId) {
    return { token: link.token, url: link.url || '' };
  }
  if (Date.now() - (link.at || 0) < 15 * 60 * 1000) {
    return { token: link.token, url: link.url || '' };
  }
  return { token: '', url: '' };
}

async function saveCapture(record) {
  const { captures = [] } = await chrome.storage.local.get({ captures: [] });
  captures.unshift(record);
  const trimmed = captures.slice(0, MAX_CAPTURES);
  await chrome.storage.local.set({ captures: trimmed });
  setBadge(trimmed.length);
}

// ---------------------------------------------------------------------------
// 一键归零：捕获记录 + 全部诊断计数 + 阶段一/二状态
// 关闭开关和「清空」按钮共用这一套，避免两处逻辑各自漏字段。
// ---------------------------------------------------------------------------
async function resetAll() {
  await chrome.storage.local.set({ captures: [], lastVerify: null });

  // 捕获链路的计数
  state.seen = 0;
  state.matched = 0;
  state.ignored = 0;
  state.missed = 0;
  state.captured = 0;
  state.dupes = 0;
  state.lastRpc = '';
  state.lastMiss = '';
  state.lastAt = 0;
  state.lastError = '';
  state.rpcStats = {};
  state.sigs = [];
  state.seq = 0;

  // 阶段一 / 阶段二 / 拦截统计
  state.pending = null;
  state.linkSeen = 0;
  state.lastLink = null;
  state.lastLinkTokens = [];
  state.lastOpenReason = '';
  state.lastConfirm = '';
  state.openedAt = 0;
  state.openedTabId = 0;
  state.openedToken = '';
  state.openedTokens = {};
  state.bootAt = 0;
  state.bootUrl = '';
  state.bootCount = 0;
  state.pageStage = '';
  state.pageUrl = '';
  state.pageCandidates = [];
  state.pageAt = 0;
  state.lastClick = null;
  state.clicked = {};
  state.guardBlocks = 0;
  state.lastGuard = null;

  await chrome.storage.session.set({ sigs: [], openedTokens: {} }).catch(() => {});
  await refreshBadge();
  persistStats();
}

// 让页面侧把已经弹出来的卡片收掉（记录都清了，浮层不该还挂着）
async function clearPageOverlays() {
  try {
    const tabs = await chrome.tabs.query({});
    for (const t of tabs) {
      if (!t.id) continue;
      chrome.tabs.sendMessage(t.id, { type: 'dpv-clear' }).catch(() => {});
    }
  } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// 提示：系统通知 + 页面内浮层
// ---------------------------------------------------------------------------
async function notify(record) {
  const sms = record.sms || {};
  let title = '已捕获 batchexecute 响应';
  let message;

  if (sms.ok) {
    title = '已取得短信下发内容';
    const body = sms.message || '';
    message = `收信人 ${sms.phone || '（无）'}\n内容 ${body.length > 80 ? body.slice(0, 80) + '…' : body}`;
  } else {
    message = `rpcids ${record.meta.rpcId || '?'} · HTTP ${record.httpStatus || '?'} · 未解析出短信内容`;
  }

  try {
    await chrome.notifications.create(`dpv-${record.id}`, {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title,
      message,
      priority: 2
    });
  } catch { /* 通知权限被关时忽略 */ }
}

async function pushToast(tabId, record) {
  if (!tabId) return;
  const payload = {
    type: 'dpv-capture',
    payload: {
      phone: (record.sms && record.sms.phone) || '',
      message: (record.sms && record.sms.message) || '',
      // 页面卡片右上角要显示捕获时间，必须带上真实入库时间戳
      at: record.capturedAt || Date.now()
    }
  };
  try {
    await chrome.tabs.sendMessage(tabId, payload);
  } catch { /* 该标签页没有内容脚本，忽略 */ }
}

// ---------------------------------------------------------------------------
// 目标标签页
// ---------------------------------------------------------------------------
async function findTargetTabs() {
  const all = await chrome.tabs.query({});
  return all.filter(t => typeof t.url === 'string' && t.url.startsWith(TARGET_PREFIX));
}

// 阶段一 / 阶段二所在的 crossflow 页面（只用于诊断展示，不注入 hook）
async function findLifecycleTabs() {
  const all = await chrome.tabs.query({});
  return all.filter(t => typeof t.url === 'string'
    && (t.url.includes('accounts.google.com/lifecycle/') || t.url.includes('g.co/verify/')));
}

// 扩展重载后，已打开页面里的内容脚本会失联（Chrome 的既有行为）。
// 这里主动补注入一次：两个脚本都有幂等守卫，重复注入是安全的。
async function ensureInjected(tabId) {
  const out = { hook: false, content: false };
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['fetch-hook.js'],
      world: 'MAIN',
      injectImmediately: true
    });
    out.hook = true;
  } catch (err) {
    state.lastError = 'hook 注入失败: ' + String(err && err.message ? err.message : err);
  }
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['code-overlay.js'] });
    out.content = true;
  } catch (err) {
    if (!state.lastError) {
      state.lastError = 'content 注入失败: ' + String(err && err.message ? err.message : err);
    }
  }
  return out;
}

// 把开关状态广播给页面；drain=true 时让页面回放缓存里的最近若干条
async function broadcast(tabIds, enabled, drain) {
  const result = [];
  for (const tabId of tabIds) {
    try {
      const res = await chrome.tabs.sendMessage(tabId, { type: 'dpv-state', enabled, drain });
      result.push({ tabId, ok: true, cached: res && res.cached != null ? res.cached : 0 });
    } catch {
      result.push({ tabId, ok: false, cached: 0 });
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// 核心：处理一条捕获
// ---------------------------------------------------------------------------
async function handleCapture(data, tabId, replay) {
  if (!state.enabled) return null;
  if (!data || !data.url) return null;

  state.seen += 1;
  state.lastAt = data.at || Date.now();

  const meta = extractMeta(data.url, data.requestBody || '');
  const rpc = data.rpcids || meta.rpcId || '';
  state.lastRpc = rpc;
  if (rpc) state.rpcStats[rpc] = (state.rpcStats[rpc] || 0) + 1;

  // ① 只认 MTflnb：YDtwf 轮询、MypxBd 之类的请求直接丢弃，只留计数便于诊断
  if (!isWantedRpc(TARGET_RPC_IDS, rpc)) {
    state.ignored += 1;
    persistStats();
    return null;
  }
  state.matched += 1;

  const sms = data.responseBody
    ? extractSms(data.responseBody, rpc || meta.rpcId)
    : { ok: false, phone: '', message: '', httprm: '', reason: '没有取到响应体' };

  // ② 只留「确实解析出号码」的响应。解析始终会做，失败的只计数，
  //    并把原因记在诊断里，列表里不留空包。
  if (!sms.ok) {
    state.missed += 1;
    state.lastMiss = sms.reason || '未解析出号码';
    persistStats();
    return null;
  }

  // 响应体只用来算指纹和解析，不落库；记录里只留号码与正文
  const bodyPreview = String(data.responseBody || '');
  const reqBody = data.requestBody || '';
  const sig = sigOf(data.url, reqBody, bodyPreview);

  // ③ 去重：同一条请求被回放缓存重复投递、或同一条被记了两次时收敛成一条
  if (state.sigs.includes(sig)) {
    state.dupes += 1;
    persistStats();
    return null;
  }
  rememberSig(sig);

  const flow = verifyOf(tabId);

  const record = {
    id: `${Date.now()}-${++state.seq}`,
    sig,
    capturedAt: Date.now(),
    replay: Boolean(replay),
    tabId: tabId || 0,
    url: data.url,
    httpStatus: data.status || 0,
    meta: { ...meta, rpcId: rpc || meta.rpcId },
    sms,
    // 这条记录属于哪一次验证流程：用阶段一抓到的目标链接做唯一标识。
    // 在入库这一刻快照，之后即使又走了新的流程也不会被覆盖。
    verifyToken: flow.token,
    verifyUrl: flow.url
  };

  state.captured += 1;
  persistStats();

  await saveCapture(record);

  // 回放不重复打扰；实时捕获才通知
  if (!replay) {
    await notify(record);
    await pushToast(tabId, record);
  }

  console.log('[DPV]', replay ? '回放' : '捕获', rpc, `短信 -> ${sms.phone}`);

  return record;
}

// ---------------------------------------------------------------------------
// 阶段一 / 阶段二：crossflow 流程接管
// ---------------------------------------------------------------------------
// 前置说明：阶段一是 doc 类型 GET，链接内联在 HTML 的 AF_initDataCallback 里，
// 页面侧读到原文交给这里解析；阶段二只在拿到了高置信度按钮时合成点击，
// 一律不碰令牌、不复刻表单 POST。

function tokenStillFresh(token) {
  const at = Number(state.openedTokens[token] || 0);
  if (!at) return false;
  if (Date.now() - at > OPEN_TOKEN_TTL) {
    delete state.openedTokens[token];
    return false;
  }
  return true;
}

async function shouldSkipOpen(link, tabId, senderUrl, mode) {
  // 冷却只对「自动打开」生效：那个模式没有人为节奏，页面重放会把标签页刷出一串。
  // 询问模式下用户点一次才开一个，本身就有节流。
  if (mode === 'auto' && Date.now() - state.openedAt < OPEN_COOLDOWN) {
    return '触发过快，本次跳过';
  }

  if (tokenStillFresh(link.token)) return '该链接已经打开过';

  // 当前页本身就是这个链接（落地页会自己跳转），不用再开一个。
  // 用发起消息的那个标签页 URL 判断，而不是全局的 state.pageUrl ——
  // 后者是跨标签页共用的，别的页面留下的值会造成误判。
  const selfUrl = senderUrl || '';
  if (selfUrl.includes(link.token)) return '当前标签页就是该链接';

  // 已经有同 token 的标签页开着，不重复开
  try {
    const all = await chrome.tabs.query({});
    const dup = all.find(t => typeof t.url === 'string' && t.url.includes(link.token) && t.id !== tabId);
    if (dup) return `已有标签页在打开该链接（#${dup.id}）`;
  } catch { /* 查不到就当没有 */ }

  return '';
}

async function handleLifecycleLink(msg, tabId, senderUrl) {
  const scripts = Array.isArray(msg.scripts) ? msg.scripts : [];
  const joined = scripts.map(s => (s && s.text) || '').join('\n');

  // 结构化解析优先（lib/afdata：AF 块 → data[7] → 兜底），
  // 全失败才退到页面侧的粗扫 token
  let link = joined ? findVerifyLink(joined) : null;

  // 「重试」后页面里可能同时残留旧 token 的 AF 块，结构化解析会命中旧的。
  // 页面侧算出的「本次新出现的 token」优先级最高，直接覆盖。
  if (msg.freshToken) {
    link = {
      url: verifyUrlOf(msg.freshToken),
      token: msg.freshToken,
      key: '',
      index: -1,
      source: 'fresh'
    };
  }

  if (!link && Array.isArray(msg.tokens) && msg.tokens.length) {
    link = { url: verifyUrlOf(msg.tokens[0]), token: msg.tokens[0], key: '', index: -1, source: 'page-scan' };
  }

  if (!link || !link.token) {
    state.lastOpenReason = '页面里没找到 g.co/verify 链接';
    persistStats();
    return { ok: false, reason: state.lastOpenReason };
  }

  state.linkSeen += 1;
  state.lastLinkTokens = listVerifyTokens(joined);
  state.lastLink = {
    url: link.url,
    token: link.token,
    key: link.key,
    index: link.index,
    source: link.source,
    at: Date.now(),
    tabId: tabId || 0
  };
  await chrome.storage.local.set({ lastVerify: state.lastLink });

  if (!state.enabled) {
    state.lastOpenReason = '总开关未开启';
    persistStats();
    return { ok: true, opened: false, token: link.token, reason: state.lastOpenReason };
  }
  if (state.openMode === 'off') {
    state.lastOpenReason = '只记录，不跳转';
    persistStats();
    return { ok: true, opened: false, token: link.token, reason: state.lastOpenReason };
  }

  const skip = await shouldSkipOpen(link, tabId, senderUrl, state.openMode);
  if (skip) {
    state.lastOpenReason = skip;
    persistStats();
    return { ok: true, opened: false, token: link.token, reason: skip };
  }

  // 询问模式：不直接开，挂起等用户点「是」。
  // 三个入口任一个都能确认 —— 页面右上角卡片 / 系统通知按钮 / 弹窗确认卡
  if (state.openMode === 'ask') {
    state.pending = {
      token: link.token,
      url: link.url,
      at: Date.now(),
      tabId: tabId || 0
    };
    await chrome.storage.local.set({ pendingConfirm: state.pending });
    state.lastOpenReason = '等待确认';
    persistStats();
    await refreshBadge();

    const pushed = await pushConfirm(tabId, state.pending);
    if (!pushed) await notifyConfirm(state.pending);   // 页面卡片发不出去才退到系统通知

    console.log('[DPV] 阶段一命中', link.token, `(${link.source}${link.index >= 0 ? ' @' + link.index : ''}) · 待确认`);
    return {
      ok: true,
      opened: false,
      needConfirm: true,
      token: link.token,
      url: link.url,
      reason: '等待确认'
    };
  }

  // 自动模式：直接开
  const opened = await openLink(state.pending || { token: link.token, url: link.url });
  if (opened.ok) {
    console.log('[DPV] 阶段一命中', link.token, `(${link.source}${link.index >= 0 ? ' @' + link.index : ''}) · 已打开`);
  }
  return { ok: true, opened: opened.ok, token: link.token, tabId: opened.tabId, reason: opened.reason };
}

// 打开一条链接，并登记节流/去重信息
async function openLink(pending) {
  if (!pending || !pending.url) return { ok: false, reason: '没有可打开的链接' };
  try {
    const tab = await chrome.tabs.create({ url: pending.url, active: true });
    state.openedAt = Date.now();
    // 记下这次流程开的标签页：阶段三的捕获要靠它认出「这条属于哪个 token」
    state.openedTabId = (tab && tab.id) || 0;
    state.openedToken = pending.token || '';
    if (pending.token) {
      state.openedTokens[pending.token] = state.openedAt;
      await chrome.storage.session.set({ openedTokens: state.openedTokens }).catch(() => {});
    }
    state.lastOpenReason = '';
    persistStats();
    return { ok: true, tabId: tab && tab.id, reason: '' };
  } catch (err) {
    state.lastOpenReason = '打开标签页失败: ' + String(err && err.message ? err.message : err);
    persistStats();
    return { ok: false, reason: state.lastOpenReason };
  }
}

// 页面内确认卡片（右上角）。返回是否送达
async function pushConfirm(tabId, pending) {
  if (!tabId) return false;
  try {
    await chrome.tabs.sendMessage(tabId, {
      type: 'dpv-confirm',
      payload: { token: pending.token, url: pending.url }
    });
    return true;
  } catch {
    return false;
  }
}

// 系统通知兜底：带「是 / 否」两个按钮
async function notifyConfirm(pending) {
  try {
    await chrome.notifications.create('dpv-confirm', {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title: '已采集到目标链接',
      message: '是否在新标签页打开\n' + pending.url,
      buttons: [{ title: '是，打开' }, { title: '否' }],
      priority: 2,
      requireInteraction: true
    });
  } catch { /* 通知权限被关时忽略 */ }
}

// 处理用户的选择（来自页面卡片 / 通知按钮 / 弹窗）
async function resolvePending(accept) {
  const p = state.pending;
  state.pending = null;
  await chrome.storage.local.set({ pendingConfirm: null }).catch(() => {});
  await refreshBadge();

  if (!p) {
    return { ok: false, opened: false, reason: '没有待确认的链接' };
  }

  if (!accept) {
    state.lastConfirm = '否';
    state.lastOpenReason = '用户选择不打开';
    persistStats();
    return { ok: true, opened: false, reason: '用户取消' };
  }

  state.lastConfirm = '是';
  const res = await openLink(p);
  return { ok: true, opened: res.ok, tabId: res.tabId, reason: res.reason };
}

// 阶段二：content 把页面上的按钮候选报上来，这里只做「准不准点」的裁决，
// 真正点下去的是页面侧（必须贴近真实用户交互，令牌才是当次有效的）
async function handleLifecyclePage(msg, tabId) {
  state.pageStage = msg.stage || '';
  state.pageUrl = msg.url || '';
  state.pageCandidates = Array.isArray(msg.candidates) ? msg.candidates.slice(0, 8) : [];
  state.pageAt = Date.now();

  if (msg.stage !== 'advance') {
    persistStats();
    return { click: false, reason: '非阶段二页面' };
  }
  if (!msg.best) {
    persistStats();
    return { click: false, reason: '页面上没找到按钮' };
  }
  if (!state.enabled) {
    state.lastOpenReason = '总开关未开启';
    persistStats();
    return { click: false, reason: '总开关未开启' };
  }
  if (!state.autoSend) {
    persistStats();
    return { click: false, reason: '自动点击已关闭' };
  }
  if (Number(msg.best.score) < 80) {
    persistStats();
    return { click: false, reason: `按钮置信度不足（${msg.best.score}「${msg.best.text}」）` };
  }

  const key = `${tabId || 0}|${msg.url || ''}`;
  if (state.clicked[key]) {
    persistStats();
    return { click: false, reason: '本页已经点过一次' };
  }

  // 只保留最近 40 条，避免无限增长
  const keys = Object.keys(state.clicked);
  if (keys.length > 40) {
    for (const k of keys.slice(0, keys.length - 40)) delete state.clicked[k];
  }
  state.clicked[key] = Date.now();
  // 注意：这里只表示「批准点击」，不代表点成功了。真实结果由页面侧的
  // lifecycleClick 回传覆盖（v2.8.2 之前这里直接写 ok:true，导致无论
  // 有没有点动都报「已点击」，实测因此误判了一轮）。
  state.lastClick = { label: msg.best.text || '', ok: null, stage: 'approved', at: Date.now(), tabId: tabId || 0 };
  persistStats();

  return { click: true, reason: '' };
}

// ---------------------------------------------------------------------------
// 兜底：CDP 真实鼠标点击
//
// dispatchEvent 合成的事件 isTrusted 恒为 false，Google 部分关键按钮会直接
// 丢弃。chrome.debugger + Input.dispatchMouseEvent 是扩展里唯一能产生受信任
// 事件的途径。用完立刻 detach，不留调试会话（否则会一直显示"正在调试"横幅）。
// ---------------------------------------------------------------------------
async function realClick(tabId, x, y) {
  if (!tabId) return { ok: false, reason: '拿不到标签页' };
  if (!chrome.debugger || !chrome.debugger.attach) {
    return { ok: false, reason: '浏览器未开放调试接口' };
  }

  const target = { tabId };
  let attached = false;

  try {
    // 后台标签页收不到真实鼠标事件，先切到前台
    try { await chrome.tabs.update(tabId, { active: true }); } catch { /* ignore */ }

    await chrome.debugger.attach(target, '1.3');
    attached = true;

    const pt = { x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 };
    const cmd = (params) => chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', params);

    await cmd({ type: 'mouseMoved', ...pt, buttons: 0 });
    await new Promise(r => setTimeout(r, 40));
    await cmd({ type: 'mousePressed', ...pt, buttons: 1 });
    await new Promise(r => setTimeout(r, 70));
    await cmd({ type: 'mouseReleased', ...pt, buttons: 0 });

    state.lastClick = Object.assign({}, state.lastClick, { cdpAt: Date.now() });
    return { ok: true };
  } catch (err) {
    const m = String(err && err.message ? err.message : err);
    return {
      ok: false,
      reason: /Another debugger/i.test(m) ? '调试器已被占用（请先关掉 F12 面板）' : m
    };
  } finally {
    if (attached) {
      try { await chrome.debugger.detach(target); } catch { /* ignore */ }
    }
  }
}

// ---------------------------------------------------------------------------
// 与 popup / content 通信
// ---------------------------------------------------------------------------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    await ready;

    // ---- 来自页面 ----
    if (msg.type === 'contentReady') {
      sendResponse({ ok: true, enabled: state.enabled });
      return;
    }

    if (msg.type === 'hookReady') {
      state.hookReady = true;
      await chrome.storage.local.set({ hookReady: true });
      sendResponse({ ok: true, enabled: state.enabled });
      return;
    }

    // protocol-guard.js 拦掉了一次 sms: 唤起。这个不是短信数据，只做计数和诊断展示，
    // 免得混进 captures 被当成一条记录。
    if (msg.type === 'guardBlock') {
      state.guardBlocks += 1;
      state.lastGuard = {
        how: msg.how || '',
        url: msg.url || '',
        at: Date.now()
      };
      persistStats();
      console.log('[DPV] 已拦截短信应用唤起', msg.how, msg.url);
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'hookCapture') {
      const tabId = sender.tab && sender.tab.id;
      const rec = await handleCapture(msg.data || {}, tabId, Boolean(msg.replay));
      sendResponse({ ok: true, enabled: state.enabled, sms: Boolean(rec && rec.sms && rec.sms.ok) });
      return;
    }

    // ---- 来自 flow-driver.js（阶段一 / 阶段二）----
    if (msg.type === 'lifecycleBoot') {
      state.bootAt = Date.now();
      state.bootUrl = msg.url || '';
      state.bootCount += 1;
      persistStats();
      // 页面刷新后把挂起的确认项带回去，卡片才能重新弹出来
      sendResponse({ ok: true, openMode: state.openMode, pending: state.pending });
      return;
    }

    if (msg.type === 'lifecycleLink') {
      const tabId = sender.tab && sender.tab.id;
      const tabUrl = (sender.tab && sender.tab.url) || '';
      const res = await handleLifecycleLink(msg, tabId, tabUrl);
      sendResponse(res);
      return;
    }

    if (msg.type === 'lifecyclePage') {
      const tabId = sender.tab && sender.tab.id;
      const res = await handleLifecyclePage(msg, tabId);
      sendResponse(res);
      return;
    }

    if (msg.type === 'lifecycleClick') {
      state.lastClick = {
        label: msg.label || '',
        ok: Boolean(msg.ok),
        effect: msg.effect || '',
        method: msg.method || '',
        blocked: Boolean(msg.blocked),
        hitText: msg.hitText || '',
        reason: msg.reason || '',
        tag: msg.tag || '',
        jsaction: msg.jsaction || '',
        html: msg.html || '',
        at: Date.now(),
        tabId: sender.tab && sender.tab.id
      };
      persistStats();
      sendResponse({ ok: true });
      return;
    }

    // 合成点击无效时的兜底：让浏览器发一次真实鼠标事件
    if (msg.type === 'realClick') {
      const tabId = sender.tab && sender.tab.id;
      const res = await realClick(tabId, msg.x, msg.y);
      sendResponse(res);
      return;
    }

    // 用户在确认卡片/通知/弹窗里选了「是」或「否」
    if (msg.type === 'confirmOpen') {
      const res = await resolvePending(Boolean(msg.accept));
      sendResponse(res);
      return;
    }

    // ---- 来自 popup ----
    if (msg.type === 'getState') {
      const { captures = [] } = await chrome.storage.local.get({ captures: [] });
      const tabs = await findTargetTabs();
      const lifeTabs = await findLifecycleTabs();
      sendResponse({
        enabled: state.enabled,
        hookReady: state.hookReady,
        version: getVersion(),
        rpcId: TARGET_RPC_IDS[0],
        captures,
        openMode: state.openMode,
        autoSend: state.autoSend,
        pending: state.pending,
        link: state.lastLink,
        linkTokens: state.lastLinkTokens,
        targetTabs: tabs.map(t => ({ id: t.id, url: t.url, incognito: Boolean(t.incognito) })),
        lifecycleTabs: lifeTabs.map(t => ({ id: t.id, url: t.url })),
        diag: {
          seen: state.seen,
          matched: state.matched,
          ignored: state.ignored,
          missed: state.missed,
          captured: state.captured,
          dupes: state.dupes,
          lastRpc: state.lastRpc,
          lastMiss: state.lastMiss,
          lastAt: state.lastAt,
          lastError: state.lastError,
          rpcStats: state.rpcStats,
          linkSeen: state.linkSeen,
          lastOpenReason: state.lastOpenReason,
          openedAt: state.openedAt,
          pageStage: state.pageStage,
          pageUrl: state.pageUrl,
          pageCandidates: state.pageCandidates,
          pageAt: state.pageAt,
          lastClick: state.lastClick,
          lastConfirm: state.lastConfirm,
          bootAt: state.bootAt,
          bootUrl: state.bootUrl,
          bootCount: state.bootCount,
          guardBlocks: state.guardBlocks,
          lastGuard: state.lastGuard
        }
      });
      return;
    }

    // 手动打开阶段二链接（UI 里点「打开」走这里）
    if (msg.type === 'openVerify') {
      const url = msg.url || (state.lastLink && state.lastLink.url) || '';
      if (!url) { sendResponse({ ok: false, reason: '还没有抓到链接' }); return; }
      const token = (state.lastLink && state.lastLink.token) || '';
      const res = await openLink({ url, token });
      // 手动打开等同于确认，顺手清掉挂起项
      if (state.pending) {
        state.pending = null;
        await chrome.storage.local.set({ pendingConfirm: null }).catch(() => {});
        await refreshBadge();
      }
      sendResponse({ ok: res.ok, url, reason: res.reason });
      return;
    }

    if (msg.type === 'setPrefs') {
      if (msg.openMode && ['ask', 'auto', 'off'].includes(msg.openMode)) {
        state.openMode = msg.openMode;
      }
      if (typeof msg.autoOpen === 'boolean') {   // 兼容旧调用
        state.openMode = msg.autoOpen ? 'auto' : 'off';
      }
      if (typeof msg.autoSend === 'boolean') state.autoSend = msg.autoSend;
      await chrome.storage.local.set({ openMode: state.openMode, autoSend: state.autoSend });
      sendResponse({ ok: true, openMode: state.openMode, autoSend: state.autoSend });
      return;
    }

    if (msg.type === 'setEnabled') {
      state.enabled = Boolean(msg.value);
      await chrome.storage.local.set({ enabled: state.enabled });
      state.lastError = '';
      // 重新开启相当于一次重试：允许对同一个页面再判一次点击
      state.clicked = {};

      if (!state.enabled) {
        const tabs = await findTargetTabs();
        await broadcast(tabs.map(t => t.id), false, false);
        // 关闭即归零：记录和诊断都不留，下次打开是干净状态
        await resetAll();
        await clearPageOverlays();
        sendResponse({ enabled: false, hint: '已关闭捕获，记录与诊断已清空。' });
        return;
      }

      const tabs = await findTargetTabs();
      if (!tabs.length) {
        sendResponse({
          enabled: true,
          hint: '已开启，但当前没有打开验证页。打开链接后会自动接管；若页面早已加载，刷新一次更稳。'
        });
        return;
      }

      // 补注入（扩展重载后的失联页面靠这一步救回来），再回放缓存
      const injected = [];
      for (const tab of tabs) {
        const r = await ensureInjected(tab.id);
        injected.push({ tabId: tab.id, ...r });
      }
      const states = await broadcast(tabs.map(t => t.id), true, true);
      const cached = states.reduce((s, x) => s + (x.cached || 0), 0);

      // 这里不再对历史记录补弹提示：开关只是切换“是否接收”，
      // 之前已经捕获过的内容不该因为拨了一次开关就重新弹一遍。
      const hint = cached
        ? `已挂上钩子，并回放了页面缓存的 ${cached} 条请求。`
        : '已挂上钩子。页面此前若已发完请求，可再点一次「发送」或刷新页面。';

      sendResponse({ enabled: true, injected, cached, hint });
      return;
    }

    if (msg.type === 'probe') {
      // 手动探测：补注入 + 让页面报告缓存条数
      const tabs = await findTargetTabs();
      if (!tabs.length) {
        sendResponse({ ok: false, reason: '没有找到打开的验证页标签', tabs: [] });
        return;
      }
      const detail = [];
      for (const tab of tabs) {
        const inj = await ensureInjected(tab.id);
        const states = await broadcast([tab.id], state.enabled, false);
        detail.push({ tabId: tab.id, ...inj, contentOk: states[0] && states[0].ok, cached: states[0] ? states[0].cached : 0 });
      }
      const okCount = detail.filter(d => d.hook && d.contentOk).length;
      sendResponse({ ok: okCount > 0, okCount, total: detail.length, tabs: detail });
      return;
    }

    if (msg.type === 'clear') {
      await resetAll();
      await clearPageOverlays();
      sendResponse({ ok: true });
      return;
    }

    sendResponse({ ok: false, error: 'unknown message' });
  })().catch(err => sendResponse({ ok: false, error: String(err) }));

  return true;   // 保持 sendResponse 异步可用
});

// ---------------------------------------------------------------------------
// 标签页生命周期：新打开或跳转到验证页时，若已开启就自动接管
// ---------------------------------------------------------------------------
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  await ready;
  if (!state.enabled) return;
  const url = changeInfo.url || (tab && tab.url) || '';
  if (!url.startsWith(TARGET_PREFIX)) return;
  await ensureInjected(tabId);
  await broadcast([tabId], true, true);
});

// ---------------------------------------------------------------------------
// 系统通知上的「是 / 否」按钮（页面卡片发不出去时的兜底入口）
// ---------------------------------------------------------------------------
chrome.notifications.onButtonClicked.addListener((notifId, buttonIndex) => {
  if (notifId !== 'dpv-confirm') return;
  resolvePending(buttonIndex === 0).catch(() => {});
  chrome.notifications.clear(notifId).catch(() => {});
});

// 点通知正文等同于「是」——用户既然点了，就是想看这个链接
chrome.notifications.onClicked.addListener((notifId) => {
  if (notifId !== 'dpv-confirm') return;
  resolvePending(true).catch(() => {});
  chrome.notifications.clear(notifId).catch(() => {});
});

// 启动时补一次徽标（有待确认时显示问号）
ready.then(refreshBadge);
