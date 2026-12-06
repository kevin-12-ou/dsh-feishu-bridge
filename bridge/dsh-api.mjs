// dsh-api.mjs —— 调本机 DSH Web GUI 的 /api（只读封装）。
//
// 认证：自己签一个浏览器 cookie（密钥在 ~/.dsh/.credentials.yaml 的
// client-connection/browser-session 记录里，解出来的 32 字节就是 HMAC key）。
// 传输：POST /api/<namespace>/<method>，信封 {type:'client-request', rpcId, method, payload:{args}}。
// 细节见 README.md。

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { signCookie, discoverAuthority } from './dsh-port.mjs'

// DSH 的端口是每次启动现挑的（desktop host 用 listen(0)），所以这里**不能**写死。
// 解析顺序见 dsh-port.mjs：env DSH_WEB_PORT → bridge-config.json 的 webPort → 自动发现。
// 端口变了（DSH 重启）时，call() 会重新发现并重签 cookie 再重试一次。
const HERE = dirname(fileURLToPath(import.meta.url))

function readConfigFile() {
  for (const p of [process.env.DSH_CONFIG, join(HERE, 'bridge-config.json')]) {
    if (!p) continue
    try { return JSON.parse(readFileSync(p, 'utf8')) } catch {}
  }
  return {}
}

const CONFIG = readConfigFile()
/** 自动发现开关：测试里要模拟「DSH 真的挂了」时必须关掉，否则钉死的死端口会被发现逻辑绕过。 */
const AUTODISCOVER = process.env.DSH_WEB_AUTODISCOVER !== '0'
/** 显式钉死的 authority；空串表示靠自动发现。 */
const PINNED = (() => {
  const host = process.env.DSH_WEB_HOST || CONFIG.webHost || '127.0.0.1'
  const raw = process.env.DSH_WEB_PORT ?? CONFIG.webPort
  const port = Number(raw)
  return raw !== undefined && raw !== null && raw !== '' && Number.isFinite(port) && port > 0 ? { host, port } : null
})()

/** 会话 id：自动发现时用来在多个 DSH 实例里挑「有这条会话」的那个。 */
let wantSessionId = process.env.DSH_SESSION || CONFIG.sessionId || ''

let resolved = null // { host, port, via: 'pin' | 'known' | 'auto' }
const cookieCache = new Map()

export function authority() {
  if (resolved) return `${resolved.host}:${resolved.port}`
  if (PINNED) return `${PINNED.host}:${PINNED.port}`
  return '127.0.0.1:0' // 还没解析出来（只有解析前的日志会看到）
}

export function authorityInfo() { return resolved }

/** 让调用方能声明"这条会话必须在对面的 DSH 里"（发现阶段做区分用）。 */
export function expectSession(sessionId) { if (sessionId) wantSessionId = sessionId }

function cookieFor(authorityText) {
  const hit = cookieCache.get(authorityText)
  if (hit) return hit
  const cookie = signCookie(authorityText)
  cookieCache.set(authorityText, cookie)
  return cookie
}

export function authCookie() { return cookieFor(authority()) }

/**
 * 确保 authority 可用；force 时重新发现（端口可能被 DSH 重启换了）。
 * `requireSession`：只接受「会话列表里有目标会话」的实例——机器上可能同时开着
 * 另一个 DSH（连接完全正常，就是没有这条会话），不要求的话会一直报
 * `session xxx not found in list`。
 * @param {{force?:boolean, requireSession?:boolean, log?:(s:string)=>void}} opts
 */
export async function ensureAuthority(opts = {}) {
  const { force = false, log = () => {} } = opts
  // 知道要跟哪条会话时，默认就只认「有这个会话」的实例：
  // 否则 DSH 正在启动的那几秒里，桥会连上机器上另一个 DSH 实例，
  // 然后一直报 session ... not found in list（0026-2 那次事故）
  const requireSession = opts.requireSession ?? Boolean(wantSessionId)
  if (resolved && !force) return resolved

  // 钉死的端口先直接试一次：能通就不必去扫端口（也保证钉死的行为可预期）
  if (PINNED) {
    const probe = await probeAuthority(`${PINNED.host}:${PINNED.port}`, requireSession ? wantSessionId : '')
    const usable = probe.ok && (!requireSession || probe.hasSession)
    if (usable) {
      if (!resolved || resolved.port !== PINNED.port) log(`dsh ${PINNED.host}:${PINNED.port}（钉死：${process.env.DSH_WEB_PORT !== undefined ? 'DSH_WEB_PORT' : 'config.webPort'}）`)
      resolved = { host: PINNED.host, port: PINNED.port, via: 'pin', hasSession: probe.hasSession }
      return resolved
    }
    if (probe.ok && requireSession) log(`钉死的 ${PINNED.host}:${PINNED.port} 在，但里面没有会话 ${wantSessionId}，转自动发现`)
    else if (!AUTODISCOVER) throw new Error(`dsh ${PINNED.host}:${PINNED.port} 连不上（已按 DSH_WEB_AUTODISCOVER=0 关掉自动发现）`)
    else log(`钉死的 ${PINNED.host}:${PINNED.port} 连不上，转自动发现（DSH 重启会换端口，钉死的值可能过期）`)
  }
  if (!AUTODISCOVER) throw new Error('没有可用的 dsh 端口（自动发现已关闭）')

  const knownPort = resolved?.port || 0
  const found = await discoverAuthority({ knownPort, sessionId: wantSessionId, requireSession, log })
  const moved = !resolved || resolved.port !== found.port
  resolved = { host: '127.0.0.1', port: found.port, via: resolved ? 'known' : 'auto', hasSession: found.hasSession }
  // 只在「换了端口 / 第一次发现」时记一行，免得每 5 秒重连都往日志里灌一条
  if (moved) log(`dsh 127.0.0.1:${found.port}（自动发现${found.hasSession ? '，有目标会话' : ''}）`)
  return resolved
}

/** 只探测一个 authority：连得上吗？里面有目标会话吗？ */
async function probeAuthority(authorityText, sessionId = '') {
  try {
    const res = await fetch(`http://${authorityText}/api/session/list`, {
      method: 'POST',
      headers: { cookie: cookieFor(authorityText), 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'probe', method: 'session/list', payload: { args: { _request: {} } } }),
      signal: AbortSignal.timeout(10000),
    })
    if (!res.ok) return { ok: false, hasSession: false }
    const json = await res.json().catch(() => null)
    if (json?.result?.ok !== true) return { ok: false, hasSession: false }
    const items = json.result.value?.items ?? []
    return { ok: true, hasSession: sessionId ? items.some(s => (s.sessionId ?? s.id) === sessionId) : false, count: items.length }
  } catch { return { ok: false, hasSession: false } }
}

function isTransportError(err) {
  if (!err) return false
  const code = err.code || err.cause?.code
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EHOSTUNREACH' || code === 'ETIMEDOUT') return true
  return /fetch failed|socket hang up|other side closed/i.test(String(err.message || ''))
}

let rpcSeq = 0

async function rpc(authorityText, method, args) {
  const rpcId = `bridge-${process.pid}-${++rpcSeq}`
  const res = await fetch(`http://${authorityText}/api/${method}`, {
    method: 'POST',
    headers: { cookie: cookieFor(authorityText), 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } }),
  })
  const text = await res.text()
  let msg
  try { msg = JSON.parse(text) } catch { throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`) }
  const result = msg.result ?? {}
  if (!result.ok) {
    const err = result.error ?? {}
    const e = new Error(`${err.code}: ${err.message}`)
    e.code = err.code
    e.details = err.details
    throw e
  }
  return result.value
}

/**
 * One unary Remote call. Resolves to result.value or throws with code/message.
 * 传输层挂了（DSH 重启换了端口 / 关了一会儿）→ 重新发现端口 + 重签 cookie，再试一次。
 * 只重试一次：真下线了就按失败上报，不在这儿转圈。
 */
export async function call(method, args) {
  const current = await ensureAuthority()
  try {
    return await rpc(`${current.host}:${current.port}`, method, args)
  } catch (err) {
    if (!isTransportError(err)) throw err
    const next = await ensureAuthority({ force: true })
    return rpc(`${next.host}:${next.port}`, method, args)
  }
}

export async function listSessions() {
  const out = await call('session/list', { _request: {} })
  return out.items ?? out
}

/** Admit one prompt (M2 write path). `requestId` makes retries idempotent. */
export async function promptSession(sessionId, text, requestId, mode = 'queue') {
  return call('session/prompt', {
    request: {
      requestId,
      sessionId,
      mode,
      content: [{ type: 'text', text }],
    },
  })
}

export async function createSession(cwd, sessionId) {
  return call('session/create', { request: { cwd, ...(sessionId ? { sessionId } : {}) } })
}

/** 中止当前这一轮（人在飞书、这轮卡住时的逃生口）。 */
export async function cancelSession(sessionId) {
  return call('session/cancel', { request: { sessionId } })
}

/** 给会话改名。 */
export async function renameSession(sessionId, title) {
  return call('session/rename', { request: { sessionId, title } })
}

/** 归档 / 取消归档（DSH 没有"删除会话"的 Remote，归档就是隐藏）。 */
export async function archiveSession(sessionId) {
  return call('workspace/archiveSession', { request: { sessionId } })
}

export async function unarchiveSession(sessionId) {
  return call('workspace/unarchiveSession', { request: { sessionId } })
}

/** 可选模型目录（provider / model / 能力）。 */
export async function modelCatalog() {
  return call('session/modelCatalog', {})
}

/** 给会话换模型。 */
export async function selectModel(sessionId, provider, model, reasoningEffort) {
  return call('session/selectModel', {
    request: { sessionId, provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) },
  })
}

export async function pageSession(sessionId, throughSeq, maxMessages) {
  const out = await call('session/page', {
    request: {
      address: { kind: 'session', sessionId },
      throughSeq,
      maxMessages,
    },
  })
  return out.records ?? []
}

/** Injected runtime context is delivered as user/message too -- never forward it. */
function isInjected(text) {
  return (
    text.startsWith('<system-reminder>') ||
    text.startsWith('Instructions from:') ||
    text.startsWith('Current runtime context.') ||
    /^Time sampled\b/.test(text) ||
    /^Elapsed since\b/.test(text) ||
    text.startsWith('Updated instructions from')
  )
}

/**
 * M2 写回的消息，GUI 里也会落成一条 user/message（source.kind 仍是 "user"，
 * 只有 rpcId 是我们自己造的 `feishu:<message_id>`）。这种消息是用户在飞书里
 * 亲手打的，再推回飞书就是重复，必须过滤。
 */
export const SELF_RPC_PREFIXES = ['feishu:', 'selftest:']
function isSelfInjected(source) {
  const rpcId = source?.rpcId
  return typeof rpcId === 'string' && SELF_RPC_PREFIXES.some(p => rpcId.startsWith(p))
}

/** Pull the text out of one SessionWireEvent-like record, or null if it has none. */
export function renderRecord(record) {
  const ev = record?.event
  if (!ev) return null
  if (ev.type === 'user/message') {
    const kind = ev.data?.source?.kind
    if (kind !== undefined && kind !== 'user') return null
    if (isSelfInjected(ev.data?.source)) return null
    const text = (ev.data?.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('\n').trim()
    if (!text || isInjected(text)) return null
    return { role: 'user', text, seq: ev.seq, time: ev.time }
  }
  if (ev.type === 'assistant/message') {
    const blocks = ev.data?.message?.content ?? []
    const text = blocks.filter(c => c.type === 'text').map(c => c.text).join('\n').trim()
    const reasoning = blocks.filter(c => c.type === 'reasoning').map(c => c.text).join('\n').trim()
    const images = blocks.filter(c => c.type === 'image' && c.attachment).map(c => ({
      attachmentId: c.attachment.attachmentId,
      mediaType: c.attachment.mediaType,
      name: c.attachment.name,
      bytes: c.attachment.bytes,
    }))
    if (!text && images.length === 0) return null
    return { role: 'assistant', text, reasoning, seq: ev.seq, time: ev.time, images }
  }
  return null
}

/** 把工具调用参数压成一行人话，别把原始 JSON 甩到飞书上。 */
export function describeToolCall(name, raw) {
  let args = {}
  try {
    args = typeof raw === 'string' ? JSON.parse(raw) : (raw || {})
  } catch {
    return String(raw || '').replace(/\s+/g, ' ').slice(0, 60)
  }
  const str = (v) => (typeof v === 'string' ? v : '')
  const shortPath = (p) => {
    const parts = str(p).split(/[\\/]/).filter(Boolean)
    return parts.slice(-2).join('/')
  }
  const firstLine = (s) => str(s).split(/\r?\n/)[0].replace(/\s+/g, ' ').trim()
  // `$node="C:\..."; Set-Location x` 这种前缀对看的人没意义，去掉再说
  const stripAssign = (s) => s.replace(/^(\$\w+\s*=\s*("([^"]*)"|'([^']*)')\s*;?\s*)+/, '').trim()
  const commandSummary = (s) => {
    const raw = str(s).split(/\r?\n/).filter(l => l.trim())
    const meaningful = (line) => {
      const stripped = stripAssign(line.replace(/\s+/g, ' ').trim())
      return stripped && stripped !== ';' ? stripped : ''
    }
    for (const line of raw) {
      const m = meaningful(line)
      if (m) return m.slice(0, 70)
    }
    return raw.length ? `（${raw.length} 行脚本）` : ''
  }

  const path = args.file_path || args.path || args.target
  if (path) return shortPath(path)
  if (args.command) return commandSummary(args.command)
  if (args.url) {
    try { const u = new URL(str(args.url)); return u.host + u.pathname.slice(0, 40) } catch { return str(args.url).slice(0, 60) }
  }
  if (args.query) return firstLine(args.query).slice(0, 60)
  if (args.pattern) return `/${firstLine(args.pattern).slice(0, 40)}/`
  if (args.content) return firstLine(args.content).slice(0, 60)

  const firstString = Object.values(args).find(v => typeof v === 'string')
  return firstString ? firstLine(firstString).slice(0, 60) : ''
}

/** 把 tool/call + tool/result 归到"这一轮里下一条真正有文字的 assistant 消息"上。
 *
 *  为什么不能按 turn:step 配对：DSH 的一步 = 一次模型调用。工具是在某一步的
 *  assistant 消息之后才跑的，而那一步的消息通常是**空的**（只有 tool_calls）。
 *  真正带文字、会被推到飞书的，是下一步的消息——按 step 配对永远配不上，
 *  这就是"折叠面板里一个工具都没有"的原因。
 */
export function collectTools(records) {
  const bySeq = new Map()
  const index = new Map()
  let pending = []
  for (const r of records) {
    const ev = r.event
    if (!ev?.data) continue
    if (ev.type === 'turn/start') {
      pending = [] // 上一轮被取消、没产出文字时，别把它的工具带给下一轮
      continue
    }
    if (ev.type === 'tool/call') {
      const t = {
        callId: ev.data.callId,
        name: ev.data.name,
        args: describeToolCall(ev.data.name, ev.data.arguments),
        ok: null,
      }
      pending.push(t)
      index.set(ev.data.callId, t)
    } else if (ev.type === 'tool/result') {
      // DSH 的 tool/result 把 id 放在 message.toolCallId（也有实现放在 data.callId /
      // message.source.callId），成败在 message.isError —— 不是 data.callId / data.error。
      // 用错了这两个字段的后果：每个工具都配不上结果，卡片永远显示「（0 成功）」（实测）。
      const d = ev.data ?? {}
      const callId = d.callId ?? d.toolCallId ?? d.message?.toolCallId ?? d.message?.source?.callId
      const t = callId === undefined ? undefined : index.get(callId)
      if (t) {
        const isError = typeof d.message?.isError === 'boolean'
          ? d.message.isError
          : (d.error != null && d.error !== false)
        t.ok = !isError
      }
    } else if (ev.type === 'assistant/message') {
      const blocks = ev.data.message?.content ?? []
      const hasText = blocks.some(c => c.type === 'text' && String(c.text || '').trim())
      if (hasText && pending.length) {
        bySeq.set(ev.seq, pending)
        pending = []
      }
    }
  }
  return bySeq
}
