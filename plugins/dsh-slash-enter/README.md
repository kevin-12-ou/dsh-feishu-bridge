# dsh-slash-enter

给 DSH（DeepSeek Harness）Web GUI 输入框补两个手势：

| 输入 | 行为 |
|---|---|
| `/` 然后直接回车 | **什么都不发**。不再把字面上的一个斜杠当作普通消息丢给模型 |
| `/steer 这句话` 然后回车 | 把「这句话」以 `mode: "steer"` **插进正在跑的这一轮**，而不是排队等下一轮 |
| `/st` | 菜单里出现「插话 steer」一行（可点选补全成 `/steer `） |

DSH 自带的东西这个插件不碰：`/` 命令菜单（含技能分组）、`/plan 一句话` 一行带参、Enter 排队 / `Ctrl/Cmd+Enter` 插话、"繁忙时的发送行为"设置项。

## 为什么需要它

1. **裸 `/` 漏发**：`ui-commands` 把空命令名解析成 `undefined`，整行落到普通 prompt 汇点，模型会收到一个字面 `/`。本插件在 trigger 管线里先认领这行并返回 `handled`：这次提交被丢弃，草稿和菜单都留在原地。
2. **按消息选择插话**：DSH 的 steer 只有快捷键和设置项两个入口，没有「这一条要插话」的写法。`/steer …` 用 claim 把正文按 steer 模式送出去。

## 安装

本目录就是插件包本体（目录名必须是包名）。它随 `dsh-feishu-bridge` 仓库一起分发，不单独发包。

1. 让 `~/.dsh/plugin-cache/dsh-slash-enter` 指向本目录（junction / symlink）
2. 编辑 `~/.dsh/profiles/<profile>/package.json`：
   - `dependencies` 增加
     ```json
     "dsh-slash-enter": "file:C:/Users/<you>/.dsh/plugin-cache/dsh-slash-enter"
     ```
   - `dsh.profile.bundles` 数组末尾增加 `"dsh-slash-enter"`
3. 让它能被解析到：`node_modules\dsh-slash-enter` 指向上面那个目录（junction / symlink，或直接 `pnpm install`）
4. **重启 DSH**：客户端模块清单是启动时写进 `index.html` 的，刷新页面不够。

> 改代码不用重启：`lib/client.js` 存盘后宿主下一次请求就发新 bundle，刷新页面即可（实测）。

## 卸载

1. 从 `dsh.profile.bundles` 和 `dependencies` 里删掉 `dsh-slash-enter`
2. 删掉 `node_modules\dsh-slash-enter`
3. 重启

## 验证情况

- **实测**（DSH `0.2.1-rc.2` / Windows，2026-12-10）：模块被列入启动模块清单；输入 `/st` 能搜到「插话 steer」；裸 `/` + 回车不再提交（会话 `asOfSeq` 与 `updatedAt` 均不变）；改 `lib/client.js` 后宿主直接发出新 bundle，不用重启 App。
- **单元**：`npm test`，9 组断言，覆盖认领、发送模式、空参、附件拒绝、发送失败、异常收敛、缺会话、菜单行出现条件、补全 token。删掉 `lib/client.js` 里任意一道守卫，对应断言会红。
- **未实测**：`/steer <文本>` 真正送达并插进运行中的一轮（要起一次真实模型调用，未在真实会话上跑）。发送依赖 `ctx.sessions.binding(id).session.prompt(content, mode)`，该方法在 0.2.1-rc.2 的客户端 bundle 里存在签名 `prompt(content, mode, signal, requestId)`，但这条路径没有公开文档。

## 已知限制

- **回车仲裁在命令判定之前**：菜单开着且有一行高亮时，回车会选中那一行，插件拦不到。所以本插件的菜单行只在**输入了字符后**才出现，避免抢掉空查询的默认高亮（DSH 默认把高亮放在第一条技能上）。
- 只打 `/steer` 不带空格就回车，会被自己的菜单行匹配并补全成 `/steer `（等价于自动补全），再补文字回车即可。
- 智能体**空闲**时 `steer` 会被 host 降级成普通的下一次发送（协议规定，best-effort）；跑着的时候才是真插话。
- 依赖 DSH 客户端内部契约：`ctx.inputTriggers.registerSource`、claim 的 `{ token, hint, submit }` 形状、`binding.session.prompt`。DSH 升级可能改动，`dsh.engines.dsh` 只写到 `>=0.2.1-rc.2`。

## 结构

```
lib/client.js       浏览器半（classic script，注册在 window.__ModuleLoader__，不是 ES module）
lib/index.js        宿主半，空壳（Cordis 需要一个 row 才能把包挂起来）
cordis.patch.yml    bundle patch：把这一行插进 web roster
test/harness.mjs    离线测试：假 window + 假 ctx，不需要 DSH / 浏览器
```

> `lib/client.js` **不能**写成 `export`。DSH 的客户端 loader 把这些 bundle 当 classic script 执行，`export` 是语法错误，会让整个 web 启动失败。

## License

MIT
