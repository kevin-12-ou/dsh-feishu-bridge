// dsh-api.mjs —— 调本机 DSH Web GUI 的 /api（只读封装）。
//
// 认证：自己签一个浏览器 cookie（密钥在 ~/.dsh/.credentials.yaml 的
// client-connection/browser-session 记录里，解出来的 32 字节就是 HMAC key）。
// 传输：POST /api/<namespace>/<method>，信封 {type:'client-request', rpcId, method, payload:{args}}。
// 细节见 README.md。

import { createHash, createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const HOST = process.env.DSH_WEB_HOST || '127.0.0.1'
const PORT = process.env.DSH_WEB_PORT || '57239'
export const AUTHORITY = `${HOST}:${PORT}`
const CRED = join(homedir(), '.dsh', '.credentials.yaml')

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function secretBytes() {
  const lines = readFileSync(CRED, 'utf8').split(/\r?\n/)
  const start = lines.findIndex(l => /^ {2}client-connection\/browser-session:\s*$/.test(l))
  if (start < 0) throw new Error('no client-connection/browser-session record in credentials')
  let text
  for (let i = start + 1; i < lines.length; i++) {
    if (/^ {0,2}\S/.test(lines[i])) break
    const m = /^\s+secret:\s*(\S+)\s*$/.exec(lines[i])
    if (m) { text = m[1]; break }
  }
  if (!text) throw new Error('no secret field in credentials')
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4)
  const buf = Buffer.from(padded, 'base64')
  if (buf.byteLength !== 32) throw new Error(`unexpected secret length ${buf.byteLength}`)
  return buf
}

let cachedCookie = null
export function authCookie() { return cookie() }
function cookie() {
  if (cachedCookie) return cachedCookie
  const authority = AUTHORITY
  const issuedAt = Date.now()
  const expiresAt = issuedAt + 30 * 24 * 3600 * 1000
  const body = b64url(Buffer.from(JSON.stringify({ version: 1, authority, issuedAt, expiresAt }), 'utf8'))
  const sig = b64url(createHmac('sha256', secretBytes()).update(body).digest())
  const name = 'dsh-auth-' + b64url(createHash('sha256').update(authority).digest())
  cachedCookie = `${name}=v1.${body}.${sig}`
  return cachedCookie
}

let rpcSeq = 0

/** One unary Remote call. Resolves to result.value or throws with code/message. */
export async function call(method, args) {
  const rpcId = `bridge-${process.pid}-${++rpcSeq}`
  const res = await fetch(`http://${AUTHORITY}/api/${method}`, {
    method: 'POST',
    headers: { cookie: cookie(), 'content-type': 'application/json', accept: 'application/json' },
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

/** 把 tool/call + tool/result 归到所属的 assistant 消息上（按 turn:step 配对）。 */
export function collectTools(records) {
  const byStep = new Map()
  const bySeq = new Map()
  const index = new Map()
  for (const r of records) {
    const ev = r.event
    if (!ev?.data) continue
    if (ev.type === 'tool/call') {
      const key = `${ev.data.turn}:${ev.data.step}`
      const t = {
        callId: ev.data.callId,
        name: ev.data.name,
        args: String(ev.data.arguments || '').replace(/\s+/g, ' ').slice(0, 120),
        ok: null,
      }
      if (!byStep.has(key)) byStep.set(key, [])
      byStep.get(key).push(t)
      index.set(ev.data.callId, t)
    } else if (ev.type === 'tool/result') {
      const t = index.get(ev.data.callId)
      if (t) t.ok = !ev.data.error
    } else if (ev.type === 'assistant/message') {
      const tools = byStep.get(`${ev.data.turn}:${ev.data.step}`)
      if (tools?.length) bySeq.set(ev.seq, tools)
    }
  }
  return bySeq
}
