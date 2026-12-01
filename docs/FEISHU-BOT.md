# 从零建一个企业飞书机器人（自建应用）

> 全程在 <https://open.feishu.cn/> 网页后台完成，不需要公网 IP、不需要服务器。
> 我们这套**不用事件订阅**（用轮询读群消息），所以不用配回调地址——这是它能在家用电脑上跑起来的关键。

---

## 1. 建应用

1. 打开 <https://open.feishu.cn/app> → **创建企业自建应用**
2. 名字随便（比如 `DSH`），头像随意
3. 建完进应用详情，记下 **App ID**（`cli_xxxxxxxx`）和 **App Secret**（点"显示"）

`App Secret` 是要保密的，后面会通过 `agent-secrets` 注入环境变量，**不要写进代码或聊天记录**。

## 2. 开启机器人能力

应用详情 → 左侧「添加应用能力」→ **机器人** → 启用。

没有这一步，`im/v1/messages` 发消息会报 `99991672`。

## 3. 开权限（scope）

左侧「权限管理」→ 搜索并逐个开通：

| Scope | 用途 | 必需性 |
|---|---|---|
| `im:message:send_as_bot` | 以机器人身份发消息（卡片/图片/文件都靠它） | **必需** |
| `im:message.group_msg` | 读群里的历史消息（轮询靠它） | **必需** |
| `im:chat:readonly` | 列群、拿 chat_id | 必需 |
| `im:resource` | 上传图片、文件 | 要用图片/发文件才需要 |
| `im:message.reactions:write_only` | 给消息贴"收到"表情 | 可选，但强烈建议 |
| `im:chat:create` | 让机器人自己建群 | 一般不用（手动建群更简单） |

> 每加一个权限，都要**创建新版本并发布**才生效（见第 6 步）。这一步最容易忘，
> 表现是"代码没错但一直 99991672 / 230027"。

## 4. 建群、把机器人拉进去

在你自己的飞书里建一个群（比如「DSH 镜像」），**只有你一个人**，然后：
群设置 → 群机器人 → 添加机器人 → 选你刚建的那个应用。

拿 `chat_id` 的两种办法：

- 群设置里看不到就直接用 API：
  ```powershell
  # 用 tenant_access_token 列群
  GET https://open.feishu.cn/open-apis/im/v1/chats?page_size=50
  ```
  返回里 `chat_id` 就是（`oc_` 开头）。
- 或者打开群 → 复制群链接，末尾那串也是。

## 5. 拿 App Secret 放进 secrets 管理器

这套代码通过 `agent-secrets` 注入密钥（也可以直接写环境变量，看你的 AI 怎么安排）：

```powershell
agent-secrets set feishu "<你的 App Secret>"
```

之后所有命令都是：

```powershell
agent-secrets run --env FEISHU_APP_SECRET=feishu -- node bridge.mjs --follow
```

## 6. 发布版本（每次改权限都要做）

左侧「版本管理与发布」→ **创建版本** → 填版本号（如 `1.0.1`）→ 申请发布。
企业自建应用通常需要**管理员审批**；自己是管理员就秒过。

> 权限没发布 = 旧权限继续生效。改了 scope 不发布，等于没改。

## 7. 验证

```powershell
# 1) 拿 token（成功即 App ID/Secret 正确）
POST https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal
     {"app_id":"cli_xxx","app_secret":"..."}

# 2) 读群消息（成功即 group_msg 权限到位）
GET https://open.feishu.cn/open-apis/im/v1/messages?container_id_type=chat&container_id=oc_xxx&page_size=1

# 3) 发条消息（成功即 send_as_bot 到位）
POST https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id
     {"receive_id":"oc_xxx","msg_type":"text","content":"{\"text\":\"hello\"}"}
```

三步都过，机器人就算搭好了。

## 8. 常见报错对照

| 报错 | 原因 |
|---|---|
| `99991672 Access denied. One of the following scopes is required: [...]` | 缺对应 scope，或加了但**没发布版本** |
| `230027 Lack of necessary permissions, ext=need scope: im:message.group_msg` | 读群消息的权限没开 |
| `230002 bot is not in the chat` | 机器人没被拉进群 |
| `99991400 / 9499` 之类 | token 过期或格式错（`Bearer ` 前缀漏了） |
| 建群失败 `im:chat:create` | 建群需要额外权限，且只能建"群主是机器人"的群——建议手动建 |

## 9. 安全提醒

- `allow_from` 一定要收紧成你自己的 `open_id`（不是 `*`）。cc-connect 这类桥有
  **卡片动作绕过白名单**的历史漏洞（CVE-2026-92801，1.5.1 之前），自研桥也要自己把关。
- App Secret 泄露 = 别人能用你的机器人发消息、读群消息。
- 群如果不止你一个人，等于把"能命令你电脑"的入口开放给了他们——先想清楚再拉人。
