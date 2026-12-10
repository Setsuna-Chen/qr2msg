#!/usr/bin/env python3
# 生成弹窗静态预览页（mock chrome.runtime），用于在没有 Chrome 扩展环境时确认版式。
import json
import pathlib

root = pathlib.Path(__file__).resolve().parent.parent
html = (root / 'src' / 'popup' / 'popup.html').read_text()
html = html.replace('<script src="popup.js"></script>', '<script src="../src/popup/popup.js"></script>')

sample = {
    "enabled": True,
    "hookReady": True,
    "rpcId": "MTflnb",
    "targetTabs": [{
        "id": 7, "incognito": False,
        "url": "https://accounts.google.com/devicephoneverification/consent?hl=zh-CN"
    }],
    "diag": {
        "seen": 27, "matched": 4, "ignored": 23, "missed": 3,
        "captured": 1, "dupes": 2,
        "lastRpc": "MTflnb", "lastMiss": "载荷里没有像手机号的字段",
        "lastAt": 1796883821531, "lastError": "",
        "rpcStats": {"MTflnb": 4, "YDtwf": 21, "MypxBd": 2}
    },
    "captures": [
        {
            "id": "demo-1", "sig": "a1b2c3", "capturedAt": 1796883821531, "replay": False,
            "url": "https://accounts.google.com/devicephoneverification/_/DevicePhoneVerificationUi/data/batchexecute?rpcids=MTflnb&rt=c",
            "httpStatus": 200,
            "meta": {"rpcId": "MTflnb", "dsh": "S1075528913:1796882605074299",
                     "atTime": "2026/12/10 14:23:40", "fSid": "5594322241864725087"},
            "sms": {"ok": True, "phone": "+32460252261",
                    "message": "原样发送此消息。(RbAe0Btaqg24)",
                    "httprm": "4638442654126141000", "reason": ""}
        },
        {
            "id": "demo-2", "sig": "d4e5f6", "capturedAt": 1796883799531, "replay": False,
            "url": "https://accounts.google.com/devicephoneverification/_/DevicePhoneVerificationUi/data/batchexecute?rpcids=MTflnb&rt=c",
            "httpStatus": 200,
            "meta": {"rpcId": "MTflnb", "dsh": "S-654075131:1796886281732843",
                     "atTime": "2026/12/10 15:26:42", "fSid": "5594322241864725087"},
            "sms": {"ok": True, "phone": "+32460252055",
                    "message": "原样发送此消息。(9OLLWXMhrNaJ)",
                    "httprm": "4638442654126141000", "reason": ""}
        }
    ]
}

shim = (
    '<script>\nconst MOCK = ' + json.dumps(sample, ensure_ascii=False) + ';\n'
    'window.chrome = window.chrome || {};\n'
    'window.chrome.runtime = { sendMessage(msg, cb) {\n'
    '  let r = msg.type === "getState" ? MOCK\n'
    '        : msg.type === "setEnabled" ? { enabled: msg.value, hint: "已挂上钩子，并回放了页面缓存的 3 条请求。" }\n'
    '        : { ok: true };\n'
    '  setTimeout(function(){ cb(r); }, 0);\n'
    '} };\n</script>\n'
)

out = html.replace('<script src="../src/popup/popup.js"></script>', shim + '<script src="../src/popup/popup.js"></script>')
out = out.replace('<title>qr2msg</title>', '<title>qr2msg · 预览</title>')
(root / 'preview' / 'preview.html').write_text(out)
print('preview.html 已生成')
