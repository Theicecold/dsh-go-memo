// 数据完整性：坏行隔离 + notes.jsonl 的文件锁。
//
// 为什么单独一个文件而不是塞进 store.js：
//   store.js 已经四百多行、全是业务（检索/分池/回收站），完整性的机制跟业务没关系，
//   混在一起以后没人敢动。这里只放两种「跟记忆内容无关」的机械动作：
//     ① 一行 jsonl 到底能不能当记忆用（parseNoteLines）
//     ② 两个进程别同时改同一个文件（withFileLock）
//   store.js 负责路径和业务语义，通过参数把文件路径传进来 —— 也顺便避开了两个模块
//   互相 import 的循环依赖。
//
// 只用 node 内置模块：这个插件要能一直保持 0 依赖。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// ── 锁参数 ──────────────────────────────────────────────
// 30 秒：一次正常的写入是毫秒级，超过 30 秒还挂着的锁基本只有一种成因——进程被杀/断电，
// 锁文件没来得及删。手机场景（后台被杀、电量耗尽）这种事很常见，所以要能自动失效，
// 否则一次意外就把记忆本永久锁死。
export const LOCK_STALE_MS = 30_000
// 等锁的上限。写入本身是毫秒级，5 秒等不到说明对面卡死或崩了，这时该报错而不是无限等。
export const LOCK_TIMEOUT_MS = 5_000
export const LOCK_RETRY_MS = 20

/** 拿不到锁时抛这个，让调用方自己决定「报错」还是「降级」。 */
export class LockTimeoutError extends Error {
  constructor(lockPath, waitedMs, holder) {
    super(`拿不到文件锁 ${lockPath}（等了 ${waitedMs}ms，占用者：${holder || '未知'}）`)
    this.name = 'LockTimeoutError'
    this.code = 'LOCK_TIMEOUT'
    this.lockPath = lockPath
    this.waitedMs = waitedMs
    this.holder = holder || ''
  }
}

/**
 * 同步睡眠。
 * 为什么不用 setTimeout：整条写入链路（addNote / setDeleted / updateNote）都是同步 API，
 * 改成异步会波及 tools.js、index.js、panel.js 的调用点，这次冻结在这个文件里。
 * 同步等锁的副作用是阻塞事件循环，但临界区只有几毫秒，阻塞时长远小于一次 await 的调度。
 */
function sleepSync(ms) {
  if (!(ms > 0)) return
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    // 极端环境没有 SharedArrayBuffer 就忙等，宁可烧一点 CPU 也不能少等
    const end = Date.now() + ms
    while (Date.now() < end) {
      /* 忙等 */
    }
  }
}

// 本进程已经持有的锁。value 是重入深度。
// 为什么需要重入：updateNote 会先拿锁、再调 addNote（addNote 自己也要拿锁），
// 如果锁不可重入，这里就是自己把自己等死（同步等锁 = 死锁，没有超时也解不开）。
const held = new Map()

function readLockRecord(key) {
  try {
    const raw = fs.readFileSync(key, 'utf8')
    let info = null
    try {
      info = JSON.parse(raw)
    } catch {
      /* 崩在 open 和 write 之间会留下空文件，下面用 mtime 兜底 */
    }
    let mtimeMs = 0
    try {
      mtimeMs = fs.statSync(key).mtimeMs
    } catch {
      /* 刚被别的进程删掉，按 0 处理 */
    }
    return { raw, info, mtimeMs }
  } catch (e) {
    if (e.code === 'ENOENT') return null
    return { raw: '', info: null, mtimeMs: 0 }
  }
}

function describeHolder(rec) {
  if (!rec) return ''
  const pid = Number(rec.info?.pid)
  const at = Number(rec.info?.at)
  if (Number.isFinite(pid)) {
    const when = Number.isFinite(at) ? new Date(at).toISOString().slice(11, 19) : '?'
    return `pid ${pid} @ ${when}`
  }
  return rec.raw ? `内容不可解析（${rec.raw.slice(0, 40)}）` : '空锁文件'
}

/** 这个锁是不是已经失效了（持有者崩了 / 持有了太久）。 */
function isStale(rec, staleMs, now) {
  if (!rec) return true
  const at = Number(rec.info?.at)
  if (rec.info && Number.isFinite(at)) {
    // pid 是本进程、但本进程的 held 里没有它 —— 只可能是上次运行（pid 被复用）留下的残骸。
    // 这种情况立刻作废，不用等 30 秒。
    if (Number(rec.info.pid) === process.pid) return true
    return now - at > staleMs
  }
  // 内容读不出来：靠 mtime。刚被创建的文件 mtime 很新，所以要等，不能立刻抢。
  return now - (rec.mtimeMs || 0) > staleMs
}

/**
 * 删掉失效的锁。
 * 删之前再读一遍确认「看到的还是刚才那份」：另一个进程可能已经抢到新锁了，
 * 这时把新的删掉就会变成两个进程同时写。这是 best-effort —— 本地单机够用，
 * 不做分布式级别的保证（也不该用文件锁去做那种事）。
 */
function breakLock(key, rec) {
  // rec 为 null 表示「刚才还在、现在没了」——已经有人删掉了，直接重试抢锁，别再读一遍
  if (!rec) return
  const again = readLockRecord(key)
  if (!again) return
  if (again.raw !== rec.raw) return
  try {
    fs.unlinkSync(key)
  } catch {
    /* 别人先删了也一样 */
  }
}

function release(key) {
  const depth = held.get(key) || 0
  if (depth > 1) {
    held.set(key, depth - 1)
    return
  }
  held.delete(key)
  try {
    fs.unlinkSync(key)
  } catch {
    /* 已被判为失效并被别人删掉：不重复报错 */
  }
}

/**
 * 原子拿锁：openSync(path, 'wx') —— O_CREAT|O_EXCL，内核保证同一路径只有一个赢家。
 * 拿不到就等一会儿重试，超时抛 LockTimeoutError。
 * 返回释放函数（必须放在 finally 里调）。
 */
export function acquireFileLock(lockPath, opts = {}) {
  const key = path.resolve(lockPath)
  const depth = held.get(key) || 0
  if (depth > 0) {
    held.set(key, depth + 1)
    return () => release(key)
  }

  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : LOCK_TIMEOUT_MS
  const staleMs = Number(opts.staleMs) > 0 ? Number(opts.staleMs) : LOCK_STALE_MS
  const retryMs = Number(opts.retryMs) > 0 ? Number(opts.retryMs) : LOCK_RETRY_MS
  try {
    fs.mkdirSync(path.dirname(key), { recursive: true })
  } catch {
    /* 目录建不出来时下面的 open 会给出真正的错误 */
  }

  const started = Date.now()
  let holder = ''
  for (;;) {
    try {
      const fd = fs.openSync(key, 'wx')
      try {
        // 写 pid + 时间戳：崩溃后靠它判断「这把锁是不是死的」。
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), host: os.hostname() }))
      } finally {
        fs.closeSync(fd)
      }
      held.set(key, 1)
      return () => release(key)
    } catch (e) {
      if (e.code !== 'EEXIST') throw e // 权限/磁盘满之类，交给调用方报错，不伪装成「忙」
      const rec = readLockRecord(key)
      holder = describeHolder(rec)
      const now = Date.now()
      if (isStale(rec, staleMs, now)) {
        breakLock(key, rec)
        continue // 立刻重试，不睡
      }
      const waited = now - started
      if (waited >= timeoutMs) throw new LockTimeoutError(key, waited, holder)
      sleepSync(Math.min(retryMs, Math.max(1, timeoutMs - waited)))
    }
  }
}

/** 拿锁 → 执行 → finally 释放。fn 的返回值原样返回，异常原样抛（锁一定被释放）。 */
export function withFileLock(lockPath, fn, opts) {
  const releaseLock = acquireFileLock(lockPath, opts)
  try {
    return fn()
  } finally {
    releaseLock()
  }
}

// ── 坏行识别 / 隔离 ─────────────────────────────────────

/** 单行原文在报告里的截断长度（隔离区写的是原文，这里只是给 report 看的摘要）。 */
const RAW_SNIPPET = 400
/** 超过这个长度的单行不当记忆处理，也不写进隔离区（防止一条畸形行把隔离区撑爆）。 */
const RAW_LIMIT = 64 * 1024
/** 隔离区上限。到了就不再追加，但计数照算 —— 隔离区是给人看的，不该无限长。 */
const BAD_MAX_BYTES = 512 * 1024

function fieldProblems(n) {
  const problems = []
  const id = n?.id
  if (typeof id !== 'string' || !id.trim()) problems.push('id 缺失或不是字符串')
  const text = n?.text
  if (typeof text !== 'string') problems.push('text 缺失或不是字符串')
  else if (!text.trim()) problems.push('text 为空')
  const ts = n?.ts
  if (typeof ts !== 'number' || !Number.isFinite(ts)) problems.push('ts 不是有限数字')
  return problems
}

/**
 * 把 notes.jsonl 的原文切成「能用的记忆 / 坏行 / 字段有问题的行」。
 *
 * 判据分两档，别混：
 *   · 坏行（bad）—— 当不成一条记忆：JSON 解析不出来、不是对象、text 根本读不出来。
 *     这些要进隔离区，因为它现在就是不可用的数据，留在原地只会被每次读取静默跳过。
 *   · 字段问题（missing）—— 能读出来，但字段可疑（id 空、ts 是字符串、text 是空白串）。
 *     这些**不进隔离区**：记忆本身还能用，硬隔离等于把用户的记忆藏起来。
 *     它们只作为体检报告里的线索，让人自己决定修还是删。
 * 这个区分是刻意的：隔离区里躺着的东西应该是「抢救材料」，不是「待办清单」。
 */
export function parseNoteLines(raw) {
  const rows = []
  const notes = []
  const bad = []
  const missing = []
  let total = 0
  if (typeof raw !== 'string' || !raw) return { total, rows, notes, bad, missing }

  const lines = raw.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1
    const s = lines[i].trim()
    if (!s) continue
    total += 1

    let value
    try {
      value = JSON.parse(s)
    } catch (e) {
      bad.push({ line: lineNo, raw: s.slice(0, RAW_SNIPPET), reason: `JSON 解析失败：${e.message}` })
      continue
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      bad.push({ line: lineNo, raw: s.slice(0, RAW_SNIPPET), reason: '这一行不是 JSON 对象' })
      continue
    }

    const problems = fieldProblems(value)
    const row = { line: lineNo, id: typeof value.id === 'string' ? value.id : '', problems, value }
    rows.push(row)

    if (problems.length) {
      missing.push({ line: lineNo, id: row.id, problems })
      // text 用不了 → 这条记忆读不出来，进隔离区
      if (problems.some((p) => p.startsWith('text'))) {
        bad.push({
          line: lineNo,
          raw: s.slice(0, RAW_SNIPPET),
          reason: `字段不合法：${problems.join('，')}`,
          oversized: s.length > RAW_LIMIT, // 巨行只留摘要，隔离区不收
        })
        continue
      }
    }
    notes.push(value)
  }
  return { total, rows, notes, bad, missing }
}

function countBadLines(badFile) {
  try {
    return fs
      .readFileSync(badFile, 'utf8')
      .split('\n')
      .filter((x) => x.trim()).length
  } catch {
    return 0
  }
}

/**
 * 把坏行追加进隔离区（notes.jsonl.bad）。
 *
 * 设计取舍：
 *   · 只写原始行，不写「原因」。隔离区的第一用途是抢救 —— 修好那一行就能直接粘回
 *     notes.jsonl；掺了注释反而污染成不可回灌的格式。原因是 verifyNotes 报告的活。
 *   · 按原文去重。读 notes.jsonl 会反复触发隔离，不去重的话每读一次就多一份副本，
 *     几次注入之后隔离区自己就成了垃圾场。
 *   · 不删 notes.jsonl 里的原行。源文件是唯一真源，删不删是人的决定，不是一次读的副作用；
 *     而且并发读的时候改源文件等于制造新的损坏。所以隔离 = 复制一份 + 记账。
 */
export function appendQuarantine(badFile, badRows) {
  if (!Array.isArray(badRows) || !badRows.length) return 0
  try {
    let existing = ''
    try {
      existing = fs.readFileSync(badFile, 'utf8')
    } catch {
      existing = ''
    }
    if (existing.length > BAD_MAX_BYTES) return 0 // 隔离区封顶，别为了记账把它撑成第 11 个备份
    const seen = new Set(
      existing
        .split('\n')
        .map((x) => x.trim())
        .filter(Boolean),
    )
    let added = 0
    let chunk = ''
    for (const row of badRows) {
      const raw = String(row?.raw || '').trim()
      if (!raw || seen.has(raw)) continue
      if (row?.oversized) continue // 畸形巨行不值得进隔离区，报告里有行号
      seen.add(raw)
      chunk += raw + '\n'
      added += 1
    }
    if (!chunk) return 0
    const fd = fs.openSync(badFile, 'a')
    try {
      fs.writeSync(fd, chunk)
      try {
        fs.fsyncSync(fd) // 隔离是为了「事后还能救」，落盘才算数
      } catch {
        /* fsync 失败不阻断读取 */
      }
    } finally {
      fs.closeSync(fd)
    }
    return added
  } catch {
    return 0 // 隔离失败绝不打断读取 —— 记忆读不出来比记账失败严重得多
  }
}

/**
 * 体检。只读，不隔离、不修任何东西：体检工具自己会改数据是灾难。
 * 返回结构固定，调用方（tools.js 里的 memo_doctor）可以直接拼字符串。
 */
export function verifyNotesFile({ file, badFile } = {}) {
  const report = {
    total: 0,
    ok: 0,
    bad: [],
    dupIds: [],
    dupIdDetail: [],
    missingFields: [],
    quarantined: 0,
    error: null,
  }
  try {
    report.quarantined = countBadLines(badFile)
    let raw = ''
    try {
      raw = fs.readFileSync(file, 'utf8')
    } catch (e) {
      if (e.code !== 'ENOENT') report.error = e.message
      return report
    }

    const parsed = parseNoteLines(raw)
    report.total = parsed.total
    report.bad = parsed.bad
    report.missingFields = parsed.missing

    // id 重复：按行记。第一条算正常，后面的才算重复 —— 不然本来好好的那条也会被标红。
    const byId = new Map()
    for (const row of parsed.rows) {
      if (!row.id) continue
      if (!byId.has(row.id)) byId.set(row.id, [])
      byId.get(row.id).push(row.line)
    }
    for (const [id, lines] of byId) {
      if (lines.length > 1) {
        report.dupIds.push(id)
        report.dupIdDetail.push({ id, lines, count: lines.length })
      }
    }

    let ok = 0
    for (const row of parsed.rows) {
      if (row.problems.length) continue // 字段有问题的行不算 ok
      const first = byId.get(row.id)?.[0]
      if (row.line !== first) continue // 重复 id 的后来者不算 ok
      ok += 1
    }
    report.ok = ok

    // 分类计数：一行 JSON 可能同时「字段有问题」和「被隔离」，所以不保证相加等于 total，
    // 但每个数字都能独立对上，报告里分开念更清楚。
    report.counts = {
      lines: parsed.total,
      unparseable: parsed.bad.filter((x) => x.reason.startsWith('JSON')).length,
      unusable: parsed.bad.filter((x) => !x.reason.startsWith('JSON')).length,
      fieldIssues: parsed.missing.length,
      duplicateRows: report.dupIds.length,
      duplicateExtra: report.dupIdDetail.reduce((a, x) => a + x.count - 1, 0),
    }
    return report
  } catch (e) {
    report.error = String(e?.message || e)
    return report
  }
}

/** 给体检用的锁状态：现在有没有锁、持有者是谁、是不是已经失效。 */
export function lockStatus(lockPath, staleMs = LOCK_STALE_MS) {
  try {
    const rec = readLockRecord(lockPath)
    if (!rec) return { locked: false, stale: false, holder: '', at: 0, pid: 0 }
    const at = Number(rec.info?.at) || 0
    return {
      locked: true,
      stale: isStale(rec, staleMs, Date.now()),
      holder: describeHolder(rec),
      at,
      pid: Number(rec.info?.pid) || 0,
    }
  } catch {
    return { locked: false, stale: false, holder: '', at: 0, pid: 0 }
  }
}