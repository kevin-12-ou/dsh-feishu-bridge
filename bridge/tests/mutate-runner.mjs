// 通用变异跑器：对任意模块做变异测试，且绝不碰线上文件。
//
// 做法：把整个 dsh-bridge 目录（* .mjs + bridge-config.json）复制到临时目录，
// 在副本上注入变异，再用副本里的测试跑。真实文件全程只读。
//
// 规格文件（tests/mutants/*.json）：
//   {
//     "target": "dsh-port.mjs",
//     "tests": ["tests/dsh-port.test.mjs"],
//     "mutants": [ { "name": "...", "find": "...", "replace": "..." } ]
//   }
//   find 必须在目标文件里恰好出现一次，否则该变异记为「无效」（脚本问题）。

import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const SPEC_DIR = join(HERE, 'mutants')

function copyProject(dest) {
  mkdirSync(dest, { recursive: true })
  for (const name of readdirSync(ROOT)) {
    if (!name.endsWith('.mjs') && name !== 'bridge-config.json') continue
    cpSync(join(ROOT, name), join(dest, name))
  }
  // tools/ 下也有被测目标（send-file.mjs），少复制一份基线就会假红
  if (existsSync(join(ROOT, 'tools'))) cpSync(join(ROOT, 'tools'), join(dest, 'tools'), { recursive: true })
  cpSync(join(ROOT, 'tests'), join(dest, 'tests'), { recursive: true })
}

function runTests(cwd, tests, timeoutMs = 180_000) {
  const res = spawnSync(process.execPath, ['--test', ...tests], {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    env: { ...process.env, DSH_CURSOR_PATH: '' },
  })
  const out = `${res.stdout ?? ''}${res.stderr ?? ''}`
  const failed = [...out.matchAll(/^✖ (.+?) \(/gm)].map(m => m[1])
  return { status: res.status, out, failed }
}

/** 跑一份规格。返回 { target, total, killed, survived[], invalid[], baselineOk } */
export function runSpec(specPath) {
  const spec = JSON.parse(readFileSync(specPath, 'utf8').replace(/^\uFEFF/, ''))
  const targetPath = join(ROOT, spec.target)
  const source = readFileSync(targetPath, 'utf8')

  // 基线：副本 + 原样代码，必须先绿
  const baseDir = mkdtempSync(join(tmpdir(), 'mut-base-'))
  copyProject(baseDir)
  const baseline = runTests(baseDir, spec.tests, spec.timeoutMs ?? 180_000)
  rmSync(baseDir, { recursive: true, force: true })

  if (baseline.status !== 0) {
    return {
      target: spec.target,
      baselineOk: false,
      total: 0,
      killed: 0,
      survived: [],
      invalid: [],
      baselineOutput: baseline.out,
    }
  }

  const killed = []
  const survived = []
  const invalid = []

  for (const m of spec.mutants) {
    const occurrences = source.split(m.find).length - 1
    if (occurrences !== 1) {
      invalid.push({ name: m.name, why: `锚点出现 ${occurrences} 次（必须唯一）` })
      continue
    }
    const dir = mkdtempSync(join(tmpdir(), 'mut-'))
    copyProject(dir)
    writeFileSync(join(dir, spec.target), source.replace(m.find, m.replace), 'utf8')
    const res = runTests(dir, spec.tests, spec.timeoutMs ?? 180_000)
    rmSync(dir, { recursive: true, force: true })
    if (res.status !== 0) killed.push({ name: m.name, firstFail: res.failed[0] ?? '(加载/编译错误)' })
    else survived.push({ name: m.name })
  }

  return {
    target: spec.target,
    baselineOk: true,
    total: killed.length + survived.length,
    killed,
    survived,
    invalid,
  }
}

export function listSpecs() {
  try {
    return readdirSync(SPEC_DIR).filter(n => n.endsWith('.json')).sort().map(n => join(SPEC_DIR, n))
  } catch {
    return []
  }
}

// 直接运行时：跑完 mutants/ 下所有规格
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const specs = process.argv[2] ? [process.argv[2]] : listSpecs()
  if (!specs.length) {
    console.error(`没有找到规格文件：${SPEC_DIR}/*.json`)
    process.exit(1)
  }
  let allKilled = 0
  let allTotal = 0
  let anyProblem = false
  for (const specPath of specs) {
    const r = runSpec(specPath)
    console.log(`\n=== ${r.target} ===`)
    if (!r.baselineOk) {
      console.log('✖ 基线测试未通过，先修测试')
      console.log(r.baselineOutput.split('\n').slice(-12).join('\n'))
      anyProblem = true
      continue
    }
    for (const k of r.killed) console.log(`  ✔ 杀死 ${k.name}\n       ↳ ${k.firstFail}`)
    for (const s of r.survived) console.log(`  ✖ 存活 ${s.name}  ← 测试盲区`)
    for (const v of r.invalid) console.log(`  ⚠ 无效 ${v.name}: ${v.why}`)
    console.log(`  得分 ${r.killed.length}/${r.total}`)
    allKilled += r.killed.length
    allTotal += r.total
    if (r.survived.length || r.invalid.length) anyProblem = true
  }
  console.log(`\n总变异得分：${allKilled}/${allTotal}`)
  process.exit(anyProblem ? 1 : 0)
}
