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
import { exportDir } from '../lib/store.js'
import os from 'node:os'
import crypto from 'node:crypto'

const HOME = process.env.DSH_HOME || path.join(process.env.HOME || os.homedir(), '.dsh')
const MEMO = path.join(HOME, 'memo')
const FORMAT = 'dsh-memo-backup'
const VERSION = 1

function readJsonl(file) {
  try {
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
  } catch {
    return []
  }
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

export function exportBackup(outPath) {
  const notes = readJsonl(path.join(MEMO, 'notes.jsonl'))
  const edges = readJsonl(path.join(MEMO, 'edges.jsonl'))
  const config = redactConfig(readJson(path.join(MEMO, 'config.json')) || {})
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
function snapshotCurrent() {
  const dir = path.join(MEMO, 'backups')
  fs.mkdirSync(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 13)
  for (const name of ['notes.jsonl', 'edges.jsonl']) {
    const src = path.join(MEMO, name)
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(dir, `${name.replace('.jsonl', '')}-preimport-${stamp}.jsonl`))
    }
  }
  return dir
}

export function importBackup(file, { dryRun = false } = {}) {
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

  const backupDir = snapshotCurrent()
  const tmp = path.join(MEMO, `notes.jsonl.import.${process.pid}`)
  fs.writeFileSync(tmp, notes.map((n) => JSON.stringify(n)).join('\n') + '\n')
  fs.renameSync(tmp, path.join(MEMO, 'notes.jsonl'))
  if (edges.length) {
    const tmpE = path.join(MEMO, `edges.jsonl.import.${process.pid}`)
    fs.writeFileSync(tmpE, edges.map((e) => JSON.stringify(e)).join('\n') + '\n')
    fs.renameSync(tmpE, path.join(MEMO, 'edges.jsonl'))
  }
  return { notes: notes.length, live, edges: edges.length, snapshotDir: backupDir }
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