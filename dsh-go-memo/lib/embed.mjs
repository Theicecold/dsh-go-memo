// 向量检索的 Node 侧客户端：只管「把文本递出去，把向量拿回来」。
//  ├─ 懒启动：第一次真要用才 spawn python sidecar，之后一直复用
//  ├─ 行协议：一行一个 JSON，带 id 对号；每次请求有超时，超时就 kill 重启
//  └─ 全线兜底：任何失败都返回 null，绝不 throw —— 记忆坏了也不能阻断对话
//
// 为什么要 sidecar 而不是在 Node 里重算一遍：onnxruntime + 分词器在 python 那边现成，
// 换到 Node 要拖一堆依赖，而这个插件一直保持 0 npm 依赖。
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

/** 跟 store.js 的 memoRoot 同一条约定；自己算一遍，省得两个模块互相 import 成环。 */
export function memoRoot(env = process.env) {
  const home = env.DSH_HOME || path.join(env.HOME || '/root', '.dsh')
  return path.join(home, 'memo')
}

const SERVICE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'py', 'embed_service.py')
const MODEL_NAME = 'bge-small-zh'

/** 默认值。5s 是按实测（单次查询 12ms）留的极大余量，正常永远碰不到。 */
const DEFAULT_TIMEOUT_MS = 5000
const READY_TIMEOUT_MS = 20000 // 冷启动要加载 23MB 模型，给宽一点
const MAX_TEXTS = 256
const MAX_CHARS = 4000
const MAX_CARRIER = 4 * 1024 * 1024 // stdout 半行缓存上限，防对端乱吐字节把内存吃光

function modelDir(env) {
  const custom = env?.DSH_MEMO_MODEL_DIR ?? process.env.DSH_MEMO_MODEL_DIR
  return custom || path.join(memoRoot(env), 'models', MODEL_NAME)
}

function timeoutMs(env) {
  // 两处都看：调用方传的 env 常常只有 { DSH_HOME }，不是 process.env，
  // 只读 env 的话环境变量永远读不到（实测踩过：设了 20 秒仍然是 5 秒超时）。
  const raw = env?.DSH_MEMO_EMBED_TIMEOUT ?? process.env.DSH_MEMO_EMBED_TIMEOUT
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_TIMEOUT_MS
}

function dbg(env, ...args) {
  if (env && env.DSH_MEMO_DEBUG) console.error('[memo/embed]', ...args)
}

/** 模型文件齐了才算「能用」。缺一个就静默降级到词面检索。 */
export function embedReady(env = process.env) {
  const dir = modelDir(env)
  for (const f of ['model_q8.onnx', 'tokenizer.json', 'config.json']) {
    try {
      if (!fs.statSync(path.join(dir, f)).size) return false
    } catch {
      return false
    }
  }
  return true
}

// ── 进程状态 ──────────────────────────────────────────────────────
// 每个子进程一个 pg 对象，pending 挂在它身上：老进程的 exit 事件
// 不能把新进程在飞的请求打回 null（这个坑实测踩过）。
let pg = null // { child, ready: Promise<number|null>, pending: Map, carrier, stderr }
let seq = 0
let queue = Promise.resolve() // 请求串行化：一次只让 sidecar 干一件事
// 模型/依赖坏了时，Python 会立刻报 ready:false。此前只认 ready:true，白白等到 20 秒超时，
// 而且下一轮再拉一遍。失败后短暂退避，让检索尽快落回词面，而不是反复拉进程。
let readyFailUntil = 0

function failAll(p, value) {
  for (const [, item] of p.pending) {
    clearTimeout(item.timer)
    item.resolve(value)
  }
  p.pending.clear()
}

/** 只拆掉这一个进程，并让它的在飞请求返回 null。 */
function teardown(p, why, env) {
  if (!p || p.dead) return
  p.dead = true
  if (pg === p) {
    pg = null
    queue = Promise.resolve()
  }
  failAll(p, null)
  dbg(env, 'teardown', why)
  try {
    p.child.kill('SIGKILL')
  } catch {
    /* 已经死了 */
  }
}

/** 拉起 sidecar 并等它报 ready。失败（python 不在、模型烂了、超时）返回 null。 */
function ensureProc(env) {
  if (Date.now() < readyFailUntil) return Promise.resolve(null)
  if (pg && !pg.dead) return pg.ready
  const script = SERVICE
  if (!fs.existsSync(script)) return Promise.resolve(null)
  if (!embedReady(env)) return Promise.resolve(null)

  let c
  try {
    c = spawn(env.DSH_MEMO_PYTHON || 'python3', ['-u', script, modelDir(env)], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...env, PYTHONIOENCODING: 'utf-8' },
    })
  } catch (e) {
    dbg(env, 'spawn failed', e?.message)
    return Promise.resolve(null)
  }

  const p = { child: c, ready: null, pending: new Map(), carrier: '', stderr: [], dead: false }
  pg = p

  // stdin 断了（对端已死）不能变成未捕获的 EPIPE 把引擎带崩
  c.stdin.on('error', () => {})

  p.ready = new Promise((resolve) => {
    let settled = false
    const done = (dim) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(dim)
      if (dim == null && pg === p) teardown(p, 'not ready', env)
    }
    const timer = setTimeout(() => {
      dbg(env, 'ready timeout')
      readyFailUntil = Date.now() + 30_000
      done(null)
    }, READY_TIMEOUT_MS)

    c.stdout.setEncoding('utf8')
    c.stdout.on('data', (chunk) => {
      p.carrier += chunk
      if (p.carrier.length > MAX_CARRIER) {
        p.carrier = '' // 对端乱吐字节：丢掉，等下一个换行重新对齐
        return
      }
      let nl
      while ((nl = p.carrier.indexOf('\n')) >= 0) {
        const line = p.carrier.slice(0, nl).trim()
        p.carrier = p.carrier.slice(nl + 1)
        if (!line) continue
        let msg
        try {
          msg = JSON.parse(line)
        } catch {
          continue // 不是协议行（比如库自己打的字），忽略
        }
        if (msg && msg.id == null && Object.prototype.hasOwnProperty.call(msg, 'ready')) {
          if (!msg.ok) {
            if (msg.error) p.stderr.push(String(msg.error))
            readyFailUntil = Date.now() + 60_000
            dbg(env, 'sidecar not ready', msg.error || 'unknown')
          }
          done(msg.ok ? Number(msg.dim) || 0 : null)
          continue
        }
        onMessage(p, msg)
      }
    })

    c.stderr.setEncoding('utf8')
    c.stderr.on('data', (s) => {
      p.stderr.push(s)
      if (p.stderr.length > 8) p.stderr.shift()
    })

    c.on('error', (e) => {
      dbg(env, 'child error', e?.message)
      done(null)
      teardown(p, 'error', env)
    })
    c.on('exit', (code, sig) => {
      dbg(env, 'child exit', code, sig, p.stderr.join('').slice(-300))
      if (!settled) done(null)
      teardown(p, `exit ${code ?? sig}`, env)
    })
  })

  return p.ready
}

function onMessage(p, msg) {
  if (!msg || msg.id == null) return
  const item = p.pending.get(msg.id)
  if (!item) return
  p.pending.delete(msg.id)
  clearTimeout(item.timer)
  if (!msg.ok || !Array.isArray(msg.vectors)) {
    item.resolve(null)
    return
  }
  item.resolve(msg.vectors.map((v) => (Array.isArray(v) ? Float32Array.from(v) : new Float32Array(0))))
}

/** 发一条请求并等回包。超时就 kill 子进程、返回 null。 */
function request(p, env, payload) {
  return new Promise((resolve) => {
    if (p.dead || !p.child.stdin.writable) {
      resolve(null)
      return
    }
    const id = ++seq
    const timer = setTimeout(() => {
      p.pending.delete(id)
      resolve(null)
      teardown(p, 'request timeout', env)
    }, timeoutMs(env))
    timer.unref?.()
    p.pending.set(id, { resolve, timer })
    try {
      p.child.stdin.write(JSON.stringify({ id, ...payload }) + '\n')
    } catch (e) {
      clearTimeout(timer)
      p.pending.delete(id)
      resolve(null)
      teardown(p, 'write failed', env)
    }
  })
}

/** 串行化：前一个失败也不阻塞后一个。 */
function enqueue(task) {
  const run = queue.then(task, task)
  queue = run.then(
    () => {},
    () => {},
  )
  return run
}

/**
 * 文本 → 向量。返回 Float32Array[]；任何失败返回 null。
 * kind: 'query' 加检索指令前缀，'doc' 不加 —— 两边混用会明显掉点。
 */
export async function embedTexts(texts, kind = 'doc', env = process.env) {
  try {
    if (!Array.isArray(texts)) return null
    const list = texts
      .map((t) => String(t ?? '').trim())
      .filter(Boolean)
      .slice(0, MAX_TEXTS)
      .map((t) => t.slice(0, MAX_CHARS))
    if (list.length === 0) return []

    return await enqueue(async () => {
      const dim = await ensureProc(env)
      if (dim == null || !pg) return null
      return request(pg, env, { op: 'embed', texts: list, kind: kind === 'query' ? 'query' : 'doc' })
    })
  } catch (e) {
    dbg(env, 'embedTexts failed', e?.message)
    return null
  }
}

/** 余弦排序：返回 topK 的 { index, score }（index 指向传进来的 docVecs）。 */
export async function cosineTopK(queryVec, docVecs, k = 5) {
  try {
    const q = toVec(queryVec)
    if (!q) return []
    const docs = Array.isArray(docVecs) ? docVecs : []
    let qn = 0
    for (let i = 0; i < q.length; i += 1) qn += q[i] * q[i]
    qn = Math.sqrt(qn) || 1

    const scored = []
    for (let i = 0; i < docs.length; i += 1) {
      const d = toVec(docs[i])
      if (!d || d.length !== q.length) continue // 维度不一致说明模型换了，这条跳过
      let dot = 0
      let dn = 0
      for (let j = 0; j < q.length; j += 1) {
        dot += q[j] * d[j]
        dn += d[j] * d[j]
      }
      scored.push({ index: i, score: dot / (qn * (Math.sqrt(dn) || 1)) })
    }
    scored.sort((a, b) => b.score - a.score || a.index - b.index)
    const lim = Number.isFinite(+k) && +k > 0 ? Math.floor(+k) : 5
    return scored.slice(0, lim)
  } catch {
    return []
  }
}

function toVec(v) {
  if (v instanceof Float32Array) return v.length ? v : null
  if (Array.isArray(v)) return v.length ? Float32Array.from(v) : null
  return null
}

/** 收工：关 stdin 让对端自己退，500ms 还不走就 SIGKILL。引擎退出时也会顺手调一次。 */
export async function shutdown() {
  const p = pg
  pg = null
  queue = Promise.resolve()
  if (!p || p.dead) return
  p.dead = true
  failAll(p, null)
  const c = p.child
  await new Promise((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      resolve()
    }
    c.once('exit', finish)
    try {
      c.stdin.end()
    } catch {
      /* stdin 可能已经关了 */
    }
    setTimeout(() => {
      try {
        c.kill('SIGKILL')
      } catch {
        /* 已经死了 */
      }
      finish()
    }, 500)
  })
}

// 引擎进程没了也别留孤儿 python：退出时顺手带走
process.once('exit', () => {
  if (pg) {
    try {
      pg.child.kill('SIGKILL')
    } catch {
      /* 无所谓 */
    }
  }
})
