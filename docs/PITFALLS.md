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

## 交付前自检清单

- [ ] `node bridge.mjs --selfcheck` 全绿
- [ ] 计划任务 `Task To Run` 里路径完整（没有多余空格）
- [ ] 任务"上次结果"= 0（不是 `-196608`）
- [ ] 重启后 5 分钟内三个守护都起来
- [ ] 飞书发一句 → 有 OnIt 回执 → 卡片回复
- [ ] 群里没有 `<system-reminder>` 之类的噪音
- [ ] 桥挂掉 → 群里有「⚠️ 桥不健康」
- [ ] 杀掉 supervisor → 看门狗 5 分钟内拉回来
