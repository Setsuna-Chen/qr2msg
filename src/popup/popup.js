// qr2msg —— 弹窗逻辑

const $ = (id) => document.getElementById(id);

const el = {
  toggle: $('toggle'),
  dot: $('dot'),
  statusText: $('statusText'),
  countText: $('countText'),
  list: $('list'),
  clear: $('clear'),
  diag: $('diag'),
  diagTag: $('diagTag'),
  copyDiag: $('copyDiag'),
  confirm: $('confirm'),
  confirmUrl: $('confirmUrl'),
  confirmYes: $('confirmYes'),
  confirmNo: $('confirmNo')
};

let latest = {
  enabled: false,
  rpcId: 'MTflnb',
  captures: [],
  targetTabs: [],
  openMode: 'ask',
  pending: null,
  diag: {}
};

function send(msg) {
  return new Promise((resolve) => chrome.runtime.sendMessage(msg, (res) => resolve(res || {})));
}

// 先给视觉反馈、再异步写剪贴板：剪贴板调用被系统拖慢时，按钮不会像“点了没反应”
function flash(btn, text) {
  if (!btn.dataset.label) btn.dataset.label = btn.textContent;
  btn.textContent = text;
  btn.classList.add('done');
  clearTimeout(btn._flashTimer);
  btn._flashTimer = setTimeout(() => {
    btn.textContent = btn.dataset.label;
    btn.classList.remove('done');
  }, 1200);
}

async function writeClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // 剪贴板 API 受限时的兜底
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;top:-9999px;opacity:0;';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
}

function copyText(text, btn) {
  if (!text) {
    flash(btn, '无内容');
    return;
  }
  flash(btn, '已复制');
  writeClipboard(text);
}

function div(cls, text) {
  const d = document.createElement('div');
  if (cls) d.className = cls;
  if (text != null) d.textContent = text;
  return d;
}

function makeButton(label, cls, onClick) {
  const b = document.createElement('button');
  b.className = cls;
  b.textContent = label;
  b.addEventListener('click', onClick);
  return b;
}

// 捕获时间：同一天只显示时分秒，跨天补上「月-日」
function whenText(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  const hms = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  const today = new Date();
  return d.toDateString() === today.toDateString()
    ? hms
    : `${p(d.getMonth() + 1)}-${p(d.getDate())} ${hms}`;
}

// 一条捕获记录：收件人 / 短信内容 两行，各带一个复制按钮，底部是原样发送的提醒
// 头部显示所属验证流程（阶段一抓到的 g.co/verify/<token>）+ 捕获时间。
// 不用序号：新记录插入后序号会整体位移，而 token 属于那一次流程，不会变。
function renderItem(rec) {
  const item = div('item');
  const sms = rec.sms || {};

  const head = div('itemhead');
  const token = rec.verifyToken || '';
  const link = div(token ? 'link' : 'link none',
    token ? `g.co/verify/${token}` : '未关联链接');
  if (rec.verifyUrl) link.title = rec.verifyUrl;
  head.append(link, div('when', whenText(rec.capturedAt)));
  item.append(head);

  const rowNum = div('row');
  const fNum = div('field');
  fNum.append(div('lbl', '收件人'), div('val num', sms.phone || '（未取到号码）'));
  rowNum.append(fNum, makeButton('复制', 'copybtn', (e) => copyText(sms.phone || '', e.currentTarget)));
  item.append(rowNum);

  const rowMsg = div('row');
  const fMsg = div('field');
  fMsg.append(div('lbl', '短信内容'), div('val msg', sms.message || '（未取到正文）'));
  rowMsg.append(fMsg, makeButton('复制', 'copybtn', (e) => copyText(sms.message || '', e.currentTarget)));
  item.append(rowMsg);

  item.append(div('note', '请原样发送，不要删减任何字符（包括括号）。'));

  return item;
}

// 诊断面板：说明钩子有没有装上、页面到底发了什么
// 点击结果不能只分「点了 / 没点」—— 合成点击常常"点了但没反应"，
// 所以要区分：批准了、真点下去了、页面有没有动、走的是哪条路。
const EFFECT_TEXT = {
  url: '页面跳转',
  otp: '已出现验证码框',
  weak: '页面有变化但未确认发送',
  request: '已发出请求',
  dom: '页面已响应',
  none: '页面毫无反应'
};

function clickRow(c) {
  if (c.stage === 'approved') {
    return { v: `已批准「${c.label || '?'}」，等待页面回执…` };
  }
  if (c.ok) {
    const how = c.method === 'cdp' ? '（真实鼠标）' : '';
    return { v: `已点击「${c.label || '?'}」· ${EFFECT_TEXT[c.effect] || '已响应'}${how}` };
  }
  if (c.blocked) {
    return { v: `「${c.label || '?'}」被遮挡，点到了「${c.hitText || '其他元素'}」`, warn: true };
  }
  if (c.effect === 'weak') {
    return { v: `点了「${c.label || '?'}」，页面有变化但没出现验证码框`, warn: true };
  }
  const tail = c.reason ? `：${c.reason}` : '';
  return { v: `点了「${c.label || '?'}」但${EFFECT_TEXT[c.effect] || '页面毫无反应'}${tail}`, warn: true };
}
function renderDiag() {
  const d = latest.diag || {};
  const targets = latest.targetTabs || [];
  const rows = [];

  el.diagTag.textContent = d.seen
    ? `${d.seen} 次观测 · 命中 ${d.matched || 0}`
    : '';

  const hookState = d.lastError && !latest.hookReady
    ? `未注入（${d.lastError}）`
    : (latest.hookReady ? '已注入页面' : '未注入');
  rows.push({ k: '页面钩子', v: hookState, warn: !latest.hookReady });

  rows.push({
    k: '验证页标签',
    v: targets.length ? `${targets.length} 个` : '无',
    warn: !targets.length
  });

  // ---- 阶段一 / 阶段二 ----
  const link = latest.link;
  if (link && link.token) {
    const where = link.source === 'fresh'
      ? '重试后新链接'
      : (link.index >= 0 ? `data[${link.index}]` : (link.source === 'page-scan' ? '页面粗扫' : '文本扫描'));
    rows.push({ k: '阶段一链接', v: `g.co/verify/${link.token} · ${where}` });
    if (d.lastOpenReason) rows.push({ k: '未自动打开', v: d.lastOpenReason, warn: true });
  } else {
    rows.push({ k: '阶段一链接', v: '未抓到', warn: Boolean(latest.enabled) });
  }

  // 脚本启动上报：没有这一行说明脚本根本没注入，和解析失败是两回事
  if (d.bootAt) {
    rows.push({ k: '页面脚本', v: `已注入 ${d.bootCount || 1} 次` });
  } else if (latest.enabled) {
    rows.push({ k: '页面脚本', v: '未注入（可能是 SPA 切换或未刷新）', warn: true });
  }

  // macOS 上 "Open Messages?" 弹窗的拦截计数。有数字说明拦到了；
  // 一直是 0 但弹窗照旧，说明触发方式不在已覆盖的五种之内
  if (d.guardBlocks) {
    const how = d.lastGuard && d.lastGuard.how ? ` · ${d.lastGuard.how}` : '';
    rows.push({ k: '拦截唤起短信', v: `${d.guardBlocks} 次${how}` });
  }

  if (d.lastConfirm) {
    rows.push({ k: '确认选择', v: d.lastConfirm === '是' ? '已打开' : '已取消' });
  }

  if (d.pageStage) {
    const best = (d.pageCandidates && d.pageCandidates[0]) || null;
    rows.push({
      k: '阶段二页面',
      v: best ? `候选 ${d.pageCandidates.length} 个 · 首选「${best.text}」${best.score}` : d.pageStage
    });
    if (d.lastClick) {
      rows.push({ k: '自动点击', ...clickRow(d.lastClick) });
      // 点不动时把元素身份摊开：下一轮改选择器就靠这行，不用再开控制台
      if (d.lastClick.ok === false && d.lastClick.tag) {
        rows.push({
          k: '点击元素',
          v: `${d.lastClick.tag}${d.lastClick.jsaction ? ' · ' + d.lastClick.jsaction : ''}`
        });
      }
    }
  }

  if (d.linkSeen) rows.push({ k: '阶段一命中', v: `${d.linkSeen} 次` });

  rows.push({ k: '观测 batchexecute', v: `${d.seen || 0} 次`, warn: latest.enabled && !d.seen });

  rows.push({ k: '命中 rpcids', v: `${d.matched || 0} 条 · ${latest.rpcId || 'MTflnb'}` });
  if (d.ignored) {
    rows.push({ k: '已忽略', v: `${d.ignored} 条（不是 ${latest.rpcId || 'MTflnb'}）` });
  }

  rows.push({ k: '已记录', v: `${d.captured || 0} 条` });
  if (d.dupes) rows.push({ k: '去重跳过', v: `${d.dupes} 条（内容重复）` });
  if (d.missed) {
    rows.push({ k: '未解析', v: `${d.missed} 条${d.lastMiss ? ' · ' + d.lastMiss : ''}` });
  }

  if (d.lastRpc) rows.push({ k: '最近 rpcids', v: d.lastRpc });

  const statKeys = Object.keys(d.rpcStats || {});
  if (statKeys.length) {
    const brief = statKeys
      .sort((a, b) => d.rpcStats[b] - d.rpcStats[a])
      .slice(0, 5)
      .map(k => `${k}×${d.rpcStats[k]}`)
      .join('  ');
    rows.push({ k: '见过的 RPC', v: brief });
  }

  if (d.lastError) rows.push({ k: '注入报错', v: d.lastError, warn: true });

  if (latest.version) rows.push({ k: '版本', v: latest.version });

  if (latest.enabled) {
    if (!targets.length) {
      rows.push({ k: '提示', v: '没有打开的验证页', warn: true });
    } else if (!latest.hookReady) {
      rows.push({ k: '提示', v: '钩子未注入，点下方按钮重试', warn: true });
    } else if (!d.seen) {
      rows.push({ k: '提示', v: '钩子已就位，页面还没发出请求', warn: true });
    } else if (!d.captured) {
      rows.push({
        k: '提示',
        v: `命中 ${d.matched || 0} 次、忽略 ${d.ignored || 0} 次，还没拿到带号码的响应`,
        warn: true
      });
    }
  }

  el.diag.textContent = '';
  for (const r of rows) {
    const ln = div('ln' + (r.warn ? ' warn' : ''));
    const b = document.createElement('b');
    b.textContent = r.k;
    const s = document.createElement('span');
    s.textContent = r.v;
    s.title = r.v;
    ln.append(b, s);
    el.diag.appendChild(ln);
  }
}

// 列表只在内容真的变了才重建：900ms 轮询如果每次都重建 DOM，
// 会把用户正按住/刚点下的复制按钮换掉，点击就丢，看起来“不灵敏”。
let listKey = '';

function keyOf(captures, enabled) {
  if (!captures.length) return 'empty:' + (enabled ? '1' : '0');
  return captures
    .map(c => `${c.id}|${(c.sms && c.sms.phone) || ''}|${(c.sms && c.sms.message) || ''}`)
    .join('~');
}

function renderList(captures, enabled) {
  el.list.textContent = '';

  if (!captures.length) {
    const box = div('empty');
    box.innerHTML = '<svg width="40" height="40" viewBox="0 0 40 40" fill="none" aria-hidden="true">'
      + '<rect x="3.75" y="8.75" width="32.5" height="22.5" rx="5" stroke="#8b949e" stroke-width="1.4" stroke-dasharray="3 3"/>'
      + '<path d="M13 17h14M13 21.5h9" stroke="#8b949e" stroke-width="1.4" stroke-linecap="round"/>'
      + '</svg>';
    box.append(div(null, enabled ? '等待页面发出 batchexecute…' : '开启开关后开始捕获'));
    el.list.append(box);
    return;
  }

  captures.forEach((rec) => el.list.append(renderItem(rec)));
}

// 待确认卡片：通知被系统折叠、或页面卡片没弹出来时，这里也能确认
function renderConfirm() {
  const p = latest.pending;
  if (!p || !p.url) {
    el.confirm.classList.add('hidden');
    return;
  }
  el.confirm.classList.remove('hidden');
  el.confirmUrl.textContent = p.url;
}

el.confirmYes.addEventListener('click', async () => {
  await send({ type: 'confirmOpen', accept: true });
  await refresh();
});

el.confirmNo.addEventListener('click', async () => {
  await send({ type: 'confirmOpen', accept: false });
  await refresh();
});

function render() {
  const { enabled, captures } = latest;

  renderDiag();
  renderConfirm();

  el.toggle.checked = enabled;

  el.dot.classList.toggle('on', enabled);

  if (enabled) {
    const n = (latest.targetTabs || []).length;
    el.statusText.textContent = n
      ? `捕获中 · ${n} 个验证页标签`
      : '捕获中 · 等待验证页打开';
  } else {
    el.statusText.textContent = '未开启';
  }

  el.countText.textContent = `捕获记录 ${captures.length} 条`;

  const key = keyOf(captures, enabled);
  if (key === listKey) return;   // 内容没变，不要碰列表里的按钮
  listKey = key;
  renderList(captures, enabled);
}

async function refresh() {
  const state = await send({ type: 'getState' });
  if (!state || state.error) return;
  latest = { ...latest, ...state };
  render();
}

el.toggle.addEventListener('change', async () => {
  el.toggle.disabled = true;
  await send({ type: 'setEnabled', value: el.toggle.checked });
  el.toggle.disabled = false;
  await refresh();
});

el.clear.addEventListener('click', async () => {
  await send({ type: 'clear' });
  await refresh();
});

// 一键导出诊断：阶段二点不动时，最需要知道的是「那个按钮到底是什么元素」。
// lastClick.html 里存着点击目标的 outerHTML，粘出来就能直接定位选择器问题。
el.copyDiag.addEventListener('click', async () => {
  const d = latest.diag || {};
  const c = d.lastClick || null;
  const payload = {
    导出时间: new Date().toLocaleString('zh-CN'),
    版本: latest.version || '未知',
    开关: latest.enabled ? '开' : '关',
    打开模式: latest.openMode,
    阶段一链接: latest.link ? { token: latest.link.token, source: latest.link.source, index: latest.link.index } : null,
    未自动打开原因: d.lastOpenReason || '',
    页面脚本注入: d.bootCount || 0,
    阶段一命中次数: d.linkSeen || 0,
    阶段二页面: d.pageStage ? { url: d.pageUrl, 候选数: (d.pageCandidates || []).length } : null,
    候选按钮: (d.pageCandidates || []).map(x => ({ 文本: x.text, 分数: x.score, 标签: x.tag, jsaction: x.jsaction })),
    点击结果: c,
    观测batchexecute: d.seen || 0,
    命中rpcids: d.matched || 0,
    已记录: d.captured || 0
  };
  const text = JSON.stringify(payload, null, 2);
  try {
    await navigator.clipboard.writeText(text);
    flash(el.copyDiag, '已复制');
  } catch {
    // 剪贴板被拒时退回旧接口
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); flash(el.copyDiag, '已复制'); } catch { /* ignore */ }
    ta.remove();
  }
});

// 弹窗打开期间持续刷新，捕获到的请求即时出现
refresh();
setInterval(refresh, 900);
