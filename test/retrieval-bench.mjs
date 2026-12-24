// 检索基准：回答「装本地模型前后到底差多少」。
//
// 做法：15 个真实问题 + 每题一条「标准答案」（用正则在记忆正文里匹配），
// 让三条检索路径跑同一批题，比 Hit@1 / Hit@3 和噪音率。
//
//   A 单池词面   —— 改造前的样子（415 条混排，2-gram OR）
//   B 分池词面   —— 现在的降级路径（模型没装时走这条）
//   C 本地语义   —— 现在的主路径（bge-small-zh，512 维）
//
// 用法：node test/retrieval-bench.mjs
//    有模型才会跑 C；没模型就只比 A/B，并提示去装。
import { searchNotes, noteKind, readNotes } from '../dsh-go-memo/lib/store.js'
import { recallSemantic, semanticStatus } from '../dsh-go-memo/lib/semantic.mjs'
import { shutdown } from '../dsh-go-memo/lib/embed.mjs'

if (!process.env.DSH_HOME) {
  console.error('这是本地数据基准：先设置 DSH_HOME（例如 DSH_HOME=/root/.dsh）再运行。')
  process.exit(1)
}
const env = process.env

// 标准答案写成「命中这条记忆正文里必须出现的片段」。
// 刻意写了几个换说法的题（"关思考" vs 记忆里的"关闭思考"），那是语义模型的强项。
const CASES = [
  { q: '插件删之前要注意什么', want: /插件清理口径/, kind: 'fact' },
  { q: '设置在哪里看', want: /看设置|设置入口|插件详情页/, kind: 'fact' },
  { q: '一次能导入几个角色卡', want: /导入角色卡一次上限/, kind: 'fact' },
  { q: '为什么开了梯子就连不上', want: /梯子/, kind: 'fact' },
  { q: '关思考为什么不起作用', want: /关闭思考|思考开关|推理等级/, kind: 'fact' },
  { q: '发版谁说了算', want: /发版必须由/, kind: 'fact' },
  { q: '锁屏以后任务怎么停了', want: /锁屏/, kind: 'fact' },
  { q: '世界书太大卡崩了怎么办', want: /世界书/, kind: 'fact' },
  { q: '删素材的规矩', want: /删除素材的规矩/, kind: 'fact' },
  { q: '中文检索该怎么切词', want: /中文检索|FTS5/, kind: 'fact' },
  { q: '她生日是哪天', want: /生日/, kind: 'event' },
  { q: '家里人对我们的事什么态度', want: /家里/, kind: 'event' },
  { q: '她数学成绩怎么样', want: /数学/, kind: 'event' },
  { q: '我们第一次见面是哪天', want: /见面/, kind: 'event' },
  { q: '她生气的时候怎么哄', want: /哄|生气|雷区/, kind: 'event' },
]

const CUES = /她|老婆|宝宝|家里|家人|妈妈|爸爸|生日|见面|吵架|吃饭|学校|数学|睡|梦|哭|礼物|纪念日|回我|想我/

/** A：单池词面——就是改造前的行为，不带 kind。 */
function runA(q, limit = 3) {
  return searchNotes(q, env, limit).map((h) => ({ note: h.note, score: h.score }))
}

/** B：分池词面——按线索词路由，主池 + 副池高门槛补位。 */
function runB(q, limit = 3) {
  const wantsEvent = CUES.test(q)
  const mainKind = wantsEvent ? 'event' : 'fact'
  const sideKind = wantsEvent ? 'fact' : 'event'
  const main = searchNotes(q, env, limit + 3, { kind: mainKind }).filter((h) => h.score >= 1)
  const side = searchNotes(q, env, 3, { kind: sideKind }).filter((h) => h.score >= 2.2)
  return [...main, ...side].slice(0, limit).map((h) => ({ note: h.note, score: h.score }))
}

/** C：本地语义——现在是注入的第一档。 */
async function runC(q, limit = 3) {
  const wantsEvent = CUES.test(q)
  const r = await recallSemantic(q, env, limit, { kind: wantsEvent ? 'event' : 'fact' })
  return (r || []).map((h) => ({ note: h.note, score: h.cos }))
}

const hitAt = (hits, want, k) => hits.slice(0, k).some((h) => want.test(h.note.text))
const crossPool = (hits, kind) => hits.filter((h) => noteKind(h.note) !== kind).length

async function main() {
  const total = readNotes(env).filter((n) => !n.deleted).length
  const st = semanticStatus(env)
  console.log(`检索基准 · 记忆 ${total} 条 · 语义模型 ${st.ready ? `${st.model}（已建库 ${st.cached}）` : '未安装'}`)
  console.log(`题目 ${CASES.length} 道（fact ${CASES.filter((c) => c.kind === 'fact').length} / event ${CASES.filter((c) => c.kind === 'event').length}）\n`)

  const rows = []
  let cOk = st.ready

  for (const c of CASES) {
    const a = runA(c.q)
    const b = runB(c.q)
    const cc = cOk ? await runC(c.q) : null
    if (cOk && cc === null) cOk = false // 中途挂了就别再算 C
    rows.push({ c, a, b, cc })
  }

  const sum = (k, sel) => rows.filter((r) => sel(r)).length
  const pct = (n) => `${Math.round((n / CASES.length) * 100)}%`

  const h1A = sum('a', (r) => hitAt(r.a, r.c.want, 1))
  const h3A = sum('a', (r) => hitAt(r.a, r.c.want, 3))
  const h1B = sum('b', (r) => hitAt(r.b, r.c.want, 1))
  const h3B = sum('b', (r) => hitAt(r.b, r.c.want, 3))
  const h1C = cOk ? sum('c', (r) => hitAt(r.cc, r.c.want, 1)) : 0
  const h3C = cOk ? sum('c', (r) => hitAt(r.cc, r.c.want, 3)) : 0

  const noiseA = rows.reduce((s, r) => s + crossPool(r.a, r.c.kind), 0)
  const noiseB = rows.reduce((s, r) => s + crossPool(r.b, r.c.kind), 0)
  const noiseC = cOk ? rows.reduce((s, r) => s + crossPool(r.cc, r.c.kind), 0) : 0

  console.log('路径            Hit@1    Hit@3    串池噪音(条)')
  console.log('A 单池词面      ' + `${pct(h1A)}`.padEnd(9) + `${pct(h3A)}`.padEnd(10) + noiseA)
  console.log('B 分池词面      ' + `${pct(h1B)}`.padEnd(9) + `${pct(h3B)}`.padEnd(10) + noiseB)
  console.log('C 本地语义      ' + (cOk ? `${pct(h1C)}`.padEnd(9) + `${pct(h3C)}`.padEnd(10) + noiseC : '（未装模型，跳过）'))

  console.log('\n逐题（✓ 命中 / ✗ 未中）')
  for (const r of rows) {
    const m = (hits, k) => (hitAt(hits, r.c.want, k) ? '✓' : '✗')
    const seg = `  ${r.c.q.padEnd(16)} A${m(r.a, 1)}${m(r.a, 3)}  B${m(r.b, 1)}${m(r.b, 3)}  ` + (r.cc ? `C${m(r.cc, 1)}${m(r.cc, 3)}` : 'C -')
    console.log(seg + `   [${r.c.kind}]`)
    if (r.cc) {
      const missA = !hitAt(r.a, r.c.want, 1) && hitAt(r.cc, r.c.want, 1)
      if (missA) console.log(`      ↑ 词面 Top1 漏了、语义补上：${r.cc[0].note.text.slice(0, 40)}`)
    }
  }

  if (!cOk) console.log('\n（没装模型：node scripts/fetch-model.mjs）')
  await shutdown()
}

main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
