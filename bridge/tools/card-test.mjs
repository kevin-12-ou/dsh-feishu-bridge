// card-test.mjs —— 卡片能力自检（折叠面板 / 脚注）
//   node tools/card-test.mjs
const BASE = 'https://open.feishu.cn/open-apis'
const APP_ID = readConfig().feishuAppId || process.env.DSH_APP_ID || ''
const CHAT = process.env.DSH_CHAT_ID || 'oc_000000000000000000000000000000'

const token = await (async () => {
  const r = await fetch(`${BASE}/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ app_id: APP_ID, app_secret: process.env.FEISHU_APP_SECRET }),
  }).then(x => x.json())
  return r.tenant_access_token
})()

const card = {
  schema: '2.0',
  config: { update_multi: true },
  header: { template: 'blue', title: { tag: 'plain_text', content: '折叠面板测试' } },
  body: {
    elements: [
      { tag: 'markdown', content: '这是一段正文，下面是可折叠的区域。' },
      {
        tag: 'collapsible_panel',
        expanded: false,
        header: { title: { tag: 'markdown', content: '🛠 3 次工具调用（点我展开）' } },
        elements: [
          { tag: 'markdown', content: '1. `read_file` → ok' },
          { tag: 'markdown', content: '2. `pwsh Get-ChildItem` → ok' },
          { tag: 'markdown', content: '3. `apply_patch` → failed' },
        ],
      },
      { tag: 'markdown', content: "<font color='grey'>脚注：⏱ 20s · 用量 1.5M tok</font>" },
    ],
  },
}

const r = await fetch(`${BASE}/im/v1/messages?receive_id_type=chat_id`, {
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  body: JSON.stringify({ receive_id: CHAT, msg_type: 'interactive', content: JSON.stringify(card) }),
})
const j = await r.json()
console.log('send ->', r.status, j.code, j.msg, j.data?.message_id)
