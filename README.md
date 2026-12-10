# qr2msg · 谷歌注册短信助手

一个 Chrome MV3 扩展，把谷歌账号注册里的「手机验证」三段流程接起来：

```
阶段一  注册流程页  ──提取 g.co/verify/xxx──▶  确认后自动开新标签
阶段二  验证页      ──自动提交「发送验证码」──▶  真鼠标事件，非接口调用
阶段三  验证页      ──捕获 batchexecute 响应──▶  右上角卡片显示号码 + 短信正文
```

设计原则是**只读**：不修改请求、不修改响应、不代替用户提交验证码。验证码始终由你自己填。

## 安装

1. 下载或克隆本仓库
2. 打开 `chrome://extensions`，右上角开启「开发者模式」
3. 点「加载已解压的扩展程序」，选择仓库根目录（含 `manifest.json` 的那一层）
4. 固定到工具栏，点图标打开面板，打开右上角开关

Chrome 116+。首次运行会请求 `debugger` 权限，仅用于阶段二的真实鼠标事件（CDP `Input.dispatchMouseEvent`），不接管你的 DevTools。

## 三段流程

### 阶段一：取目标链接

在 `accounts.google.com/lifecycle/steps/signup/crossflowverification/initial` 页，从内联的
`AF_initDataCallback` 数据块里取出 `g.co/verify/xxx` 目标链接。

解析是三级降级：括号配平切 AF 块 → 定位 `data:` 数组（优先第 7 个元素）→ 块内文本正则 → 全文扫描。
Google 改版导致「第 7 个」漂移时，后两级仍能兜住。

抓到链接后不会自动跳转，面板会弹出「已采集到目标链接，是否自动跳转」，你点「是」才开新标签。
页面上的「重试」按钮换新链接同样能捕获 —— 用的是常驻 ticker（400ms 一拍），不依赖刷新。

### 阶段二：提交发送验证码

按钮识别按打分选最优：`发送/继续/Send/Next` 精确匹配 100 分，含关键词 85 分，
`重发/resend/retry` 一律 0 分。点击走三层递进：完整 pointer 序列 → `el.click()` → CDP 真实鼠标事件。

**效果验证只认硬信号**：地址变化（`url`）或出现验证码输入框（`otp`）。
两者都没有就判失败，不会谎报「已点击」。

### 阶段三：捕获短信

`src/content/fetch-hook.js` 在页面主世界包裹 `fetch` / `XMLHttpRequest`，只读复制 `batchexecute`
的响应体，经 `src/lib/xssi-codec.js` 按 XSSI 长度前缀切块、`src/lib/rpc-filter.js` 命中 rpcid 并做
djb2 指纹去重，最后在右上角显示「收信人号码 + 短信正文」，两个独立复制按钮。

记录最多堆 3 条，每条带捕获时间，头部用阶段一的目标链接作唯一标识（不会因新增记录而位移）。

## 目录

```
manifest.json
src/
  background/service-worker.js   后台状态机：开关、捕获入库、确认卡、CDP 点击
  content/
    fetch-hook.js                包 fetch/XHR（MAIN world，只读）
    protocol-guard.js            拦 sms: 协议唤起（避免 macOS 弹 Open Messages?）
    code-overlay.js              桥接 + 右上角短信卡片
    flow-driver.js               阶段一/二 接管、ticker、确认卡
  popup/popup.html · popup.js    面板
  lib/
    xssi-codec.js                batchexecute 分块解析
    af-blob.js                   AF_initDataCallback 提取
    rpc-filter.js                rpcid 命中 + 指纹去重
    curl-export.js               curl 还原（诊断用）
tests/                           280 项断言，node 直接跑
preview/                         本地预览页（不参与打包）
scripts/make_icons.py            图标生成
```

## 测试

```bash
for f in tests/*.test.mjs; do node "$f"; done
```

280 项，覆盖解析、匹配、状态机、开关、点击链路、协议拦截、DOM 浮层、ticker 重启。
用 `node:vm` 沙箱 + 自实现假时钟，不依赖 jsdom 或浏览器。

## 已知边界

- 标签页切走超过 5 分钟，Chrome 会降频甚至冻结定时器，阶段一的 ticker 随之变慢 —— 浏览器策略，扩展无法绕过。切回来即恢复。
- `location.href = 'sms:...'` 这种赋值拦不住（JS 无法拦截 location 的 setter），其余唤起路径均已覆盖。
- 面板本身没有底层网页，`backdrop-filter` 只能透出自身底色，做不到页面级磨砂。
- 插件更新后，已打开的旧页面里脚本会成为孤儿，会提示「插件已更新，请刷新本页后重试」。

## 免责

仅供个人账号注册时减少手工复制粘贴。使用需遵守 Google 服务条款与当地法律，请勿用于批量注册或任何滥用场景。
