// feishu-admin.mjs —— 飞书小工具（建群 / 列群）。密钥由 agent-secrets 注入。
//
//   node feishu-admin.mjs list
//   node feishu-admin.mjs create "DSH 镜像"

const APP_ID = 'cli_ab8121342c385cb9'
const BASE = 'https://open.feishu.cn/open-apis'

async function token() {
  const secret = process.env.FEISHU_APP_SECRET
  if (!secret) throw new Error('FEISHU_APP_SECRET 未注入')
  const res = await fetch(`${BASE}/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ app_id: APP_ID, app_secret: secret }),
  })
  const json = await res.json()
  if (json.code !== 0) throw new Error(`token ${json.code} ${json.msg}`)
  return json.tenant_access_token
}

async function api(tok, method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json; charset=utf-8' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return res.json()
}

const [cmd, ...rest] = process.argv.slice(2)

// 先校验子命令、再取密钥。顺序反了的话，连「没给参数」都会先抛
// FEISHU_APP_SECRET 未注入——用户看到的是异常栈，而不是本来写好的用法提示。
if (cmd !== 'list' && cmd !== 'create') {
  console.error('usage: node feishu-admin.mjs list | create "<名字>"')
  process.exit(2)
}

const tok = await token()

if (cmd === 'list') {
  const out = []
  let pageToken = ''
  for (;;) {
    const q = `?page_size=50${pageToken ? `&page_token=${pageToken}` : ''}`
    const r = await api(tok, 'GET', `/im/v1/chats${q}`)
    if (r.code !== 0) { console.error(JSON.stringify(r)); process.exit(1) }
    for (const item of r.data?.items ?? []) out.push({ chat_id: item.chat_id, name: item.name, mode: item.chat_mode })
    if (!r.data?.has_more) break
    pageToken = r.data.page_token
  }
  for (const c of out) console.log(`${c.chat_id}\t${c.name}`)
} else if (cmd === 'create') {
  const name = rest[0] || 'DSH 镜像'
  const r = await api(tok, 'POST', '/im/v1/chats?user_id_type=open_id', {
    name,
    description: '本机 DSH GUI 会话的只读镜像（dsh-bridge 推送）',
    chat_mode: 'group',
    chat_type: 'private',
  })
  if (r.code !== 0) { console.error(JSON.stringify(r)); process.exit(1) }
  console.log(JSON.stringify(r.data, null, 2))
}
