# 安装步骤（照着做，20 分钟）

> 前提：Windows、DSH 桌面端能打开、已经按 `FEISHU-BOT.md` 建好应用并把机器人拉进了群。

---

## 0. 先把 Node / Python 路径找出来

DSH 自带运行时，路径通常长这样（版本号可能不同）：

```
C:\Users\<你>\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe
C:\Users\<你>\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\pythonw.exe
C:\Users\<你>\AppData\Local\AgentSecrets\bin\agent-secrets.exe
```

找不到就用：

```powershell
Get-ChildItem "$env:USERPROFILE\.dsh\dsh-runtimes" -Recurse -Filter node.exe | Select-Object -First 3 FullName
Get-ChildItem "$env:USERPROFILE\.dsh\dsh-runtimes" -Recurse -Filter pythonw.exe | Select-Object -First 3 FullName
```

## 1. 放文件

把整个 `dsh-feishu-bridge` 丢到一个**不带空格**的路径下会更省事，比如 `D:\tools\dsh-feishu-bridge`。
（带空格也能跑，只是后面写计划任务时要小心引号。）

## 2. 填配置

```powershell
cd D:\tools\dsh-feishu-bridge\bridge
copy bridge-config.example.json bridge-config.json
notepad bridge-config.json
```

三个必填（第四行是**可选**的钉死项）：

| 字段 | 从哪来 |
|---|---|
| `feishuAppId` | 开放平台应用详情里的 `cli_xxx` |
| `chatId` | 镜像群的 `oc_xxx`（见 `FEISHU-BOT.md` 第 4 步） |
| `nodeExe` / `pythonwExe` / `agentSecretsExe` | 第 0 步查到的三个绝对路径 |
| `webPort` | **可以不填（写 `0` 或删掉）**：DSH 每次启动端口都不一样，桥会自己发现；想钉死才填 |

`sessionId` 留空 = 自动选"最近在跑的那条会话"；填了就固定那条。

## 3. 存密钥

```powershell
agent-secrets set feishu "<App Secret>"
```

## 4. 自检（不联网、不发消息）

```powershell
cd D:\tools\dsh-feishu-bridge\bridge
node bridge.mjs --selfcheck
```

期望最后一行 `31/31 passed`。

## 5. 先手动跑一次，看能不能读到会话

```powershell
agent-secrets run --env FEISHU_APP_SECRET=feishu -- node bridge.mjs --once
```

- 日志出现 `watching <sessionId> from seq N` = 认证和读会话都通了
- 出现 `connect ECONNREFUSED` = DSH 桌面端没开，或者端口不对
- 出现 `unauthorized` = cookie 签名不对（回去看 `PROTOCOL.md` 第 1 节的"关键坑"）

## 6. 让它常驻（无窗口）

```powershell
$pyw = "<第 0 步的 pythonw.exe>"
$dir = "D:\tools\dsh-feishu-bridge\bridge"

# supervisor：死了自己重启
Start-Process -FilePath $pyw -ArgumentList "`"$dir\supervisor.pyw`"" -WindowStyle Hidden

# 计划任务：每 5 分钟兜一次（注意用 Register-ScheduledTask，不要用 schtasks /TR）
Register-ScheduledTask -TaskName "dsh-bridge-watchdog" `
  -Action (New-ScheduledTaskAction -Execute $pyw -Argument "`"$dir\watchdog.pyw`"" -WorkingDirectory $dir) `
  -Trigger (New-ScheduledTaskTrigger -Once -At (Get-Date).Date.AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)) `
  -Settings (New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 5)) `
  -Force
```

验证：

```powershell
schtasks /Query /TN "dsh-bridge-watchdog" /V /FO LIST | Select-String "Task To Run","Last Result"
# Task To Run 应该是完整路径（没有多余空格），Last Result 应该是 0
```

## 7. 端到端验证

1. 飞书群里发「你好」
2. 那条消息上应该出现 **OnIt** 表情（5–10 秒内）
3. DSH 里那条会话应该出现你的消息
4. DSH 回复后，飞书群里出现卡片

四条都过就算装好了。

## 8. 日常维护

```powershell
node D:\tools\dsh-feishu-bridge\bridge\status.mjs   # 一眼看状态 + 日志尾巴
```

## 排错

先看 `PITFALLS.md` 的"交付前自检清单"，再看 `bridge\logs\` 和 `bridge\bridge.log`。

| 现象 | 先查 |
|---|---|
| 飞书发消息没反应 | DSH 桌面端还开着吗？`bridge.log` 里有没有 `inbound seq=accepted` |
| 有回执但没回复 | 会话是不是在忙（日志 `mode=steer`）；看 DSH 界面有没有卡在提问 |
| 卡片没出现 | 日志 `card2 failed` → 自动降级 v1；还失败就看飞书返回码 |
| 机器人不理人 | 飞书侧 `allow_from` / 群是否把机器人踢了 |
