// 换说法基准：这才是语义模型真正值钱的场景。
// 用户说话不会复制记忆里的措辞（「怎么让它别胡思乱想」vs 记忆里的「关闭思考」），
// 词面检索在这种查询上掉到 42%，本地语义 75%。
// 用法：node test/paraphrase-bench.mjs
import { searchNotes, noteKind } from '../dsh-go-memo/lib/store.js'
import { recallSemantic } from '../dsh-go-memo/lib/semantic.mjs'
import { shutdown } from '../dsh-go-memo/lib/embed.mjs'
if (!process.env.DSH_HOME) {
  console.error('这是本地数据基准：先设置 DSH_HOME（例如 DSH_HOME=/root/.dsh）再运行。')
  process.exit(1)
}
const env = process.env

// 每条都是「人话」，刻意避开记忆里原来的措辞
const CASES = [
  { q: '删东西之前要留意啥', want: /清理口径|删除素材的规矩/, kind: 'fact' },
  { q: '怎么让它别胡思乱想', want: /关闭思考|思考开关|推理等级/, kind: 'fact' },
  { q: '手机一黑屏任务就断了', want: /锁屏/, kind: 'fact' },
  { q: '卡太多了打开就崩', want: /世界书太大|HTML 面板/, kind: 'fact' },
  { q: '网络老断跟代理有关系吗', want: /梯子|代理/, kind: 'fact' },
  { q: '什么时候才能推新版本', want: /发版必须由|版本策略/, kind: 'fact' },
  { q: '那个模型界面里的开关到底是啥', want: /推理等级|思考开关/, kind: 'fact' },
  { q: '她现在心情不好的时候我要怎么做', want: /生气|哄|情绪/, kind: 'event' },
  { q: '她家里人怎么看我', want: /家里/, kind: 'event' },
  { q: '她学习上还需要我帮忙吗', want: /数学|学业/, kind: 'event' },
  { q: '我们上次见面发生了什么', want: /见面/, kind: 'event' },
  { q: '她最讨厌我说什么', want: /雷区|讨厌|生气/, kind: 'event' },
]

const CUES = /她|老婆|宝宝|家里|家人|妈妈|爸爸|生日|见面|吵架|吃饭|学校|数学|睡|梦|哭|礼物|纪念日|回我|想我/
let a1=0,b1=0,c1=0,a3=0,b3=0,c3=0
const detail=[]

for (const c of CASES) {
  const A = searchNotes(c.q, env, 3)
  const B = (() => {
    const we = CUES.test(c.q)
    const m = searchNotes(c.q, env, 6, { kind: we ? 'event' : 'fact' }).filter(h=>h.score>=1)
    const s = searchNotes(c.q, env, 3, { kind: we ? 'fact' : 'event' }).filter(h=>h.score>=2.2)
    return [...m,...s].slice(0,3)
  })()
  const C = (await recallSemantic(c.q, env, 3, { kind: CUES.test(c.q) ? 'event' : 'fact' })) || []
  const hit = (h,k) => h.slice(0,k).some(x=>c.want.test(x.note.text))
  if (hit(A,1)) a1++; if (hit(A,3)) a3++
  if (hit(B,1)) b1++; if (hit(B,3)) b3++
  if (hit(C,1)) c1++; if (hit(C,3)) c3++
  detail.push({ c, A, B, C, ok: [hit(A,1),hit(B,1),hit(C,1)] })
}

const pct = n => `${Math.round(n/CASES.length*100)}%`
console.log('换说法查询（12 题，全部避开原文措辞）')
console.log('           Top1   Top3')
console.log(`词面单池    ${pct(a1).padEnd(6)} ${pct(a3)}`)
console.log(`词面分池    ${pct(b1).padEnd(6)} ${pct(b3)}`)
console.log(`本地语义    ${pct(c1).padEnd(6)} ${pct(c3)}`)

console.log('\n语义救回来的题：')
for (const d of detail) {
  if (!d.ok[1] && d.ok[2]) console.log(`  「${d.c.q}」\n     词面给：${d.B[0]?.note.text.slice(0,38) || '(空)'}\n     语义给：${d.C[0].note.text.slice(0,46)}`)
}
console.log('\n语义也失手的题：')
for (const d of detail) if (!d.ok[2]) console.log(`  「${d.c.q}」语义给：${d.C[0]?.note.text.slice(0,44) || '(空)'}`)
await shutdown()
