// 数据完整性测试：坏行隔离 / 体检报告 / 多进程并发写。
// 用法：node test/integrity.mjs
//
// 全部在 fs.mkdtempSync 出来的临时目录里跑，DSH_HOME 指过去 —— 绝不碰真实记忆本。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const storePath = path.resolve(here, '../dsh-go-memo/lib/store.js')
const integrityPath = path.resolve(here, '../dsh-go-memo/lib/integrity.mjs')

const store = await import(storePath)
const integrity = await import(integrityPath)
const backupMod = await import(path.resolve(here, '../dsh-go-memo/scripts/backup-export.mjs'))

let pass = 0
let fail = 0
const ok = (name, fn) => {
  try {
    fn()
    pass += 1
    console.log(`  ✓ ${name}`)
  } catch (e) {
    fail += 1
    console.log(`  ✗ ${name} — ${e.message}`)
  }
}
const okAsync = async (name, fn) => {
  try {
    await fn()
    pass += 1
    console.log(`  ✓ ${name}`)
  } catch (e) {
    fail += 1
    console.log(`  ✗ ${name} — ${e.message}`)
  }
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-integrity-'))
const env = { DSH_HOME: tmpRoot }
const memoDir = path.join(tmpRoot, 'memo')
const notesPath = path.join(memoDir, 'notes.jsonl')
const badPath = path.join(memoDir, 'notes.jsonl.bad')

const good = (id, ts, text, extra = {}) => JSON.stringify({ id, ts, text, ...extra, deleted: false })

/** 造一份「1 好 + 3 坏（非 JSON / 缺 text / id 重复）+ 1 时间戳坏」的文件。 */
function makeBrokenFile() {
  fs.mkdirSync(memoDir, { recursive: true })
  const lines = [
    good('m_a', 1690000000000, '第一条好行'), // 1 正常
    '{"id":"m_broken","ts":1690000000005,"text":"这行断了', // 2 非 JSON（写一半被切断）
    '{"id":"m_notext","ts":1690000000001}', // 3 缺 text
    good('m_a', 1690000000002, '第四条：id 和第一条撞了'), // 4 id 重复
    '{"id":"m_ts","ts":"1690000000003","text":"时间戳是字符串"}', // 5 ts 不是数字
  ]
  fs.writeFileSync(notesPath, lines.join('\n') + '\n')
  return lines
}

console.log('记忆本数据完整性测试')
console.log(`临时目录：${tmpRoot}\n`)

// ── 1. verifyNotes 能准确报出坏行 / 重复 id / 字段问题 ─────────
console.log('1) verifyNotes 体检报告')
makeBrokenFile()
const report = store.verifyNotes(env)
console.log(`   报告：${JSON.stringify(report, null, 0)}`)

ok('total 数到 5 行', () => assert.equal(report.total, 5))
ok('ok 只算通过全部检查且 id 不重复的：1 条', () => assert.equal(report.ok, 1))
ok('bad 准确抓到 2 行（非 JSON + 缺 text）', () => {
  assert.equal(report.bad.length, 2)
  assert.deepEqual(report.bad.map((x) => x.line).sort((a, b) => a - b), [2, 3])
  assert.ok(report.bad[0].reason.startsWith('JSON 解析失败'))
  assert.ok(report.bad[1].reason.includes('text'))
})
ok('dupIds 抓到重复的 m_a，且记了行号', () => {
  assert.deepEqual(report.dupIds, ['m_a'])
  assert.deepEqual(report.dupIdDetail[0].lines, [1, 4])
})
ok('missingFields 抓到「缺 text」和「ts 不是数字」', () => {
  const lines = report.missingFields.map((x) => x.line).sort((a, b) => a - b)
  assert.deepEqual(lines, [3, 5])
  const tsIssue = report.missingFields.find((x) => x.line === 5)
  assert.ok(tsIssue.problems.some((p) => p.includes('ts')), '没报 ts 问题')
})
ok('分类计数能对上', () => {
  assert.deepEqual(report.counts, {
    lines: 5,
    unparseable: 1,
    unusable: 1,
    fieldIssues: 2,
    duplicateRows: 1,
    duplicateExtra: 1,
  })
})
ok('体检是只读的：没生成隔离区', () => {
  assert.equal(fs.existsSync(badPath), false, 'verifyNotes 不该写任何文件')
})

// ── 2. 坏行进隔离区，好行照常读 ──────────────────────────────
console.log('\n2) 坏行隔离到 notes.jsonl.bad')
const detailed = store.readNotesDetailed(env)
console.log(`   readNotesDetailed：notes=${detailed.notes.length} bad=${detailed.bad.length} quarantined=${detailed.quarantined}`)
const notes = store.readNotes(env)
console.log(`   readNotes 读回 ${notes.length} 条：${notes.map((n) => n.id).join(', ')}`)

ok('能用的记忆一条都没少（含 id 重复的那条、含 ts 坏的那条）', () => {
  assert.equal(notes.length, 3)
  assert.deepEqual(notes.map((n) => n.id).sort(), ['m_a', 'm_a', 'm_ts'])
})
ok('坏行原文进隔离区，共 2 行', () => {
  const badRaw = fs.readFileSync(badPath, 'utf8').split('\n').filter(Boolean)
  assert.equal(badRaw.length, 2)
  assert.ok(badRaw[0].startsWith('{"id":"m_broken"'), '断行原文没进隔离区')
  assert.ok(badRaw[1].includes('m_notext'), '缺 text 的行没进隔离区')
})
ok('隔离区可回灌：坏行原文原样保留（不带注释）', () => {
  const first = fs.readFileSync(badPath, 'utf8').split('\n')[0]
  assert.equal(first, '{"id":"m_broken","ts":1690000000005,"text":"这行断了')
})
ok('反复读不会重复堆同一份坏行（去重）', () => {
  for (let i = 0; i < 5; i += 1) store.readNotes(env)
  const lines = fs.readFileSync(badPath, 'utf8').split('\n').filter(Boolean)
  assert.equal(lines.length, 2, `隔离区被重复追加成 ${lines.length} 行`)
  assert.equal(store.verifyNotes(env).quarantined, 2)
})
ok('隔离后体检仍如实报告（源文件没被删改）', () => {
  const r = store.verifyNotes(env)
  assert.equal(r.total, 5)
  assert.equal(r.bad.length, 2)
  assert.equal(fs.readFileSync(notesPath, 'utf8').split('\n').filter(Boolean).length, 5)
})

// ── 3. 两个进程同时写 100 条 + 争抢整文件重写 ─────────────────
console.log('\n3) 两个进程并发写（addNote ×100 + updateNote ×20 / 进程）')

// 单独一个干净目录：上面那份文件里故意有重复 id，混进来会把并发测试的断言污染
const concRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-conc-'))
const concEnv = { DSH_HOME: concRoot }
const concNotes = path.join(concRoot, 'memo', 'notes.jsonl')

const runner = path.join(concRoot, 'writer.mjs')
fs.writeFileSync(
  runner,
  `import fs from 'node:fs'
const store = await import(${JSON.stringify(storePath)})
const env = process.env
const prefix = env.PREFIX
const seedId = env.SEED_ID
// 忙等对齐出发时间，让两个进程真的同时挤锁，而不是一前一后跑完
while (Date.now() < Number(env.START_AT)) {}
for (let i = 0; i < 100; i += 1) {
  const n = store.addNote({ text: prefix + ' 并发写入第 ' + i + ' 条' }, env)
  if (!n || n.duplicate) { console.error('addNote 失败 ' + prefix + ' #' + i); process.exit(3) }
  // 每 5 条做一次「整文件重写」路径：这条路径最容易丢更新
  if (i % 5 === 4) {
    const r = store.updateNote(seedId, { text: prefix + ' 共享条更新 ' + i }, env)
    if (!r || r.writeFailed) { console.error('updateNote 失败 ' + prefix + ' #' + i); process.exit(4) }
  }
}
process.exit(0)
`,
)

const seed = store.addNote({ text: '并发测试的共享条：两个进程都会改它', force: true }, concEnv)
assert.ok(seed, '种子条没写进去')
const startAt = Date.now() + 700

function runChild(prefix) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [runner], {
      env: { ...process.env, DSH_HOME: concRoot, PREFIX: prefix, SEED_ID: seed.id, START_AT: String(startAt) },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`${prefix} 子进程超时（120s）`))
    }, 120000)
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err += d))
    child.on('error', reject)
    child.on('exit', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve({ out, err })
      else reject(new Error(`${prefix} 子进程退出码 ${code}：${err || out}`))
    })
  })
}

const t0 = Date.now()
await okAsync('两个 node 进程并发写完，退出码都是 0', async () => {
  const [a, b] = await Promise.all([runChild('P1'), runChild('P2')])
  const noise = (a.err + b.err).trim()
  assert.equal(noise, '', `子进程有告警：${noise}`)
})
const elapsed = Date.now() - t0

const after = store.readNotes(concEnv)
const texts = after.map((n) => n.text)
const countText = (needle) => texts.filter((t) => t === needle).length
const missingWrites = []
for (const prefix of ['P1', 'P2']) {
  for (let i = 0; i < 100; i += 1) {
    if (countText(`${prefix} 并发写入第 ${i} 条`) !== 1) missingWrites.push(`${prefix}#${i}`)
  }
}
const fileLines = fs.readFileSync(concNotes, 'utf8').split('\n').filter((x) => x.trim()).length
const finalReport = store.verifyNotes(concEnv)
const lockLeft = fs.existsSync(path.join(concRoot, 'memo', 'notes.jsonl.lock'))

console.log(`   耗时 ${elapsed}ms；最终 ${after.length} 条 / 文件 ${fileLines} 行；丢的写入 ${missingWrites.length} 个`)
console.log(`   体检：${JSON.stringify({ total: finalReport.total, ok: finalReport.ok, bad: finalReport.bad.length, dupIds: finalReport.dupIds.length, missing: finalReport.missingFields.length })}`)

ok('200 条并发写入一条不少', () => {
  assert.deepEqual(missingWrites, [], `丢了：${missingWrites.slice(0, 10).join(', ')}`)
})
ok('没有 id 重复、没有坏行、字段全合法', () => {
  assert.equal(finalReport.total, after.length, '文件行数跟读出来的条数对不上（有行被静默跳过）')
  assert.equal(finalReport.bad.length, 0, `有坏行：${JSON.stringify(finalReport.bad)}`)
  assert.equal(finalReport.dupIds.length, 0, `id 重复：${finalReport.dupIds.join(',')}`)
  assert.equal(finalReport.missingFields.length, 0, `字段问题：${JSON.stringify(finalReport.missingFields)}`)
  assert.equal(finalReport.ok, finalReport.total)
})
ok('锁用完就删，没留下残锁', () => assert.equal(lockLeft, false, '锁文件残留'))
ok('共享条被两个进程各更新 20 次，历史链还在', () => {
  const shared = after.filter((n) => n.text.startsWith('P1 共享条更新') || n.text.startsWith('P2 共享条更新'))
  assert.equal(shared.length, 40, `共享条更新丢了：只有 ${shared.length} 条`)
})

// ── 3b. 对照组：同样的两个进程，去掉锁会怎样 ──────────────────
// 一个测不出问题的并发测试等于没测。这段故意绕过 store，直接模拟改造前的
// readNotes → 改 → 整文件写回：两边都读到同一份旧快照，后写的把先写的抹掉。
// 它必须失败（丢一半），否则上面那些「没丢更新」的结论就不可信。
console.log('\n3b) 对照组：不加锁的 read-modify-write（预期丢更新）')
const ctlRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-ctl-'))
const ctlNotes = path.join(ctlRoot, 'notes.jsonl')
fs.writeFileSync(ctlNotes, '')
const ctlRunner = path.join(ctlRoot, 'nolock.mjs')
fs.writeFileSync(
  ctlRunner,
  `import fs from 'node:fs'
const file = process.env.FILE
const prefix = process.env.PREFIX
while (Date.now() < Number(process.env.START_AT)) {}
const read = () => fs.readFileSync(file, 'utf8').split('\\n').filter(Boolean)
const mine = Array.from({ length: 50 }, (_, i) =>
  JSON.stringify({ id: prefix + '_' + i, ts: Date.now(), text: prefix + ' 第 ' + i + ' 条', deleted: false }))
const base = read()           // ① 读
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150)  // ② 中间干点活（放大窗口）
fs.writeFileSync(file, [...base, ...mine].join('\\n') + '\\n')      // ③ 整文件写回，谁后写谁赢
`,
)
await okAsync('对照组的两个进程确实互相覆盖，证明测试 3 不是白测的', async () => {
  const start = Date.now() + 500
  const run = (prefix) =>
    new Promise((resolve, reject) => {
      const c = spawn(process.execPath, [ctlRunner], {
        env: { ...process.env, FILE: ctlNotes, PREFIX: prefix, START_AT: String(start) },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let err = ''
      c.stderr.on('data', (d) => (err += d))
      c.on('error', reject)
      c.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`对照组退出码 ${code}：${err.slice(0, 300)}`))))
    })
  await Promise.all([run('C1'), run('C2')])
  const survived = fs.readFileSync(ctlNotes, 'utf8').split('\n').filter(Boolean).length
  console.log(`   无锁对照组只活下来 ${survived}/100 条（丢 ${100 - survived} 条）`)
  assert.ok(survived < 100, `没有锁居然一条没丢（${survived} 条）：这说明并发窗口没造出来，测试 3 的结论不可信`)
})
fs.rmSync(ctlRoot, { recursive: true, force: true })

// ── 4. 锁语义：真锁会等、会超时；残锁会被作废 ────────────────
console.log('\n4) 文件锁语义')
const lockPath = path.join(tmpRoot, 'lock-test.lock')

await okAsync('别的进程正持锁时，超时报 LockTimeoutError', async () => {
  fs.writeFileSync(lockPath, '') // 先占位，避免子进程启动前的窗口被抢
  const holder = spawn(
    process.execPath,
    ['-e', 'const fs=require("fs");fs.writeFileSync(process.argv[1],JSON.stringify({pid:process.pid,at:Date.now()}));setTimeout(()=>{},1500)', lockPath],
    { stdio: 'ignore' },
  )
  try {
    const deadline = Date.now() + 5000
    let info = null
    while (Date.now() < deadline) {
      try {
        info = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
        if (info.pid) break
      } catch {
        /* 还没写进去 */
      }
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.ok(info?.pid, '子进程没拿到锁')
    const before = Date.now()
    let caught = null
    try {
      integrity.acquireFileLock(lockPath, { timeoutMs: 250, retryMs: 10 })
    } catch (e) {
      caught = e
    }
    const waited = Date.now() - before
    assert.ok(caught, '没抛错，说明根本没去抢锁')
    assert.equal(caught.code, 'LOCK_TIMEOUT')
    assert.ok(caught instanceof integrity.LockTimeoutError)
    assert.ok(waited >= 200 && waited < 1500, `等待时长异常：${waited}ms`)
    console.log(`   等了 ${waited}ms 后报错：${caught.message}`)
  } finally {
    holder.kill('SIGKILL')
  }
})

ok('超过 30 秒的残锁会被自动作废（进程被杀留下的）', () => {
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, at: Date.now() - 40000 }))
  const release = integrity.acquireFileLock(lockPath, { timeoutMs: 500 })
  try {
    const info = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
    assert.equal(info.pid, process.pid, '没抢到残锁')
    assert.ok(Date.now() - info.at < 1000)
  } finally {
    release()
  }
  assert.equal(fs.existsSync(lockPath), false, '释放后锁文件还在')
})

ok('同进程重入不会自锁死（嵌套写路径靠这个）', () => {
  const r1 = integrity.acquireFileLock(lockPath, { timeoutMs: 200 })
  const r2 = integrity.acquireFileLock(lockPath, { timeoutMs: 200 }) // 第二次必须立刻成功
  try {
    assert.ok(fs.existsSync(lockPath))
  } finally {
    r2()
    assert.ok(fs.existsSync(lockPath), '内层释放就把锁删了')
    r1()
  }
  assert.equal(fs.existsSync(lockPath), false)
})

ok('新鲜锁（2 秒前、别的 pid）不会被误判失效', () => {
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 999998, at: Date.now() - 2000 }))
  let caught = null
  try {
    integrity.acquireFileLock(lockPath, { timeoutMs: 120, retryMs: 10 })
  } catch (e) {
    caught = e
  }
  assert.ok(caught && caught.code === 'LOCK_TIMEOUT', '把活锁当死锁抢了')
  fs.unlinkSync(lockPath)
})

// ── 5. 备份导出/导入的安全边界 ──────────────────────────────
console.log('\n5) 备份导出 / 导入')

await okAsync('导出：坏行拒绝导出、不写文件，并报告坏行数量与行号', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-export-bad-'))
  try {
    const envB = { DSH_HOME: root }
    const dir = path.join(root, 'memo')
    fs.mkdirSync(dir, { recursive: true })
    const good1 = JSON.stringify({ id: 'm_1', ts: 1, text: '好行一', deleted: false })
    const good2 = JSON.stringify({ id: 'm_2', ts: 2, text: '好行二', deleted: false })
    // 第 2 行是写坏的半截 JSON
    fs.writeFileSync(path.join(dir, 'notes.jsonl'), [good1, '{"id":"m_bad","text":"断了', good2].join('\n') + '\n')
    fs.writeFileSync(path.join(dir, 'edges.jsonl'), JSON.stringify({ src: 'm_1', dst: 'm_2', rel: 'depends' }) + '\n')
    const out = path.join(root, 'out', 'backup.json')
    let caught = null
    try {
      backupMod.exportBackup(out, envB)
    } catch (e) {
      caught = e
    }
    assert.ok(caught, '坏行没有拒绝导出')
    assert.equal(caught.badCount, 1)
    assert.deepEqual(caught.badLines, [2])
    assert.match(caught.message, /1 行坏行/)
    assert.match(caught.message, /行号：2/)
    assert.equal(fs.existsSync(out), false, '坏行时仍写了导出文件')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

await okAsync('导出/导入使用传入的 env 路径；成功导出带完整 notes/edges', async () => {
  const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-export-env-'))
  const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-export-decoy-'))
  const rootC = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-export-import-'))
  const prevHome = process.env.DSH_HOME
  try {
    const envA = { DSH_HOME: rootA }
    const dirA = path.join(rootA, 'memo')
    fs.mkdirSync(dirA, { recursive: true })
    const notes = [
      { id: 'm_1', ts: 1, text: '导出第一条', deleted: false },
      { id: 'm_2', ts: 2, text: '导出第二条', deleted: true },
    ]
    const edges = [{ src: 'm_1', dst: 'm_2', rel: 'depends' }]
    fs.writeFileSync(path.join(dirA, 'notes.jsonl'), notes.map((n) => JSON.stringify(n)).join('\n') + '\n')
    fs.writeFileSync(path.join(dirA, 'edges.jsonl'), edges.map((e) => JSON.stringify(e)).join('\n') + '\n')
    fs.writeFileSync(
      path.join(dirA, 'config.json'),
      JSON.stringify({ enabled: true, extractApi: { apiKey: 'secret-key', model: 'x' } }),
    )
    // 诱饵目录：进程环境指到这里；若实现偷用 process.env 而不是传入的 env，就会导错/写错地方
    fs.mkdirSync(path.join(rootB, 'memo'), { recursive: true })
    fs.writeFileSync(
      path.join(rootB, 'memo', 'notes.jsonl'),
      JSON.stringify({ id: 'm_decoy', ts: 1, text: '诱饵', deleted: false }) + '\n',
    )
    process.env.DSH_HOME = rootB
    const out = path.join(rootA, 'backup.json')
    const r = backupMod.exportBackup(out, envA)
    assert.equal(r.counts.notes, 2, '导出没有用传入 env 的 notes')
    assert.equal(r.counts.edges, 1, '导出没有用传入 env 的 edges')
    const payload = JSON.parse(fs.readFileSync(out, 'utf8'))
    assert.equal(payload.data.notes.length, 2)
    assert.equal(payload.data.edges.length, 1)
    assert.equal(payload.data.config.extractApi.apiKey, '', 'config 里的 API Key 没脱敏')

    // 导入也走传入 env：写进 rootC，不动诱饵目录
    const r2 = backupMod.importBackup(out, { env: { DSH_HOME: rootC } })
    assert.equal(r2.notes, 2)
    assert.equal(r2.edges, 1)
    const importedNotes = fs.readFileSync(path.join(rootC, 'memo', 'notes.jsonl'), 'utf8')
    assert.ok(importedNotes.includes('导出第一条') && importedNotes.includes('导出第二条'))
    assert.ok(fs.readFileSync(path.join(rootC, 'memo', 'edges.jsonl'), 'utf8').includes('depends'))
    assert.ok(r2.snapshotDir.startsWith(path.join(rootC, 'memo')), '导入快照没落在传入 env 的目录')
    assert.ok(fs.readFileSync(path.join(rootB, 'memo', 'notes.jsonl'), 'utf8').includes('诱饵'), '诱饵目录被误写')
  } finally {
    process.env.DSH_HOME = prevHome
    for (const root of [rootA, rootB, rootC]) fs.rmSync(root, { recursive: true, force: true })
  }
})

// ── 收尾 ────────────────────────────────────────────────────
fs.rmSync(tmpRoot, { recursive: true, force: true })
fs.rmSync(concRoot, { recursive: true, force: true })
console.log(`\n${pass} 项通过${fail ? `，${fail} 项失败` : '，全部 OK'}`)
process.exitCode = fail ? 1 : 0
