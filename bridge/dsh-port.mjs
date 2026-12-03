// dsh-port.mjs —— 找到本机 DSH 的 Web 端口（并签出能用的 cookie）。
//
// 为什么需要它：DSH 桌面端的 Web 服务是 **listen(port=0)**，端口由系统每次启动现挑，
// 重启一次就换一个（实测 2026-12-01：57239 → 46795）。桥要是写死一个端口，
// DSH 一重启桥就瞎，日志里只剩 `ECONNREFUSED 127.0.0.1:<旧端口>` 死循环。
//
// 解析顺序（先便宜后昂贵）：
//   1. DSH_WEB_PORT 环境变量           —— 显式钉死（测试、特殊部署用）
//   2. bridge-config.json 的 webPort   —— 显式钉死（用户用；旧文档里就写着这个键，
//                                          但以前代码根本没读，等于白写）
//   3. 自动发现                         —— netstat 找 127.0.0.1 上的 LISTENING，
//                                          只留 DeepSeekRuntime.exe 进程占的端口，
//                                          拿签名 cookie 逐个打 /api/session/list，
//                                          答得出合法信封的才是 DSH
//
// 顺带把「同一个 home 下还开着一个 dsh --profile web（默认 3080）」这种情况排掉：
// 那种实例也是合法 DSH，会话列表里也有同一条会话，但它不是你看的那个桌面窗口。
// 判据用 netstat 里现成的数据——**谁的对端进程是 DeepSeekRuntime.exe**（GUI 的
// renderer / network service 连着它），桌面实例天然有一堆，命令行实例一个都没有。

import { execFile } from 'node:child_process'
import { createHash, createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const CRED = join(homedir(), '.dsh', '.credentials.yaml')

/** 桌面端宿主进程的 exe 名（Electron 主进程，web 服务就起在它里面）。 */
const DESKTOP_EXE = /^DeepSeekRuntime/i

function run(cmd, args, timeoutMs = 10000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 16 << 20 }, (err, stdout) => {
      // netstat / tasklist 的输出是 OEM 代码页；进程名与表头都是 ASCII，
      // 用 latin1 逐字节保真，避免把中文进程名解成 U+FFFD 后误判。
      resolve(err ? '' : Buffer.from(stdout).toString('latin1'))
    })
  })
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

let secretCache = null

/** ~/.dsh/.credentials.yaml 里 client-connection/browser-session 的 32 字节 HMAC key。 */
export function secretBytes() {
  if (secretCache) return secretCache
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
  secretCache = buf
  return buf
}

/** 给某个 authority 签一个浏览器 cookie（authority 在签名体里，端口变了必须重签）。 */
export function signCookie(authority) {
  const issuedAt = Date.now()
  const expiresAt = issuedAt + 30 * 24 * 3600 * 1000
  const body = b64url(Buffer.from(JSON.stringify({ version: 1, authority, issuedAt, expiresAt }), 'utf8'))
  const sig = b64url(createHmac('sha256', secretBytes()).update(body).digest())
  const name = 'dsh-auth-' + b64url(createHash('sha256').update(authority).digest())
  return `${name}=v1.${body}.${sig}`
}

/**
 * 从 `netstat -ano -p tcp` 里捞出 loopback 监听端口，并把「谁连过它」一起带上。
 * @returns {{listeners: {port:number,pid:number}[], peersByPort: Map<number, number[]>}}
 */
export function parseNetstat(text) {
  const listeners = []
  const peersByPort = new Map()
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*TCP\s+(\S+):(\d+)\s+(\S+):(\d+)\s+(\S+)\s+(\d+)\s*$/.exec(line)
    if (!m) continue
    const [, localHost, localPort, foreignHost, foreignPort, state, pid] = m
    const port = Number(localPort)
    const owner = Number(pid)
    if (state !== 'LISTENING') {
      // 反向记一条：从 A 连到 127.0.0.1:port 的对端 pid，用来判断"谁在用这个端口"
      if (foreignHost.startsWith('127.') && state === 'ESTABLISHED') {
        const arr = peersByPort.get(Number(foreignPort)) ?? []
        arr.push(owner)
        peersByPort.set(Number(foreignPort), arr)
      }
      continue
    }
    if (!localHost.startsWith('127.')) continue
    if (foreignHost !== '0.0.0.0') continue // 只认全零对端，排除 IPv6/[::] 重复行
    listeners.push({ port, pid: owner })
  }
  return { listeners, peersByPort }
}

/** `tasklist /FO CSV /NH` → Map(pid → 进程名)。 */
export function parseTasklist(text) {
  const names = new Map()
  for (const line of text.split(/\r?\n/)) {
    const m = /^"([^"]+)","(\d+)",/.exec(line)
    if (m) names.set(Number(m[2]), m[1])
  }
  return names
}

/**
 * 给 loopback 监听端口排序：桌面端进程占的优先，其次「GUI 连着的」优先。
 * 不按进程名**排除**任何端口——系统里 tasklist 偶尔会漏进程名（实测过），
 * 排除法会导致「一个候选都没有」；探测本身很便宜，全部试一遍更稳。
 * @returns {{port:number, desktop:boolean, desktopPeers:number}[]}
 */
export function rankCandidates(netstat, names) {
  const { listeners, peersByPort } = netstat
  const desktopPids = new Set()
  for (const [pid, name] of names) if (DESKTOP_EXE.test(name)) desktopPids.add(pid)

  return listeners
    .map(({ port, pid }) => {
      const peers = peersByPort.get(port) ?? []
      return {
        port,
        desktop: desktopPids.has(pid),
        desktopPeers: peers.filter(p => desktopPids.has(p)).length,
      }
    })
    .sort((a, b) => (Number(b.desktop) - Number(a.desktop)) || (b.desktopPeers - a.desktopPeers) || (a.port - b.port))
}

/**
 * 打一下 /api/session/list：只有真 DSH 会回 `{result:{ok:true,value:{items}}}`。
 * 超时给得宽（10 秒）：会话多的时候这个调用实测要 3～4 秒（165 条会话 3.6s），
 * 掐太紧会把「DSH 慢」误判成「DSH 不在」。
 */
async function probe(port, sessionId, timeoutMs = 10000) {
  const authority = `127.0.0.1:${port}`
  try {
    const res = await fetch(`http://${authority}/api/session/list`, {
      method: 'POST',
      headers: { cookie: signCookie(authority), 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: `probe-${port}`, method: 'session/list', payload: { args: { _request: {} } } }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return null
    const json = await res.json().catch(() => null)
    if (json?.result?.ok !== true) return null
    const items = json.result.value?.items ?? []
    return { port, hasSession: sessionId ? items.some(s => (s.sessionId ?? s.id) === sessionId) : false, count: items.length }
  } catch { return null }
}

/**
 * 从探测结果里挑一个实例（纯函数，方便自检）。
 * 排序：有目标会话 > 桌面端进程 > GUI 有连接 > 上次用过的端口 > 端口号小。
 * `requireSession` 时只留「有目标会话」的，一个都没有就返回 null（= 宁可报错也别连错实例）。
 * @param {{port:number, hasSession?:boolean, desktop?:boolean, desktopPeers?:number}[]} hits
 * @param {{requireSession?:boolean, sessionId?:string, knownPort?:number}} opts
 */
export function selectAuthority(hits, opts = {}) {
  const { requireSession = false, sessionId = '', knownPort = 0 } = opts
  if (!hits.length) return null
  let pool = hits
  if (requireSession && sessionId) {
    pool = hits.filter(h => h.hasSession)
    if (!pool.length) return null
  }
  return [...pool].sort((a, b) =>
    (Number(b.hasSession) - Number(a.hasSession))
    || (Number(b.desktop) - Number(a.desktop))
    || ((b.desktopPeers || 0) - (a.desktopPeers || 0))
    || (Number(b.port === knownPort) - Number(a.port === knownPort))
    || (a.port - b.port))[0]
}

/**
 * 发现当前活着的 DSH authority。
 * 全部候选**并行**探测：机器上别的 loopback 服务（声卡、加速器…）会一直挂着不回，
 * 串行探测能被它们拖到几十秒。
 *
 * `requireSession`：只认「会话列表里有目标会话」的实例。这一步是必须的——
 * 机器上可能同时开着别的 DSH（比如命令行 `dsh --profile web` 默认 3080，或旧版本、
 * 另一个 DSH_HOME 的实例），它们**连接完全正常**、`session/list` 也回 ok，
 * 只是列表里没有你要的那条会话。不要求的后果：桥连上那个实例，
 * 于是一直报 `session xxx not found in list`，而端口/连接看起来全是好的。
 * @param {{knownPort?:number, sessionId?:string, requireSession?:boolean, log?:(s:string)=>void, netstat?:object, names?:Map<number,string>}} opts
 * @returns {Promise<{port:number, hasSession:boolean, candidates:number[]}>}
 */
export async function discoverAuthority(opts = {}) {
  const { knownPort = 0, sessionId = '', requireSession = false, log = () => {} } = opts
  const netstat = opts.netstat ?? parseNetstat(await run('netstat', ['-ano', '-p', 'tcp']))
  const names = opts.names ?? parseTasklist(await run('tasklist', ['/FO', 'CSV', '/NH']))
  const candidates = rankCandidates(netstat, names)

  const hits = (await Promise.all(candidates.map(async c => {
    const hit = await probe(c.port, sessionId)
    return hit && { ...hit, desktop: c.desktop, desktopPeers: c.desktopPeers }
  }))).filter(Boolean)

  if (!hits.length) {
    const tried = candidates.map(c => c.port)
    throw new Error(`没有找到活着的 DSH（试过 ${tried.length ? tried.join(', ') : '任何 loopback 端口'}）`)
  }
  const best = selectAuthority(hits, { requireSession, sessionId, knownPort })
  if (!best) {
    const detail = hits.map(h => `${h.port}（${h.count} 条会话${h.desktop ? '' : '，非桌面实例'}）`).join('、')
    throw new Error(`活着的 DSH 里没有一条包含会话 ${sessionId}：${detail}`)
  }
  if (hits.length > 1) log(`发现 ${hits.length} 个 DSH 实例（${hits.map(h => h.port).join(', ')}），用 ${best.port}`)
  return { port: best.port, hasSession: best.hasSession, candidates: hits.map(h => h.port) }
}
