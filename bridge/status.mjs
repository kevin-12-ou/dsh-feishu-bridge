// status.mjs —— 一条命令看清这套东西现在到底怎么样（#21 统一入口）。
//
//   status.cmd            （或 node dsh-bridge/status.mjs）
//
// 只读：不重启、不发消息、不改状态。

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const BASE = dirname(HERE)

const DAEMONS = [
  { name: 'bp-patrol', script: join(BASE, 'bp-patrol', 'supervisor.pyw'), logDir: join(BASE, 'bp-patrol', 'logs') },
  { name: 'cc-connect', script: join(BASE, 'cc-connect', 'supervisor.pyw'), logDir: join(BASE, 'cc-connect', 'logs') },
  { name: 'dsh-bridge', script: join(HERE, 'supervisor.pyw'), logDir: join(HERE, 'logs') },
]

const RESET = '\u001b[0m'
const RED = '\u001b[31m'
const GREEN = '\u001b[32m'
const DIM = '\u001b[2m'
const YELLOW = '\u001b[33m'

/** 跑一段 PowerShell，强制 UTF-8 输出（zh-CN 控制台默认 GBK，中文会乱码）。 */
function ps(script) {
  const full = `$OutputEncoding=[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${script}`
  try {
    return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', full], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch (err) {
    return err.stdout?.toString?.() ?? ''
  }
}

function processes() {
  const out = ps("Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ ProcessId=$_.ProcessId; Name=$_.Name; AgeSeconds=[int]((Get-Date)-$_.CreationDate).TotalSeconds; CommandLine=$_.CommandLine } } | ConvertTo-Json -Compress -Depth 3")
  try {
    const parsed = JSON.parse(out)
    return Array.isArray(parsed) ? parsed : [parsed]
  } catch { return [] }
}

function fmtAge(seconds) {
  const s = Math.max(0, Math.floor(seconds))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m`
  return `${Math.floor(s / 86400)}d`
}

function tail(file, n) {
  try {
    return readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).slice(-n)
  } catch { return [] }
}

function newestIn(dir, prefix) {
  const out = ps(`Get-ChildItem -LiteralPath '${dir}' -Name -ErrorAction SilentlyContinue`)
  const files = out.split(/\r?\n/).map(s => s.trim()).filter(f => f.startsWith(prefix)).sort()
  return files.length ? join(dir, files.at(-1)) : null
}

const procs = processes()
const now = new Date()

console.log(`\n=== 守护进程（${now.toLocaleString('zh-CN', { hour12: false })}）===`)
for (const d of DAEMONS) {
  const sup = procs.find(p => p.CommandLine && p.CommandLine.includes(d.script))
  const child = procs.find(p => p.CommandLine && (
    (d.name === 'cc-connect' && p.Name === 'cc-connect.exe') ||
    (d.name === 'bp-patrol' && p.CommandLine.includes('patrol.py')) ||
    (d.name === 'dsh-bridge' && p.CommandLine.includes('bridge.mjs'))
  ))
  const ok = Boolean(sup || child)
  const supTxt = sup ? `pid ${sup.ProcessId} (${fmtAge(sup.AgeSeconds)})` : '—'
  const childTxt = child ? `pid ${child.ProcessId} (${fmtAge(child.AgeSeconds)})` : '—'
  console.log(`${ok ? GREEN + '●' + RESET : RED + '○' + RESET} ${d.name.padEnd(12)} supervisor=${supTxt}  子进程=${childTxt}`)
}

console.log('\n=== 计划任务 ===')
for (const t of ['bp-patrol', 'cc-connect', 'bp-patrol-watchdog']) {
  const out = ps(`$i = Get-ScheduledTaskInfo -TaskName '${t}'; "{0}|{1}|{2}" -f $i.LastRunTime, $i.LastTaskResult, $i.NextRunTime`).trim()
  const [last, result, next] = out.split('|')
  const bad = result !== undefined && result !== '0' && result !== '267009'
  console.log(`${bad ? YELLOW + '!' : ' '} ${t.padEnd(18)} 上次=${last || '—'} 结果=${result || '—'} 下次=${next || '—'}${RESET}`)
}

console.log('\n=== 桥状态 ===')
try {
  const st = JSON.parse(readFileSync(join(HERE, 'bridge-state.json'), 'utf8'))
  const fbPath = join(HERE, 'feishu-state.json')
  const fb = existsSync(fbPath) ? JSON.parse(readFileSync(fbPath, 'utf8')) : null
  console.log(`会话  ${st.sessionId || '—'}`)
  console.log(`进度  lastSeq=${st.lastSeq}   入站水位=${fb ? new Date(fb.lastTs).toLocaleString('zh-CN', { hour12: false }) : '（无）'}`)
  if (st.pendingQuestion) console.log(`${YELLOW}有待答提问：eventId=${st.pendingQuestion.eventId}${RESET}`)
} catch (err) {
  console.log(`${RED}bridge-state.json 读不出来：${err.message}${RESET}`)
}

console.log('\n=== 日志尾巴（最近 3 条）===')
const tails = [
  ['bridge', join(HERE, 'bridge.log')],
  ['patrol', newestIn(join(BASE, 'bp-patrol', 'logs'), 'patrol-')],
  ['cc-connect', join(BASE, 'cc-connect', 'logs', 'cc-connect.log')],
  ['bridge-stdout', join(HERE, 'logs', 'bridge.stdout.log')],
]
for (const [name, file] of tails) {
  if (!file || !existsSync(file)) { console.log(`${DIM}[${name}] 无日志${RESET}`); continue }
  console.log(`${DIM}--- ${name} (${(statSync(file).size / 1024).toFixed(1)} KB) ---${RESET}`)
  for (const line of tail(file, 3)) console.log(`  ${line.slice(0, 150)}`)
}

console.log(`\n${DIM}桥依赖 DSH 桌面端（端口每次启动现挑，桥自己发现）：它关了桥每 5 秒重试，连续失败会往群里喊。${RESET}\n`)
