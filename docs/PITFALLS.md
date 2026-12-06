# 踩过的坑（每条都烧过时间）

> 按"最容易再踩一次"排序。你的 AI 应该在动手前先读一遍，交付前逐条确认没踩。

---

## A. 进程与窗口

**1. `powershell.exe -WindowStyle Hidden` 在 Windows 11 上不隐藏窗口**
默认控制台宿主是 Windows Terminal，它不理这个参数。表现：计划任务每 5 分钟弹一个窗口，
用户被打断（我们因此被投诉一次）。
→ **用 `pythonw.exe` 启动 supervisor，子进程带 `CREATE_NO_WINDOW (0x08000000)`。**

**2. `schtasks /TR` 会把带空格的路径拆坏**
`powershell -File "F:\a b\x.ps1"` 存进去变成 `-File " F:\a b\x.ps1"`（多一个空格、少一个引号），
任务一启动就失败，退出码 `-196608`，**而且 `schtasks /Create` 会报 SUCCESS**。
→ **用 `Register-ScheduledTask -Action (New-ScheduledTaskAction ...)`。**

**3. `ONLOGON` 触发器需要管理员权限**
普通权限 `schtasks /Create /SC ONLOGON` 直接 `Access is denied`；被别人（高权限）建的同名任务，
普通权限也改不了。
→ 用 `/SC MINUTE /MO 5` 的看门狗代替；改不了的那条留个 shim 立刻退出。

**4. `HTTP_PROXY` 与 `http_proxy` 同时存在会让 `CreateProcess` 报"字典中的关键字重复"**
Windows 环境变量大小写不敏感，Node 的 `process.env` 会同时暴露两种写法，原样传给子进程就炸。
→ 传 env 前按大写去重。

**5. 别让飞书 API 走系统代理**
开机时本地代理往往还没起来，走代理会 `ConnectionRefused`，然后整个进程退掉（我们丢过一上午告警）。
→ 对 `open.feishu.cn` 用**显式空 ProxyHandler 直连**。

---

## B. 认证与协议

**6. cookie 的 HMAC key 是"解码后的 32 字节"，不是 base64url 文本**
用文本当 key → 永远 401，而且没有任何提示。

**7. `session/page` 的 `throughSeq` 不能超过当前 cursor**
超了报 `session page through seq N is past cursor M`。先 `session/list` 拿 `asOfSeq`。

**8. 每个方法的 `args` 形状都不一样**
靠错误信息试出来最快：`gateway/arguments-invalid` 会直接说 `missing "xxx"`。

**9. WebSocket 重连可能重复投递（社区踩坑）**
飞书事件是"至少一次"，自建长连接客户端在重连后容易重复处理。
→ 我们**不用事件订阅**，改成 HTTP 轮询 + 落盘水位（`lastTs` + 已处理 message_id）。

---

## C. 消息内容

**10. 注入内容也是 `user/message`**
`<system-reminder>` / `Time sampled …` / `Updated instructions from AGENTS.md` 都会被当成人话。
第一版没滤，往群里推了 4 条 4KB 的系统提示。
→ `renderRecord` 里按前缀过滤。

**11. 自己注入的消息会回声**
入站注入时给 `rpcId` 打前缀（`feishu:`/`selftest:`），出站时按前缀丢弃，否则你发一句群里出现两条。

**12. 飞书卡片要 `schema: "2.0"` 才渲染代码块**
v1 的 `lark_md` 会把 ``` 当普通文本。→ 先试 2.0，失败降级 v1。

**13. 卡片体积上限约 30KB**
长回复要按段落切块（我们按 2800 字切），标题带 `(1/3)`，别硬截断。

**14. 表情回执要 `im:message.reactions:write_only`**
没有这个 scope 会 `99991672`。降级要"失败一次就停"，否则每 5 秒一条日志。

---

## D. 状态与并发

**15. 两个写者抢同一个 state 文件**
`--once`/`--cmd-test` 和常驻进程各写各的快照，常驻进程下次写盘会把别人写的字段盖掉。
→ 写之前比 mtime，磁盘更新就先合并；或者干脆单写者。

**16. 状态损坏 → 历史洪水**
`lastSeq` 变 0 会把最近 20 条历史当新消息重推一遍。
→ 加 sanity 检查（`0 < lastSeq <= head`）+ 积压上限（超过 50 条只补最近 5 条）。

**17. 半个 JSON 文件**
覆盖写被强杀会留半个文件。→ 写 `.tmp` 再 `rename`（同盘原子）。

**18. 入站水位和主状态同生共死**
主状态一坏，水位也丢，于是"已处理到哪条"重置 → 漏消息或重复。
→ 水位单独存一个文件。

**19. 合并外部状态时把顺序写反了 → 同一条消息推 3 次（真事故）**
`writeState()` 里为了防"CLI 和守护互相覆盖"，写了 `Object.assign(内存对象, 磁盘旧内容)`——
如果 `state` 和 `target` 是同一个对象，这一步会把刚更新的 `lastSeq` 用磁盘旧值盖回去，
写盘后下一轮又把同一条当新消息推一遍。

```
01:54:11  pushed seq=3658
01:54:18  pushed seq=3658
01:54:26  pushed seq=3658
```

→ **两条一起上**：① 别在写盘前合并磁盘（要合并就先合并、后应用本进程修改）；
② 再加一道进程内守卫 `lastPushedSeq`，过滤用 `seq > max(state.lastSeq, lastPushedSeq)`，
**不依赖落盘是否成功**。

**教训**：为修一个开发期小毛病（两个进程抢 state），引入了生产期大毛病（重复推送）。
动状态同步逻辑前，先想清楚"谁的数据更新"。

---

## E. 权限语义

**19. `approval: ask` + 没人应答 = 静默挂死**
DSH 会发 `session/request_permission` 然后一直等。飞书端如果接不住这个请求，任务就停在那里，
表现是"发了没反应"（我们因此把所有越界操作都卡死过）。
→ 要么 `never`（不问），要么把审批 waterfall 接住（`approval/request`）。

**20. `danger-full-access` 等于没有任何围栏**
飞书里一句话就能改系统盘。群里有第二个人时，这就是把电脑交出去。
→ 单人群 + `allow_from` 收紧；或改 `workspace-write`。

**21. DSH 没有"自动模式"这个预设**
`auto` 是另一套 Auto review integration（需显式安装）。配置里只有
`read-only` / `workspace-write` / `danger-full-access` 三个"沙箱 + 审批"组合。

### F. 卡片进阶（实体 / 折叠 / 整卡替换的手感）

**22. 整卡 PATCH 会"卡"，而且高频更新会打断客户端动画**
`PATCH /im/v1/messages/{id}` 是**整卡替换**：客户端要重算高度、重排版、重绘。
1.2 秒一次意味着"上一次绘制还没结束就被下一次打断"，看起来一顿一顿的（实测被用户否掉）。

→ 要么用**卡片实体 + 元素级更新**（见 23），要么干脆别做流式，改**分块发消息**。

**23. 卡片实体做局部更新，必须建卡时打开 streaming mode**
`POST /cardkit/v1/cards` 里 `config.streaming_mode: true`，否则
`PUT /cardkit/v1/cards/{card_id}/elements/{element_id}/content` 返回：

```
{ "code": 300309, "msg": "ErrMsg: streaming mode is closed" }
```

元素上要有 `element_id`，每次更新的 `sequence` 必须严格递增。收尾关流式要用**字符串**：

```
PATCH /cardkit/v1/cards/{card_id}/settings
{ "settings": "{\"config\":{\"streaming_mode\":false}}", "sequence": N }
```

传对象会报 `9499 Invalid parameter type in json: Settings`，`PUT` 同路径直接 404。

**24. 想"能看到但不刷屏"，折叠面板是唯一像样的解法**
卡片 2.0 的 `collapsible_panel`（`expanded: false`）能把工具调用、思考过程收起来，
一行标题显示数量，点开才展开。比"全量推送"和"完全不推"都强。

**25. DSH 没有"删除会话"的 API**
`session/*` 里没有 delete，`workspace/delete` 删的是**工作区**。
能做的只有 `workspace/archiveSession` / `unarchiveSession`（归档 = 从列表隐藏，文件还在）。
真要物理删除得动 `~\.dsh\sessions\` 目录，会破坏会话索引，不建议。

---

## G. 两个"重启就废"的坑（2026-12-01 各踩一次）

**26. DSH 的 Web 端口是**每次启动现挑**的，写死必瞎**

desktop host 里 `webServer` 用 `listen(0)`，端口由系统分配（实测：`57239` → 重启后 `46795`）。
桥要是写死一个端口，DSH 一重启就只剩这个循环：

```
mux error: connect ECONNREFUSED 127.0.0.1:57239     ← 每 5 秒一次，一直刷
error: fetch failed (连续 153 次)
```

而**用户那边看到的只是"我在飞书发消息，它不回了"**——没有任何提示指向端口。

反过来，自动发现上线后的实测（2026-12-01 22:00 前后）：DSH 重启、端口 `46795` → `23920`，
**没人动过配置**，桥自己接回来了：

```
13:58:38  error: 没有找到活着的 DSH（试过 3080, 9080, …, 59188）(连续 1 次)   ← 这 30 秒里 DSH 正在启动
13:59:06  mux ready clientId=b1e11c59
```

→ 三种做法，从差到好：
1. 写死端口（最早的做法）——重启就废；
2. 钉死端口 + 让 DSH 也监听固定端口——治标，DSH 那次没监听成功你就连不上了；
3. **自动发现**（现在用的）：`netstat -ano` 找 `127.0.0.1` 的 LISTENING，
   拿签名 cookie 逐个打 `POST /api/session/list`，只有真 DSH 会回
   `{"result":{"ok":true,...}}`；缓存上一次的端口并优先试它。
   连不上（`ECONNREFUSED` / `fetch failed`）就重新发现一次再重试，**不需要人工介入**。

细节点，全是实测出来的：

- **cookie 里签了 authority**，端口一换必须重签（`{version, authority, issuedAt, expiresAt}` 的 HMAC），
  否则 401。所以 cookie 要按 authority 缓存，不能全局缓存一个。
- **同一个 home 下可能还开着一个 `dsh --profile web`（默认 3080）**，它也是合法 DSH，
  会话列表里也有同一条会话。判据别用"有没有这条会话"，用 netstat 里现成的数据：
  **谁的对端进程是 `DeepSeekRuntime.exe`**（GUI 的 renderer / network service 连着一个，
  命令行实例一个都没有）。拿不到进程名时也别排除端口，全量并行探测即可。
- **探测要并行、超时给宽**：串行探测会被机器上别的 loopback 服务（声卡驱动、加速器、
  游戏反作弊）拖到几十秒；而 DSH 自己的 `session/list` 在 180 条会话时要 3～4 秒，
  超时给 3 秒会把"慢"误判成"不在"。

**27. 会话日志的帧结构一错，整个会话就从列表里消失**

DSH 的会话文件是**多个 zstd 帧首尾相接**，硬性要求**第 0 帧恰好是那一行 header**
（`dsh-session-persistence-jsonl` 的 `assertZstdHeaderFrame`）。
任何"整文件解压→重新压成一整帧→写回"的脚本（最常见的批量打补丁手法）都会得到：

```
corrupt Zstandard session log: header frame failed validation:
first frame is not exactly one header line
```

后果不是"打不开文件"，而是**这条会话直接从 `session/list` 里消失**（列表读取碰到就跳过），
GUI 里看起来像"聊天记录没了"，飞书镜像也一起哑掉。**字节内容其实完好**，只是帧边界错了。

→ 重写照抄 DSH 的切法：第 1 帧只放 header 一行，其余按**整行**切块再压，每帧独立可解。
   修旧文件时先按魔数 `28 B5 2F FD` 逐帧扫出来、把所有明文拼回去，再按上面的规则重新切帧；
   写盘前校验"重排前后明文逐字节相同"，并且留 `.bak-*` 备份。
   成品工具：`bridge/tools/reframe.mjs`（`--check` 体检 / `--fix <id前缀> --apply` / `--fix-all --apply`）。

**28. 两个坑会互相掩盖**

端口错着的时候，桥根本读不到会话 —— 于是"会话日志坏了"这件事**根本不会出现在日志里**。
排查顺序要固定：**先确认能连上（端口）→ 再确认这条会话读得出来（帧结构/事件类型）→ 最后才是业务逻辑**。
只修一个，另一个会立刻把症状换成新的（我们这次就是这样：端口修好之后才发现会话读不出来）。

**29. 配置文件带 BOM → 配置静默变空 → 飞书报 `10003 invalid param`**

`bridge-config.json` 用 PowerShell 5.1 的 `Set-Content -Encoding UTF8` 改过就会**带 BOM**，
`JSON.parse` 直接抛。旧代码 `catch { return {} }` 把错误吞了，于是 app_id / chat_id 全空，
飞书只回一句 `tenant_access_token 10003 invalid param`——看起来像"密钥错了"，其实是"配置没读到"。

→ 两处都改：读配置时 `replace(/^\uFEFF/, '')`，**并且解析失败要打一行日志**，不要静默降级。
   写文件用 `[System.IO.File]::WriteAllText(path, text, New-Object System.Text.UTF8Encoding($false))`。

**30. 代码里别留真实的 `cli_` / `oc_` / 会话 id**
要发公开仓库，就得让 `feishuAppId` / `chatId` **只能从配置或环境变量来**，缺了直接打日志说明缺哪个。
我们之前把 app_id 和群 id 写死在代码里，等于把自己的应用和群一起公开了（已改，但 git 历史里还在）。

**31. 连接成功 ≠ 连对实例（2026-12-04 这次"飞书又掉了"）**

现象：飞书发消息毫无反应；日志里只有一句反复刷的

```
error: session session-xxxx… not found in list (连续 1524 次)
```

端口、连接、`session/list` **全都是好的**——所以第一版排查思路（看端口对不对）完全指错了方向。

根因：DSH 重启那几秒，桌面实例还没起来（或 `session/list` 冷启动超时），而机器上**还开着另一个 DSH**
（命令行 `dsh --profile web`，默认 3080，来自另一个 checkout）。发现逻辑挑中了它：
连接正常、`session/list` 回 `ok:true`，只是**它的会话列表里没有你要的那条**（不同 DSH_HOME / 旧版本）。
而桥只在**传输层**失败（`ECONNREFUSED` / `fetch failed`）时才重新发现——传输一直是成功的，
于是桥就永久钉在那个错实例上，每 5 秒报一次"找不到会话"，一直到有人手动重启。

→ 判据改成**语义级**：知道要跟哪条会话时，只接受「会话列表里有这条会话」的实例：
`discoverAuthority({ requireSession: true })`。全都不是就干脆报
`活着的 DSH 里没有一条包含会话 X（3080（184 条会话，非桌面实例）、64217（0 条会话）…）`，然后每 5 秒重试——
**宁可等，也别连错**。另外 `pump` 发现实例变了（`pickSession` 换过端口）要顺手重连事件流，
否则那台错实例上的 mux 也是错的，提问/审批永远收不到。

两个附带教训：
- **告警发了但没人看懂**：这 2.5 小时里桥每 10 分钟往群里发了一张「⚠️ 桥不健康」，一共 11 张，
  正文只有 `session … not found in list`——用户看到的是"桥坏了"，看不出"连错实例"。
  错误信息必须自带**可执行的下一步**，而不是复述异常。
- **降级要显式**：`selectAuthority` 里"没有目标会话时退而求其次"只应该在没有配置 `sessionId` 时生效；
  配了就必须严格（自检里有 4 条断言盯着这个，删掉 `requireSession` 就会红）。

## H. 跑久了才暴露的三个坑（2026-12-04）

**32. 飞书 `tenant_access_token` 两小时过期，缓存不刷新 = 所有发送静默失败**
桥如果把 token 只取一次存着，跑到第 3 小时所有 `sendCard` 都会返回 `99991663`——
而 GUI 那边还在正常生成回复，表现就是"桥在工作但不回话"。
→ 缓存带 TTL（90 分钟），并在遇到 `99991663/99991668` 时作废缓存、下一轮重取。

**33. 启动阶段抛异常 → 进程退出 → supervisor 重启 → 失败计数清零 → 告警永远不响**
`const token = await feishuToken()` 写在循环外，网络一抖进程就退。supervisor 15 秒后拉起，
`failures` 从 0 开始计——于是"连续 6 次失败就喊人"这条分支**永远到不了**。
实测重启了 **54 次**，用户一条提示都没收到。
→ 启动阶段所有可能失败的调用都要 try/catch，把失败留给主循环去累计。

**34. 测试脚本别拿生产 sessionId 当靶子**
"模拟 DSH 掉线"的测试直接用了真实会话 id，结果把一条假消息
（`掉线期间发的测试消息`）灌进了真人对局，用户一脸问号。
→ 测试先 `session/create` 建一条 `_tmp` 会话当靶子，用完 `archiveSession`；
另外"制造 DSH 不可达"要用 `DSH_WEB_AUTODISCOVER=0` + 死端口，
否则自动发现会绕过你设的死端口，测试等于没测。

---

## I. 两个「零报错静默失效」（2026-12-05 / 12-06 各踩一次）

同一副面孔：**猜错了会话状态或字段名，程序不报错，结果全丢**。

**35. 换了会话，出站一条都不推（还什么错都不报）**
群里发 `new chat` 之后，飞书这边像"没回复"：日志里一条 `pushed` 都没有，
进程死了？没有——入站照常 `inbound accepted`，`lastSeq` 也从 2 一路涨到 222。
根因是防重推用的进程内游标 `lastPushedSeq`（还停在旧会话的 2066）没跟着换会话归零。
新会话 seq 从 1 数起，过滤条件 `seq > max(state.lastSeq, lastPushedSeq)` 恒假 →
整段被当成"已推过"；`fresh` 为空那条分支又把 `lastSeq` 抬到 head，于是"状态看起来一切正常"。
→ 进程内游标必须和它所属的会话绑在一起（`lastPushedSid`），换会话就归零。
代价也要认：断掉的那段**补不回来**（`session/page` 只取头部 50 条，窗口已经过去）。

**36. 工具面板永远「（0 成功）」，每条工具前面没有 ✅ 也没有 ❌**
`tool/result` 配 `tool/call` 时用了 `data.callId`、判成败用了 `data.error`，
而 DSH 实际发的是 `data.message.toolCallId` + `data.message.isError`：
`index.get(undefined)` 永远取不到 → 每个工具 `ok` 都是 `null` → 卡片把
`ok === true` 的个数直接印成"（N 成功）"，于是一律 0。
→ `callId` 依次回退 `data.callId / data.toolCallId / message.toolCallId /
message.source.callId`，成败读 `message.isError`；**成败未知时干脆不写"成功数"**。
更值得记的是：测试夹具当时写的是 `data:{callId,error}`，等于替错误猜测背书，
所以 31 个测试全绿而线上全错。→ 夹具要抄**真实报文**（从会话记录里抓一段贴进去）。

---

## 交付前自检清单

- [ ] `node bridge.mjs --selfcheck` 全绿
- [ ] **重启 DSH 之后**：桥日志里是 `dsh 127.0.0.1:<新端口>（自动发现…）`，不是 `ECONNREFUSED`
- [ ] **机器上还开着别的 DSH 时**：桥不会连到那台去（日志里是「没有一条包含会话」而不是 `not found in list`）
- [ ] `node tools/find-dsh-port.mjs` 能报出正确端口（排障用）
- [ ] 计划任务 `Task To Run` 里路径完整（没有多余空格）
- [ ] 任务"上次结果"= 0（不是 `-196608`）
- [ ] 重启后 5 分钟内三个守护都起来
- [ ] 飞书发一句 → 有 OnIt 回执 → 卡片回复
- [ ] 群里发 `new chat` 换个会话 → 下一句**仍然有卡片**（换会话不该哑掉）
- [ ] 工具面板里「成功 + 失败」对得上工具总数；对不上时宁可不写成功数
- [ ] 群里没有 `<system-reminder>` 之类的噪音
- [ ] 桥挂掉 → 群里有「⚠️ 桥不健康」
- [ ] 杀掉 supervisor → 看门狗 5 分钟内拉回来
