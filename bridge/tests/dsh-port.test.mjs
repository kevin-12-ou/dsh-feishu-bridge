// dsh-port.mjs 的规格测试。
// 这段逻辑是「连哪台 DSH」的判据，判错的后果很具体：桥连到一个没有目标会话的实例，
// 端口和连接看着全是好的，但会话永远找不到（真实发生过）。

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  parseNetstat, parseTasklist, rankCandidates, selectAuthority, signCookie, secretBytes,
} from '../dsh-port.mjs'

// 真实 `netstat -ano -p tcp` 的形态（含表头、IPv6、非 loopback、已建立连接）
const NETSTAT = [
  '',
  '活动连接',
  '',
  '  协议  本地地址          外部地址        状态           PID',
  '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       920',
  '  TCP    127.0.0.1:39880        0.0.0.0:0              LISTENING       31140',
  '  TCP    127.0.0.1:3080         0.0.0.0:0              LISTENING       26312',
  '  TCP    [::]:135               [::]:0                 LISTENING       920',
  '  TCP    [::1]:39880            [::]:0                 LISTENING       31140',
  '  TCP    127.0.0.1:46795        127.0.0.1:39880        ESTABLISHED     9936',
  '  TCP    127.0.0.1:39880        127.0.0.1:46795        ESTABLISHED     31140',
  '  TCP    192.168.1.5:445        0.0.0.0:0              LISTENING       4',
  '',
].join('\r\n')

const TASKLIST = [
  '"System Idle Process","0","Services","0","8 K"',
  '"DeepSeekRuntime.exe","31140","Console","1","120,000 K"',
  '"node.exe","26312","Console","1","40,000 K"',
  '',
].join('\r\n')

// ── parseNetstat ──────────────────────────────────────────────────────
test('只收 loopback 上的 LISTENING，公网监听不算', () => {
  const { listeners } = parseNetstat(NETSTAT)
  const ports = listeners.map(l => l.port).sort((a, b) => a - b)
  assert.deepEqual(ports, [3080, 39880])
})

test('IPv6 的重复监听行不会被当成另一个候选', () => {
  const { listeners } = parseNetstat(NETSTAT)
  assert.equal(listeners.filter(l => l.port === 39880).length, 1)
})

test('监听端口带上属主 PID', () => {
  const { listeners } = parseNetstat(NETSTAT)
  assert.deepEqual(listeners.find(l => l.port === 39880), { port: 39880, pid: 31140 })
})

test('已建立连接反向记到「谁连过这个端口」', () => {
  const { peersByPort } = parseNetstat(NETSTAT)
  // 9936 从 46795 连到 127.0.0.1:39880 → 39880 的对端里有 9936
  assert.deepEqual(peersByPort.get(39880), [9936])
})

test('loopback 监听行若对端不是全零（异常形态），不当作候选', () => {
  const netstat = parseNetstat([
    '  TCP    127.0.0.1:7900    127.0.0.1:1234    LISTENING    77',
    '  TCP    127.0.0.1:7901    0.0.0.0:0         LISTENING    78',
  ].join('\n'))
  assert.deepEqual(netstat.listeners.map(l => l.port), [7901], '只认全零对端的监听行')
})

test('脏行、表头、空行都不会让解析崩', () => {  const weird = [
    '', '活动连接', '  协议  本地地址  外部地址  状态  PID',
    '  TCP    不合法的一行',
    '  UDP    127.0.0.1:500     0.0.0.0:0    LISTENING   1',
    '  TCP    127.0.0.1:600     0.0.0.0:0    LISTENING   1',
  ].join('\n')
  assert.deepEqual(parseNetstat(weird).listeners, [{ port: 600, pid: 1 }])
})

test('空输入返回空结果而不是抛异常', () => {
  assert.deepEqual(parseNetstat(''), { listeners: [], peersByPort: new Map() })
})

// ── parseTasklist ─────────────────────────────────────────────────────
test('CSV 形式的 tasklist 解析成 pid → 进程名', () => {
  const names = parseTasklist(TASKLIST)
  assert.equal(names.get(31140), 'DeepSeekRuntime.exe')
  assert.equal(names.get(26312), 'node.exe')
  assert.equal(names.get(0), 'System Idle Process')
})

test('非 CSV 行与空行被忽略，不产生垃圾条目', () => {
  const names = parseTasklist('信息: 没有运行的任务匹配指定标准。\r\n\r\n')
  assert.equal(names.size, 0)
})

test('空输入返回空 Map', () => {
  assert.equal(parseTasklist('').size, 0)
})

// ── rankCandidates ────────────────────────────────────────────────────
test('桌面端进程占的端口排在前面', () => {
  const ranked = rankCandidates(parseNetstat(NETSTAT), parseTasklist(TASKLIST))
  assert.equal(ranked[0].port, 39880)
  assert.equal(ranked[0].desktop, true)
})

test('同为非桌面时，GUI 连接的端口优先，其次端口号小', () => {
  const netstat = parseNetstat([
    '  TCP    127.0.0.1:9000    0.0.0.0:0    LISTENING   100',
    '  TCP    127.0.0.1:8000    0.0.0.0:0    LISTENING   200',
  ].join('\n'))
  const names = new Map([[100, 'node.exe'], [200, 'node.exe']])
  const ranked = rankCandidates(netstat, names)
  assert.deepEqual(ranked.map(r => r.port), [8000, 9000])
})

test('认不出进程名的端口不会被排除（tasklist 偶尔漏项）', () => {
  const netstat = parseNetstat('  TCP    127.0.0.1:7777    0.0.0.0:0    LISTENING   555\n')
  const ranked = rankCandidates(netstat, new Map())
  assert.equal(ranked.length, 1)
  assert.equal(ranked[0].desktop, false)
})

test('没有候选时返回空数组', () => {
  assert.deepEqual(rankCandidates(parseNetstat(''), new Map()), [])
})

// ── selectAuthority ───────────────────────────────────────────────────
const hit = (port, extra = {}) => ({ port, hasSession: false, desktop: false, desktopPeers: 0, ...extra })

test('没有候选时返回 null', () => {
  assert.equal(selectAuthority([]), null)
})

test('requireSession 时，没有一条含目标会话就返回 null（宁可报错也别连错实例）', () => {
  const hits = [hit(3080, { hasSession: false, desktop: true }), hit(39880, { hasSession: false })]
  assert.equal(selectAuthority(hits, { requireSession: true, sessionId: 'session-x' }), null)
})

test('requireSession 时只从含目标会话的实例里挑', () => {
  const hits = [
    hit(3080, { hasSession: true, desktop: false }),
    hit(39880, { hasSession: true, desktop: true }),
  ]
  assert.equal(selectAuthority(hits, { requireSession: true, sessionId: 'session-x' }).port, 39880)
})

test('不要求会话时，桌面实例优先于命令行实例', () => {
  const hits = [hit(3080), hit(39880, { desktop: true })]
  assert.equal(selectAuthority(hits).port, 39880)
})

test('不要求会话时，含目标会话的实例仍然优先', () => {
  const hits = [hit(3080, { desktop: true }), hit(39880, { hasSession: true })]
  assert.equal(selectAuthority(hits).port, 39880)
})

test('同等条件下上次用过的端口优先', () => {
  const hits = [hit(5000), hit(6000)]
  assert.equal(selectAuthority(hits, { knownPort: 6000 }).port, 6000)
})

test('全空字段也不会崩，且不改动传入数组', () => {
  const hits = [{ port: 9000 }, { port: 8000 }]
  const snapshot = JSON.stringify(hits)
  const best = selectAuthority(hits)
  assert.equal(best.port, 8000)
  assert.equal(JSON.stringify(hits), snapshot, '不该就地排序调用方的数组')
})

// ── signCookie ────────────────────────────────────────────────────────
let credsAvailable = true
try { secretBytes() } catch { credsAvailable = false }

test('cookie 名字对同一 authority 稳定、结构是三段式', { skip: credsAvailable ? false : '本机没有 credentials，跳过' }, () => {
  const a = signCookie('127.0.0.1:39880')
  const b = signCookie('127.0.0.1:39880')
  const nameOf = s => s.split('=')[0]
  assert.equal(nameOf(a), nameOf(b), '同一 authority 的 cookie 名必须稳定（端口变了才换）')
  assert.match(nameOf(a), /^dsh-auth-[A-Za-z0-9_-]+$/)
  assert.match(a.split('=')[1], /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
})

test('端口不同则 cookie 名不同（换了实例必须重签）', { skip: credsAvailable ? false : '本机没有 credentials，跳过' }, () => {
  const nameOf = s => s.split('=')[0]
  assert.notEqual(nameOf(signCookie('127.0.0.1:39880')), nameOf(signCookie('127.0.0.1:3080')))
})
