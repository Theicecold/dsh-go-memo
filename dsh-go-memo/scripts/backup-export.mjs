// 记忆本全量导出 / 导入。用来换设备、存档、或者给别人看。
//
// 为什么不用现有的「导出成文本」：那是给人读的纯文本，导不回来。
// 这里要的是**可往返**的格式——导出之后能在另一台机器上原样恢复。
//
// 格式：一个 JSON 文件，带版本号和校验，任何一环不对就拒绝导入（宁可不导，不要导一半）。
//   {
//     format: "dsh-memo-backup",
//     version: 1,
//     exportedAt: <毫秒>,
//     counts: { notes, edges, cards },
//     checksum: "<sha256 of data>",
//     data: { notes: [...], edges: [...], config: {...} }
//   }
//
// 用法：
//   node scripts/backup-export.mjs            # 导出到 Download/DSH-Go/
//   node scripts/backup-export.mjs --out /path/to/file.json
//   node scripts/backup-import.mjs <file> --dry-run
//   node scripts/backup-import.mjs <file>     # 真的导入（先自动备份现有数据）
import fs from 'node:fs'
import path from 'node:path'
import { exportDir, memoRoot, memoFile } from '../lib/store.js'
import { withFileLock } from '../lib/integrity.mjs'
import crypto from 'node:crypto'

const FORMAT = 'dsh-memo-backup'
const VERSION = 1

/**
 * 逐行解析 JSONL。坏行绝不静默跳过——跳过一行就等于导出一个「看起来成功、
 * 实际少了记忆」的备份，换设备恢复时才会发现，已经晚了。
 * 文件不存在按空处理（第一次用还没有 edges.jsonl 等情况）。
 */
function readJsonl(file, label = path.basename(file)) {
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (e) {
    if (e?.code === 'ENOENT') return []
    throw new Error(`读取 ${label} 失败：${e?.message || e}`)
  }
  const rows = []
  const bad = []
  const lines = raw.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const text = lines[i].trim()
    if (!text) continue
    try {
      const value = JSON.parse(text)
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        bad.push({ line: i + 1, reason: '不是 JSON 对象', raw: text.slice(0, 120) })
        continue
      }
      rows.push(value)
    } catch (e) {
      bad.push({ line: i + 1, reason: String(e?.message || e), raw: text.slice(0, 120) })
    }
  }
  if (bad.length) {
    const shown = bad.slice(0, 10).map((b) => b.line).join('、')
    const err = new Error(
      `${label} 有 ${bad.length} 行坏行（行号：${shown}${bad.length > 10 ? ' 等' : ''}；` +
        `第 ${bad[0].line} 行：${bad[0].reason}），已拒绝导出。` +
        `请先修复原文件或从 backups/ 的安全快照恢复后再试。`,
    )
    err.code = 'BACKUP_BAD_JSONL'
    err.badCount = bad.length
    err.badLines = bad.map((b) => b.line)
    err.bad = bad
    throw err
  }
  return rows
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function checksumOf(data) {
  return crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex')
}

/**
 * 导出的 config 只用于参考，不能带凭据。
 * 备份文件默认落在 Download/DSH-Go/（共享存储），会被网盘同步、被分享出去，
 * 把 extractApi.apiKey 原样打包进去等于顺手泄露一次密钥。
 */
function redactConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return {}
  const out = { ...cfg }
  if (out.extractApi && typeof out.extractApi === 'object') {
    const { apiKey, ...rest } = out.extractApi
    out.extractApi = { ...rest, apiKey: '' }
  }
  return out
}

export function exportBackup(outPath, env = process.env) {
  // 先完整读取并校验 notes/edges，任何坏行都在写文件之前抛错——不留下半份备份。
  const notes = readJsonl(memoFile('notes.jsonl', env), 'notes.jsonl')
  const edges = readJsonl(memoFile('edges.jsonl', env), 'edges.jsonl')
  const config = redactConfig(readJson(memoFile('config.json', env)) || {})
  const data = { notes, edges, config }
  const payload = {
    format: FORMAT,
    version: VERSION,
    exportedAt: Date.now(),
    counts: { notes: notes.length, edges: edges.length },
    checksum: checksumOf(data),
    data,
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  fs.writeFileSync(outPath, JSON.stringify(payload))
  return { path: outPath, counts: payload.counts, bytes: fs.statSync(outPath).size }
}

export function readBackup(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (raw?.format !== FORMAT) throw new Error('不是记忆本备份文件（format 不匹配）')
  if (Number(raw.version) > VERSION) throw new Error(`备份版本 ${raw.version} 比当前程序新，先升级`)
  const sum = checksumOf(raw.data)
  if (sum !== raw.checksum) throw new Error('校验失败：文件可能损坏或被改过')
  const notes = raw.data?.notes
  if (!Array.isArray(notes)) throw new Error('备份里没有 notes 数组')
  return raw
}

/** 导入前先备份现有数据（复用 store 的逻辑不方便，这里直接拷文件）。 */
function snapshotCurrent(env = process.env) {
  const root = memoRoot(env)
  const dir = path.join(root, 'backups')
  fs.mkdirSync(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 17)
  for (const name of ['notes.jsonl', 'edges.jsonl']) {
    const src = path.join(root, name)
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(dir, `${name.replace('.jsonl', '')}-preimport-${stamp}.jsonl`))
    }
  }
  return dir
}

export function importBackup(file, { dryRun = false, env = process.env } = {}) {
  const backup = readBackup(file)
  const notes = backup.data.notes
  const edges = Array.isArray(backup.data.edges) ? backup.data.edges : []
  const live = notes.filter((n) => !n.deleted && !n.supersededBy).length

  if (dryRun) {
    return {
      dryRun: true,
      notes: notes.length,
      live,
      edges: edges.length,
      exportedAt: new Date(backup.exportedAt).toISOString().slice(0, 19).replace('T', ' '),
    }
  }

  const dir = memoRoot(env)
  fs.mkdirSync(dir, { recursive: true })
  // 与 store 共用 notes.jsonl.lock：导入是整文件覆盖，必须排在正在进行的写入后面，
  // 否则引擎里的下一次写入会把刚导入的内容覆盖掉。
  const lockPath = memoFile('notes.jsonl.lock', env)
  return withFileLock(lockPath, () => {
    const backupDir = snapshotCurrent(env)
    const writeAtomic = (name, rows) => {
      const tmp = path.join(dir, `${name}.import.${process.pid}`)
      fs.writeFileSync(tmp, rows.map((n) => JSON.stringify(n)).join('\n') + (rows.length ? '\n' : ''))
      fs.renameSync(tmp, path.join(dir, name))
    }
    writeAtomic('notes.jsonl', notes)
    // 备份里没有边也要覆盖成空，不能留下旧关系连到已不存在的 id。
    writeAtomic('edges.jsonl', edges)
    return { notes: notes.length, live, edges: edges.length, snapshotDir: backupDir }
  })
}

// ── CLI ──────────────────────────────────────────────
const isMain = process.argv[1] && process.argv[1].endsWith('backup-export.mjs')
if (isMain) {
  const args = process.argv.slice(2)
  const outIdx = args.indexOf('--out')
  const out =
    outIdx >= 0 && args[outIdx + 1]
      ? args[outIdx + 1]
      : path.join(exportDir(process.env), `memo-backup-${new Date().toISOString().slice(0, 10)}.json`)
  try {
    const r = exportBackup(out)
    console.log(`已导出 ${r.counts.notes} 条记忆 / ${r.counts.edges} 条关系`)
    console.log(`  → ${r.path}  (${(r.bytes / 1024).toFixed(0)} KB)`)
    console.log('换设备时用：node scripts/backup-import.mjs <这个文件>')
  } catch (e) {
    console.error(`导出失败：${e.message}`)
    process.exitCode = 1
  }
}
