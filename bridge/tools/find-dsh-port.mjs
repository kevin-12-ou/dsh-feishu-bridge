// find-dsh-port.mjs —— 手工看一眼「桥现在应该连哪个端口」。
//
//   node tools/find-dsh-port.mjs
//
// 桥自己会做这件事（DSH 重启换了端口就自动重新发现），这是排障用的手动入口：
// 打印候选端口、每个端口的探测结果、最后会选哪个。

import { discoverAuthority, parseNetstat, parseTasklist } from '../dsh-port.mjs'
import { execFile } from 'node:child_process'

const run = (cmd, args) => new Promise((resolve) => {
  execFile(cmd, args, { windowsHide: true, maxBuffer: 16 << 20 }, (err, stdout) => {
    resolve(err ? '' : Buffer.from(stdout).toString('latin1'))
  })
})

const netstat = parseNetstat(await run('netstat', ['-ano', '-p', 'tcp']))
const names = parseTasklist(await run('tasklist', ['/FO', 'CSV', '/NH']))

console.log('loopback 监听端口（pid → 进程名）：')
for (const l of netstat.listeners) {
  console.log(`  ${String(l.port).padStart(6)}  ${String(l.pid).padStart(7)}  ${names.get(l.pid) ?? '?'}`)
}

const found = await discoverAuthority({
  sessionId: process.argv[2] || process.env.DSH_SESSION || '',
  log: (s) => console.log(s),
})
console.log(`\n=> 用 127.0.0.1:${found.port}（候选：${found.candidates.join(', ')}；目标会话在不在：${found.hasSession}）`)
