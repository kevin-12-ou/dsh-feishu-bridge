#!/usr/bin/env node
// dsh-api-client.mjs —— 用本机 DSH 的浏览器会话 cookie 调 Web GUI 的 /api。
//
// 为什么能这么干：GUI 的认证是签名 cookie（`dsh-auth-<sha256(authority)>` =
// `v1.<b64url(payload)>.<b64url(hmac_sha256(secret, payload))>`），密钥就存在
// `~/.dsh/.credentials.yaml` 的 `client-connection/browser-session` 记录里。
// 启动令牌（?token=）只在内存里，不需要它。
//
// 只读用法：
//   node dsh-api-client.mjs probe
//   node dsh-api-client.mjs get  /api/session/list
//   node dsh-api-client.mjs post /api/session/list '{}'
//
// 绝不打印 secret。

import { createHash, createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const HOST = process.env.DSH_WEB_HOST || '127.0.0.1'
const PORT = process.env.DSH_WEB_PORT || '57239'
const AUTHORITY = `${HOST}:${PORT}`
const CRED = join(homedir(), '.dsh', '.credentials.yaml')

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

// The stored secret is base64url text for 32 random bytes; the HMAC key is the
// DECODED bytes (see canonicalSecret() in dsh-client-connection/browser-auth).
function secretBytes(text) {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4)
  const buf = Buffer.from(padded, 'base64')
  if (buf.byteLength !== 32) throw new Error(`unexpected secret length ${buf.byteLength} (want 32)`)
  return buf
}

function readSecret() {
  const lines = readFileSync(CRED, 'utf8').split(/\r?\n/)
  const start = lines.findIndex(l => /^ {2}client-connection\/browser-session:\s*$/.test(l))
  if (start < 0) throw new Error(`no client-connection/browser-session record in ${CRED}`)
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]
    if (/^ {0,2}\S/.test(line)) break // sibling record or top-level key
    const m = /^\s+secret:\s*(\S+)\s*$/.exec(line)
    if (m) return m[1]
  }
  throw new Error(`no secret field under client-connection/browser-session in ${CRED}`)
}

function cookieHeader(authority = AUTHORITY) {
  const secret = secretBytes(readSecret())
  const issuedAt = Date.now()
  const expiresAt = issuedAt + 30 * 24 * 3600 * 1000
  const payload = { version: 1, authority, issuedAt, expiresAt }
  const body = b64url(Buffer.from(JSON.stringify(payload), 'utf8'))
  const sig = b64url(createHmac('sha256', secret).update(body).digest())
  const name = 'dsh-auth-' + b64url(createHash('sha256').update(authority).digest())
  return `${name}=v1.${body}.${sig}`
}

async function call(method, path, body) {
  const headers = {
    cookie: cookieHeader(),
    accept: 'application/json',
  }
  if (body !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch(`http://${AUTHORITY}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : body,
    redirect: 'manual',
  })
  const text = await res.text()
  return { status: res.status, headers: res.headers, text }
}

const [cmd, argPath, argBody] = process.argv.slice(2)

if (cmd === 'cookie') {
  console.log(cookieHeader())
} else if (cmd === 'probe') {
  const candidates = [
    ['GET', '/api'],
    ['GET', '/api/session/list'],
    ['POST', '/api/session/list', '{}'],
    ['POST', '/api/session.list', '{}'],
    ['POST', '/api/remote', JSON.stringify({ namespace: 'session', method: 'list', args: {} })],
    ['POST', '/api/rpc', JSON.stringify({ namespace: 'session', method: 'list', args: {} })],
    ['GET', '/'],
  ]
  for (const [m, p, b] of candidates) {
    try {
      const r = await call(m, p, b)
      console.log(`${m} ${p} -> ${r.status} ${JSON.stringify(r.text.slice(0, 160))}`)
    } catch (err) {
      console.log(`${m} ${p} -> ERR ${err.message}`)
    }
  }
} else if (cmd === 'get' || cmd === 'post') {
  let payload = argBody
  // PowerShell 5.1 strips quotes from native arguments, so prefer @file for JSON bodies.
  if (payload !== undefined && payload.startsWith('@')) {
    payload = readFileSync(payload.slice(1), 'utf8')
  }
  const r = await call(cmd.toUpperCase(), argPath, cmd === 'post' ? (payload ?? '{}') : undefined)
  console.log(`status=${r.status}`)
  console.log(r.text.slice(0, 4000))
} else {
  console.error('usage: node dsh-api-client.mjs probe | get <path> | post <path> [json] | cookie')
  process.exit(2)
}
