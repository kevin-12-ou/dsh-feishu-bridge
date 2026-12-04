// mock-feishu.mjs —— 假飞书，用来验证"桥出问题会不会真的喊一声"，不打扰真人。
//
//   node mock-feishu.mjs <port> <dumplog>
//
// 记录每一条发出的消息到 dumplog（一行一个 JSON），并实现桥用到的那几个接口。

import { appendFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'

const port = Number(process.argv[2] || 57999)
const dump = process.argv[3] || 'mock-feishu.jsonl'
writeFileSync(dump, '')

const reply = (res, body, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

const server = createServer((req, res) => {
  let body = ''
  req.on('data', (c) => { body += c })
  req.on('end', () => {
    const url = new URL(req.url || '/', 'http://x')

    if (url.pathname === '/auth/v3/tenant_access_token/internal') {
      return reply(res, { code: 0, tenant_access_token: 'mock-token', expire: 7200 })
    }
    if (url.pathname === '/bot/v3/info') {
      return reply(res, { code: 0, bot: { open_id: 'ou_mock_bot' } })
    }
    if (url.pathname === '/im/v1/messages' && req.method === 'GET') {
      // MOCK_MESSAGES：让测试能"收到"一条真人消息（默认空）
      let items = []
      if (process.env.MOCK_MESSAGES) {
        try { items = JSON.parse(process.env.MOCK_MESSAGES) } catch {}
      }
      return reply(res, { code: 0, data: { items, has_more: false } })
    }
    if (url.pathname === '/im/v1/messages' && req.method === 'POST') {
      let parsed = {}
      try { parsed = JSON.parse(body) } catch {}
      appendFileSync(dump, JSON.stringify({ at: Date.now(), kind: 'message', msg_type: parsed.msg_type, content: parsed.content }) + '\n')
      return reply(res, { code: 0, data: { message_id: 'om_mock_' + Date.now() } })
    }
    if (url.pathname === '/im/v1/images') {
      appendFileSync(dump, JSON.stringify({ at: Date.now(), kind: 'image_upload' }) + '\n')
      return reply(res, { code: 0, data: { image_key: 'img_mock' } })
    }
    if (url.pathname === '/im/v1/files') {
      appendFileSync(dump, JSON.stringify({ at: Date.now(), kind: 'file_upload' }) + '\n')
      return reply(res, { code: 0, data: { file_key: 'file_mock' } })
    }
    if (/\/reactions$/.test(url.pathname)) {
      // 模拟缺权限，顺便验证"失败一次就停"的降级
      return reply(res, { code: 99991672, msg: 'mock: scope missing' })
    }
    reply(res, { code: 0, data: {} })
  })
})

server.listen(port, '127.0.0.1', () => console.log(`mock feishu on ${port} -> ${dump}`))
