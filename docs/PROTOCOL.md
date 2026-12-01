# DSH Web GUI 的 `/api` 协议（逆向记录）

> 全部是**实测**（对着 `127.0.0.1:57239` 一条条试出来的），不是从文档抄的。
> 版本口径：DSH 桌面端（web profile）2026-11 下旬的构建。升级后请按本文件重新对一遍。

---

## 1. 认证：自己签一个浏览器 cookie

GUI 的 `/api` 只认**签名 cookie**，启动令牌（`?token=`）只存在进程内存里、不落盘——所以别想着去抓 URL。

```
cookie 名 = "dsh-auth-" + base64url( sha256(authority) )
cookie 值 = "v1." + base64url(JSON payload) + "." + base64url( HMAC-SHA256(secret, body) )
payload   = { version: 1, authority: "127.0.0.1:57239", issuedAt, expiresAt }
```

- `authority` = `Host` 头，等价于 `new URL('http://' + host).host`
- `secret` 在 `~/.dsh/.credentials.yaml` 的 `client-connection/browser-session` 记录里，
  字段是 `payload.secret`，**base64url 编码的 32 字节**
- **关键坑**：HMAC 的 key 是**解码后的 32 字节**，不是那串 base64url 文本。用文本当 key 会一直 401。
- payload 里的 `version` 是 1；`expiresAt` 决定 cookie 生命期（默认 30 天）

---

## 2. 一元调用：`POST /api/<namespace>/<method>`

```json
{
  "type": "client-request",
  "rpcId": "任意字符串",
  "method": "session/list",
  "payload": { "args": { ... } }
}
```

响应：

```json
{ "type": "server-response", "rpcId": "...", "result": { "ok": true,  "value": ... } }
{ "type": "server-response", "rpcId": "...", "result": { "ok": false, "error": { "code": "...", "message": "...", "details": {...} } } }
```

**`args` 的形状每个方法都不一样**，由各包的 descriptor 决定：

| 方法 | args |
|---|---|
| `session/list` | `{ "_request": {} }` |
| `session/page` | `{ "request": { "address": { "kind": "session", "sessionId": "…" }, "throughSeq": N, "maxMessages": N } }` |
| `session/prompt` | `{ "request": { "requestId": "…", "sessionId": "…", "mode": "queue"\|"steer", "content": [{ "type":"text", "text":"…" }] } }` |
| `session/create` | `{ "request": { "cwd": "F:\\…" } }` |
| `session/cancel` | `{ "request": { "sessionId": "…" } }` |
| `session/modelCatalog` | `{}` |
| `session/selectModel` | `{ "request": { "sessionId": "…", "provider": "…", "model": "…" } }` |

**错误码很值钱**：

- `gateway/bad-request` —— 信封错，`details.issues` 会列出缺哪个字段
- `gateway/arguments-invalid` —— args 与 descriptor 不符，会直说 `missing "xxx"`
- `gateway/input-invalid` —— 字段内部结构不对
- `session/agent-busy` / `session/not-found` / `session/invalid-time-zone` …

**约束**：`session/page` 的 `throughSeq` 不能超过当前 cursor，否则
`gateway/bad-request: session page through seq N is past cursor M`。所以先 `session/list` 取 `asOfSeq` 再翻页。

---

## 3. 事件流：`ws://<authority>/api/remote.mux`

浏览器侧有两套东西走这条 WebSocket：`emit`（通知）和 `waterfall`（Host 等你回话）。

客户端 → 服务端（打开一条逻辑流）：

```json
{ "type": "open", "streamId": "events", "endpoint": "$events", "payload": { "args": {} } }
```

服务端 → 客户端：

```json
{ "type": "item", "streamId": "events", "value": { "type": "ready", "clientId": "…", "host": { "home": "C:\\Users\\…" } } }
{ "type": "item", "streamId": "events", "value": { "type": "emit", "event": "…", "args": [...] } }
{ "type": "item", "streamId": "events", "value": { "type": "waterfall", "event": "user-questions/request", "eventId": "…", "agentId": "…", "request": {…} } }
{ "type": "item", "streamId": "events", "value": { "type": "cancel", "eventId": "…" } }
```

回话（**不是 WebSocket**，是一次 HTTP POST）：

```
POST /api/$events/result
{ "clientId": "<ready 帧里的>", "eventId": "<waterfall 帧里的>",
  "outcome": { "kind": "result", "value": <你的答案> } }
```

也可以用 `{"kind":"rejected","error":{...}}` 明确拒绝，或 `{"kind":"next"}` 交给下一个 handler。

---

## 4. 两种瀑布流

### `user-questions/request`（模型提问）

```json
{ "questions": [ { "id": "q1", "header": "确认", "question": "…",
                   "options": [ { "label": "…", "description": "…" } ], "multiSelect": false } ] }
```

回：

```json
{ "answers": [ { "id": "q1", "selected": ["选项 label"] }, { "id": "q2", "custom": "自由文本" } ] }
```

一批里有多个问题时，**所有问题都要给答案**才会放行。

### `approval/request`（工具审批）

```json
{ "toolName": "write_file", "callId": "…", "reason": "…" }
```

回的是**字符串**，取值：

```
"allowed-once"   本次允许
"rejected"       拒绝
"cancelled"      取消
"unavailable"    无处理器
```

> 注意：如果你的审批策略是 `never`，Host 根本不会发这个 waterfall——这段代码永远等不到。

---

## 5. 会话事件形状（`session/page` 的 `records`）

```
{ "type": "event", "event": { "type": "user/message", "seq": 892, "time": 1796007945641,
    "data": { "content": [ { "type": "text", "text": "你好" } ],
              "source": { "kind": "user", "rpcId": "…" } } } }
```

`assistant/message` 的图片块长这样（**发图要用它**）：

```json
{ "type": "image", "attachment": { "attachmentId": "sha256:78c4…", "mediaType": "image/png",
  "width": 1130, "height": 626, "bytes": 42403, "name": "image.png" } }
```

附件实体在 `~/.dsh/attachments/v1/objects/<sha 前2位>/<完整 sha>`。

**注入内容也是 `user/message`**：`<system-reminder>`、`Time sampled …`、`Updated instructions from …`
——镜像时必须过滤，否则会把 4KB 的系统提示当成人话推到群里。

---

## 6. 端口与 profile 的坑

- 桌面端的 `webServer` 是 `listen(0)`：**端口每次启动现挑**（实测 `57239` → `46795`）。
  桥不写死端口，`dsh-port.mjs` 用 netstat + 签名 cookie 探测自动发现（见 PITFALLS 26）
- cookie 的签名体里含 `authority`，**端口一变必须重签**，否则 401
- `acp` profile 的 `session/list` 在本机会报 `Internal error`（和桌面端共享会话目录、格式不同），
  所以**别用 ACP 那条路做"列 GUI 会话"**，直接走 HTTP

---

## 7. 最小验证脚本

```powershell
# 只要这三步能过，协议就通了
node -e "…mint cookie…"   # 见 bridge/dsh-api.mjs 的 cookie()
curl -H "cookie: <上面那串>" http://127.0.0.1:57239/api        # 期望 401/404（说明服务在、cookie 被识别到但路径不存在）
node bridge.mjs --selfcheck
```

---

## 8. 卡片实体（cardkit）——局部更新 / 折叠面板

发一张"能增量更新"的卡，要用**卡片实体**而不是直接发卡片 JSON：

```http
POST /open-apis/cardkit/v1/cards
{ "type": "card_json", "data": "<卡片 JSON 字符串>" }
→ { "data": { "card_id": "7714..." } }
```

卡片 JSON 里两处关键：

```json
{
  "schema": "2.0",
  "config": { "streaming_mode": true, "update_multi": true },
  "body": { "elements": [
    { "tag": "markdown", "element_id": "md", "content": "正文" },
    { "tag": "collapsible_panel", "expanded": false,
      "header": { "title": { "tag": "markdown", "content": "🛠 3 次工具调用" } },
      "elements": [ { "tag": "markdown", "content": "..." } ] }
  ] }
}
```

发出去：`POST /im/v1/messages`，`msg_type: "interactive"`，
`content: "{\"type\":\"card\",\"data\":{\"card_id\":\"...\"}}"`。

之后只改某一个元素（正文或脚注），整张卡不重排：

```http
PUT /open-apis/cardkit/v1/cards/{card_id}/elements/{element_id}/content
{ "content": "...", "sequence": 7 }
```

收尾关掉流式（`settings` 必须是**字符串**）：

```http
PATCH /open-apis/cardkit/v1/cards/{card_id}/settings
{ "settings": "{\"config\":{\"streaming_mode\":false}}", "sequence": 99 }
```

踩过的三个坑：不开 `streaming_mode` → `300309`；`sequence` 不递增 → 拒绝；
`settings` 传对象 → `9499`，`PUT` → 404。

> 实测结论：即使用元素级更新，飞书客户端的重绘仍有明显顿挫（1.2s 一次"卡"），
> 想"丝滑"到终端那样不现实。真实项目里我们放弃了逐字流式，改成"完成即整卡推送 +
> 工具/思考折叠"。
