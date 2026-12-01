// fake-proxy.mjs —— 临时把 57240 转发到真实的 57239，用来测"先失败后恢复"。
//
//   node fake-proxy.mjs <listenPort> <targetPort>

import { connect, createServer } from 'node:net'

const listen = Number(process.argv[2] || 57240)
const target = Number(process.argv[3] || 57239)

const server = createServer((client) => {
  const upstream = connect(target, '127.0.0.1')
  client.pipe(upstream)
  upstream.pipe(client)
  const kill = () => { client.destroy(); upstream.destroy() }
  client.on('error', kill)
  upstream.on('error', kill)
})

server.listen(listen, '127.0.0.1', () => console.log(`proxy ${listen} -> ${target}`))
