// dsh-events.mjs —— `/api/remote.mux` 上的事件流客户端（只用得到 $events 这一条）。
//
// 为什么需要它：`ask_user_question` 的回答不是 unary Remote，而是 Host 通过
// `user-questions/request` 瀑布流推给客户端、由客户端 resolve 的。协议在
// @deepseek-ai/dsh-api-gateway/src/stream-protocol.ts：
//   client → { type:'open', streamId, endpoint:'$events', payload:{ args:{} } }
//   server → { type:'item', streamId, value: <ready|emit|waterfall|cancel> }
//   回答   → POST /api/$events/result { clientId, eventId, outcome:{ kind:'result', value } }

import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { authCookie, AUTHORITY, call } from './dsh-api.mjs'

const KIT = (() => { try { return JSON.parse(readFileSync(new URL('./bridge-config.json', import.meta.url), 'utf8')) } catch { return {} } })()
const PROFILE_MODULES = join(KIT.dshHome || join(homedir(), '.dsh'), 'profiles', 'node_modules', 'x.js')
const require = createRequire(PROFILE_MODULES)
const WebSocket = require('ws')

/** 连上 mux、开 $events 流；每帧回调。返回 { close }。 */
export function openEventStream(onFrame, onLog = () => {}, onClose = () => {}) {
  const ws = new WebSocket(`ws://${AUTHORITY}/api/remote.mux`, { headers: { cookie: authCookie() } })
  let ready = false

  ws.on('open', () => {
    ws.send(JSON.stringify({ type: 'open', streamId: 'events', endpoint: '$events', payload: { args: {} } }))
  })
  ws.on('message', (raw) => {
    let msg
    try { msg = JSON.parse(raw.toString()) } catch { return }
    if (msg.type === 'error') {
      onLog(`mux error ${msg.streamId}: ${JSON.stringify(msg.error)}`)
      return
    }
    if (msg.type === 'end') {
      onLog(`mux stream ended (${msg.streamId})`)
      return
    }
    if (msg.type !== 'item') return
    const frame = msg.value
    if (!frame) return
    if (frame.type === 'ready') {
      ready = true
      onLog(`mux ready clientId=${String(frame.clientId).slice(0, 8)} home=${frame.host?.home || '?'}`)
    }
    onFrame(frame)
  })
  ws.on('close', () => { onLog('mux closed'); onClose() })
  ws.on('error', (err) => onLog(`mux error: ${err.message}`))

  return {
    get ready() { return ready },
    close() { try { ws.close() } catch {} },
  }
}

/** 把一次瀑布流的回答送回 Host。value 就是客户端 handler 本该 resolve 的值。 */
export async function resolveWaterfall(clientId, eventId, value) {
  return call('$events/result', { clientId, eventId, outcome: { kind: 'result', value } })
}

/** 拒绝一次瀑布流（让模型看到错误，而不是一直等）。 */
export async function rejectWaterfall(clientId, eventId, message) {
  return call('$events/result', {
    clientId,
    eventId,
    outcome: { kind: 'rejected', error: { name: 'Error', message } },
  })
}
