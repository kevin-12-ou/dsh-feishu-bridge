// tools/send-file.mjs —— 往桥配置的飞书群发一个文件。
//
// 用途：验证「文件能不能发」这条路（图片走 sendImage，文件走 /im/v1/files + msg_type=file）。
// 用法（必须经 agent-secrets 注入密钥）：
//   agent-secrets run --env FEISHU_APP_SECRET=feishu -- node tools/send-file.mjs "<文件路径>"
//
// 只读 bridge-config.json 取 chatId / appId，不碰 bridge-state.json，也不影响常驻的桥。

import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const CONFIG_PATH = join(HERE, '..', 'bridge-config.json')
const FEISHU_BASE = process.env.DSH_FEISHU_BASE || 'https://open.feishu.cn/open-apis'

function readConfig() {
  try {
    return JSON.parse(readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, ''))
  } catch (err) {
    throw new Error(`bridge-config.json 读不出来：${err.message}`)
  }
}

const filePath = process.argv[2]
if (!filePath) {
  console.error('用法: node tools/send-file.mjs "<文件路径>"')
  process.exit(2)
}
if (!existsSync(filePath)) {
  console.error(`文件不存在: ${filePath}`)
  process.exit(2)
}

const config = readConfig()
const chatId = process.env.DSH_CHAT_ID || config.chatId
const appId = process.env.FEISHU_APP_ID || config.feishuAppId
const secret = process.env.FEISHU_APP_SECRET
if (!secret) throw new Error('FEISHU_APP_SECRET 未注入')
if (!chatId) throw new Error('bridge-config.json 里没有 chatId')
if (!appId) throw new Error('bridge-config.json 里没有 feishuAppId')

const tokenRes = await fetch(`${FEISHU_BASE}/auth/v3/tenant_access_token/internal`, {
  method: 'POST',
  headers: { 'content-type': 'application/json; charset=utf-8' },
  body: JSON.stringify({ app_id: appId, app_secret: secret }),
})
const tokenJson = await tokenRes.json()
if (tokenJson.code !== 0) throw new Error(`tenant_access_token ${tokenJson.code} ${tokenJson.msg}`)
const token = tokenJson.tenant_access_token

const buf = readFileSync(filePath)
const form = new FormData()
form.append('file_type', 'stream')
form.append('file_name', basename(filePath))
form.append('file', new Blob([buf]), basename(filePath))

const upRes = await fetch(`${FEISHU_BASE}/im/v1/files`, {
  method: 'POST',
  headers: { authorization: `Bearer ${token}` },
  body: form,
})
const upJson = await upRes.json()
if (upJson.code !== 0) throw new Error(`upload file ${upJson.code} ${upJson.msg}`)
const fileKey = upJson.data.file_key
console.log(`uploaded: file_key=${fileKey} name=${basename(filePath)} bytes=${buf.length}`)

const sendRes = await fetch(`${FEISHU_BASE}/im/v1/messages?receive_id_type=chat_id`, {
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json; charset=utf-8' },
  body: JSON.stringify({ receive_id: chatId, msg_type: 'file', content: JSON.stringify({ file_key: fileKey }) }),
})
const sendJson = await sendRes.json()
if (sendJson.code !== 0) throw new Error(`send file ${sendJson.code} ${sendJson.msg}`)
console.log(`sent: message_id=${sendJson.data?.message_id} chat=${chatId}`)
