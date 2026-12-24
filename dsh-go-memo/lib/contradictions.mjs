// 矛盾检测：纯规则，不用模型。
//
// 为什么必须有这一层：
//   semantic.mjs 的 findSimilarPairs 只报余弦 ≥0.90 的「措辞几乎一样」。而真正要命的
//   矛盾长这样：
//     · 「她住在甲城区」vs「学校在乙湖区」—— 余弦 0.7 上下，落在噪音区，永远报不出来
//     · 「房租 2200」 vs 「房租 1800」 —— 数字一变，余弦反而掉下去
//   向量模型对「同一个属性、不同取值」几乎没有分辨力：它编码的是话题，不是槽位。
//   这类问题只能靠结构，不能靠相似度。
//
// 做法：
//   ① 先从**全部记忆**里建一份地名词典（见 buildGazetteer）。中文没分词，但地名有
//      「区/县/市/省/镇/村」这种后缀，先按后缀收；再把「在/到/去/回 + 2~3 字」
//      在语料里出现 ≥2 次的词也收进来（杭州、示例这类光杆地名）。**不写死任何具体地名**，
//      换一个人的记忆本照样能用。
//   ② 把正文切成小句（小句边界是标点，稳定），在小句里找「属性锚词」
//      （房租/工资/生日/住在/在…上学/老家），锚词后面的就是「值」。
//   ③ 主语取锚词前面最近的人称代词（她/我/用户），拿不到就用整条的主语。
//   ④ 同一 (主语, 属性) 下出现**不同**的值 → 候选矛盾。
//   ⑤ 一条记忆里自己就有多个值（「城市时间线：2 月示例…10 月杭州」）→ 不算矛盾，
//      单独归到 timeline，因为那是时间线，不是冲突。
//
// 关键教训（第一版写出来 56 对全是误报）：不能拿「在 + 后面几个汉字」直接当地名 ——
//   「在她面前炫耀」会抽出「她面前炫」，「回家才走」会抽出「处后给她」。
//   必须是**限制词表**里认识的词才算地名，否则宁可不抽。

import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { readNotes, eventSources } from './store.js'
import { eventDate } from './cards.mjs'

// 抽出来也不是地名的词
const NOT_PLACE = new Set([
  '家里', '学校', '公司', '医院', '宿舍', '这里', '那里', '这边', '那边', '外地',
  '路上', '网上', '群里', '床上', '教室', '食堂', '楼下', '楼上', '门口', '外面',
  '一起', '自己', '别人', '对方', '老家', '心里', '面前', '身边', '家里', '梦里',
  '班上', '班里', '学校', '家里', '手机', '微信', '群里', '家', '她面', '我面', '你面',
  '外面', '前面', '后面', '里面', '底下', '上面', '下面', '手上', '身上', '嘴上',
])

// 含这些功能字的候选一律不是地名（「某人的禁区」「时用超市」「台芒下市」都是这么来的）
const FUNC_CHARS = /[的了是在我她你他它们这那跟就都也还时用要会不能上下大小多个些把被给让没很太么呢吧啊地裡里]/
const FUNC_WORD = /^[的了是在我她你他它们这那跟就都也还时用要会不能上下大小多个些把被给让没很太么呢吧啊地裡里]+$/
// 注意：州 是城市名的一部分，规范化时不能剥掉（杭州 不能变成 杭）。
const PLACE_SUFFIX = /(?:区|县|市|省|镇|村)$/
const FUNC_CHARS_G = /^[的了是在我她你他它们这那跟就都也还时用要会不能上下大小多个些把被给让没很太么呢吧啊地裡里]+/g
// 光杆地名后面接这些词才算地名（「在杭州上班」「到甲城站」）；「去上班」不算
const PLACE_FOLLOWER = /^(?:站|南站|东站|市|区|这边|那边|出差|上班|上学|读书|生活|工作|老家|玩|住)/
const CLAUSE_SPLIT = /[，。；;！？!?\n、（）()「」“”"]+/

/**
 * 地名词典。两种来源：
 *   A. 带行政后缀的（甲城区→甲城、乙湖区→乙湖、示例市→示例）
 *   B. 「在/到/去/回/住 + 2~3 字」在语料里出现 ≥2 次的词（杭州、示例这种光杆写法）
 * 全是数据里长出来的，没有写死任何一个地名。
 */
export function buildGazetteer(texts) {
  const suffixCount = new Map()
  const bareCount = new Map()
  for (const t of texts) {
    const s = String(t || '')
    for (const m of s.matchAll(/([\u4e00-\u9fff]{1,3}?)(区|县|市|省|镇|村|州)/g)) {
      const name = m[1].replace(FUNC_CHARS_G, '')
      if (name.length < 2) continue
      if (NOT_PLACE.has(name)) continue
      const raw = name + m[2]
      suffixCount.set(raw, (suffixCount.get(raw) || 0) + 1)
    }
    for (const m of s.matchAll(/(?:住在|住|人在|定居在?|搬去|搬回|在|到|去|回)([\u4e00-\u9fff]{2,4})/g)) {
      // 从锚词后取 2~4 字，再挑 2/3 字前缀；“在杭州上班”要能把 杭州 留下，
      // 同时别把跟随的“上班”也算进地名候选。
      const cap = m[1]
      for (const len of [2, 3]) {
        if (cap.length < len) continue
        const v = cap.slice(0, len)
        if (NOT_PLACE.has(v) || FUNC_WORD.test(v)) continue
        const rest = cap.slice(len) + s.slice(m.index + m[0].length)
        bareCount.set(v, (bareCount.get(v) || 0) + (PLACE_FOLLOWER.test(rest) ? 2 : 1))
      }
    }
  }
  const places = new Set()
  // 带后缀的地名要复现 ≥2 次才算（一次性的「台芒下市」这种不算）。
  // 语料很小的时候（测试、刚建库）退回 1 次，否则一个地名都进不来。
  const minCount = texts.length >= 40 ? 2 : 1
  for (const [raw, c] of suffixCount) {
    if (c < minCount) continue
    places.add(raw)
    const v = raw.replace(PLACE_SUFFIX, '')
    // 州结尾本身就是城市名的一部分，不把 杭州 剥成 杭；只有三字州名可以保留前两字。
    if (v.length >= 2 && (!raw.endsWith('州') || raw.length > 2)) places.add(v)
  }
  // 光杆地名：要么出现在「地名 + 站/这边/上班…」这种组合里 ≥1 次，要么自己复现 ≥3 次
  for (const [v, c] of bareCount) {
    if (c >= 2 || (suffixCount.has(v) && c >= 1)) places.add(v)
  }
  return places
}

/** 属性规则：锚词 → 取值方式。 */
const ATTRS = [
  { attr: '房租', kind: 'num', re: /房租|租金|月租|签下的房子|租的房/g, after: /[^\d]{0,14}(\d{2,6})/ },
  // 「签下房子：本来以为 1800，诚心要、当天签就 1850 拿下」——正文里没有「房租」两个字，
  // 但它就是房租。这类只能靠「房子 + 金额」这种组合认。
  { attr: '房租', kind: 'num', re: /房子|租房/g, after: /[^\d]{0,14}(\d{3,6})/ },
  { attr: '工资', kind: 'num', re: /工资|月薪|薪资|薪水|到手/g, after: /[^\d]{0,12}(\d{3,6})/ },
  { attr: '生日', kind: 'date', re: /生日|出生/g },
  { attr: '年龄', kind: 'num', re: /年龄|岁数/g },
  { attr: '居住地', kind: 'place', re: /住在|住|人在|定居|待在|搬去|搬回/g },
  { attr: '学校', kind: 'place', re: /学校在|学校|上学|走读|就读/g },
  { attr: '老家', kind: 'place', re: /老家|家乡|故乡/g },
  { attr: '工作地', kind: 'place', re: /工作在|上班在|在.{2,4}上班|在.{2,4}工作/g },
]

// 人称归一：把「来源昵称」也算成她这一侧的人称。
// 昵称不写死——从配置的 eventSources 里取（平台名除外），换一个人的记忆本照样能用。
const PLATFORM_SOURCES = new Set(['微信'])

function pronounRules() {
  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const names = eventSources().filter((s) => !PLATFORM_SOURCES.has(s))
  const person = names.length ? names.map(escape).join('|') : '她'
  return [
    [new RegExp(`(${person}|她)`, 'g'), '她'],
    [/Theicecold|用户|我(?!们)/g, '我'],
  ]
}

/**
 * 主语：从锚词位置**往前**在整条记忆里找最近的人称代词。
 *
 * 为什么不能只看小句：实测「我到新城市（高铁站很繁华），房租 2200；她一直在猜我工资」
 * 里小句是「房租 2200」，只看小句找不到主语，退化成「整条里出现她 → 她」，
 * 于是我的房租被记成了她的房租。往前看整条就对了。
 */
const OBJECT_MARK = new Set(['跟', '和', '对', '给', '让', '被', '与', '替', '向', '把', '找', '问', '告诉'])

function subjectOf(whole, at) {
  // 从近到远找主语，跳过「跟/给/对 + 我」这种宾语位置的人称。
  // 实测：「她跟我算账，说房租其实是 900」最近的人称是「我」，但那是我在宾语位置，
  // 主语是她 —— 不跳过去，这条房租就被记成我的了。
  const head = whole.slice(0, at)
  const found = []
  for (const [re, name] of pronounRules()) {
    re.lastIndex = 0
    let m
    while ((m = re.exec(head))) found.push({ index: m.index, name })
  }
  found.sort((a, b) => b.index - a.index)
  for (const f of found) {
    const prev = head[f.index - 1]
    if (prev && OBJECT_MARK.has(prev)) continue
    return f.name
  }
  // 前面没有人称：往后找第一个（「房租 2200；她一直在猜」这种）
  let first = null
  for (const [re, name] of pronounRules()) {
    re.lastIndex = 0
    const m = re.exec(whole)
    if (m && (!first || m.index < first.index)) first = { index: m.index, name }
  }
  return first ? first.name : '未知'
}

/** 只认词典里认识的地名。认不出就返回空 —— 宁可不抽，也不瞎抽。 */
function placeOf(clause, at, gaz) {
  const tail = clause.slice(at)
  // 惰性匹配很关键：贪婪的 {2,3} 会把「在乙湖区」的「在」一起吃进去，
  // 于是「学校在乙湖区：示例市…」抽出来的是后面的示例市，而不是紧挨着的乙湖区。
  // 在同一小句里可能有多个地名（「住在示例市甲城区」有示例、甲城两个），
  // 取**最具体**的那个：区/县/镇/村 > 市/省 > 光杆地名。
  const cands = []
  for (const m of tail.matchAll(/([\u4e00-\u9fff]{1,3}?)(区|县|市|省|镇|村|州)/g)) {
    // 把「在乙湖区」前面的功能字剥掉再判断：直接跳过整段匹配会连「乙湖区」一起吃掉，
    // 然后抽到后面那句「示例市…」——实测就是这么把学校地点记成示例的。
    const name = m[1].replace(FUNC_CHARS_G, '')
    if (name.length < 2) continue
    const raw = name + m[2]
    if (NOT_PLACE.has(name)) continue
    const hit = gaz.has(raw) ? raw : gaz.has(name) ? name : ''
    if (hit) cands.push({ hit, rank: /区|县|镇|村/.test(raw) ? 2 : 1 })
  }
  if (cands.length) {
    cands.sort((a, b) => b.rank - a.rank)
    return cands[0].hit
  }
  // 光杆地名（武汉、上海）：不再按 2~3 字硬切（“住在武”+“汉”会永远错过），
  // 而是在词典里找最靠前、同位置最长的命中。
  let best = ''
  let bestAt = Infinity
  for (const name of gaz) {
    if (name.length < 2) continue
    const idx = tail.indexOf(name)
    if (idx < 0) continue
    if (idx < bestAt || (idx === bestAt && name.length > best.length)) {
      best = name
      bestAt = idx
    }
  }
  if (best) return best
  return ''
}

const normalizePlace = (v) => String(v || '').replace(PLACE_SUFFIX, '')

/** 「7 月 12 号」「1-2」「7月12日」归一成 1-2，否则同一个生日会被当成两个值。 */
function normalizeDate(v) {
  const m = String(v || '').match(/(\d{1,2})\s*[-月]\s*(\d{1,2})/)
  return m ? `${Number(m[1])}-${Number(m[2])}` : String(v || '').trim()
}

/** 从锚词后面挑一个像金额的数字：跳过年份、面积、首付/月供。 */
function amountAfter(clause, from) {
  const seg = clause.slice(from, from + 30)
  for (const m of seg.matchAll(/\d{2,6}/g)) {
    const n = m[0]
    const before = seg.slice(Math.max(0, m.index - 4), m.index)
    const after = seg.slice(m.index + n.length, m.index + n.length + 4)
    if (/^(?:19|20)\d{2}$/.test(n) && /^\s*年/.test(after)) continue
    if (/^\s*(?:年|个月|平|平方米|㎡|平米)/.test(after)) continue
    if (/(?:首付|首期|月供|贷款|面积|平)/.test(before)) continue
    return n
  }
  return ''
}

/**
 * 从一条记忆里抽 (主语, 属性, 值)。
 * @returns {Array<{subject:string, attr:string, kind:string, value:string}>}
 */
export function extractSlots(text, gaz = null) {
  const out = []
  const seen = new Set()
  const whole = String(text || '')
  const dict = gaz || buildGazetteer([whole])
  const spans = []
  {
    let start = 0
    const re = new RegExp(CLAUSE_SPLIT.source, 'g')
    let m
    while ((m = re.exec(whole))) {
      spans.push([start, m.index])
      start = m.index + m[0].length
    }
    spans.push([start, whole.length])
  }
  for (const [cStart, cEnd] of spans) {
    const c = whole.slice(cStart, cEnd).trim()
    if (!c) continue
    const lead = whole.slice(cStart).indexOf(c)
    const base = cStart + lead
    for (const rule of ATTRS) {
      rule.re.lastIndex = 0
      const hit = rule.re.exec(c)
      if (!hit) continue
      let value = ''
      if (rule.kind === 'place') {
        value = placeOf(c, hit.index, dict)
      } else {
        const tail = c.slice(hit.index + hit[0].length)
        if (rule.kind === 'date') {
          const m = tail.match(/^\s*(?:是|在|为|：|:){0,4}\s*((?:\d{4}\s*年\s*)?\d{1,2}\s*[-月]\s*\d{1,2}\s*[日号]?)/)
          if (m) value = m[1].replace(/\s+/g, '')
        } else if (rule.kind === 'num' && rule.attr === '年龄') {
          const m = tail.match(/(\d{1,3})\s*(?:岁|周岁)/)
          if (m) value = m[1]
        } else if (rule.kind === 'num') {
          if (rule.attr === '房租' && /首付|月供/.test(c)) continue
          value = amountAfter(c, hit.index + hit[0].length)
        } else {
          const m = c.slice(hit.index).match(rule.after)
          if (m) value = (m[1] || m[0] || '').replace(/\s+/g, '')
        }
        if (rule.kind === 'num' && !/^\d+$/.test(value)) value = ''
        // 假设/否定句里的数字不是「值」。「那边工资只有 6000~7000（最后没去）」
        // 跟「我月薪 3000」不是矛盾 —— 一个是没发生的offer。
        // 区间（6000~7000）是估价不是事实，也不收
        if (rule.kind === 'num' && /\d\s*[~～\-]\s*\d/.test(c.slice(hit.index).slice(0, 40))) value = ''
        if (value && /最后没|没去|没有去|考虑过|如果|要是|假如|估计|预计|可能|本来以为/.test(c)) {
          if (!/谈|签|定下|已经|现在/.test(c)) value = ''
        }
      }
      if (!value) continue
      const slot = {
        subject: subjectOf(whole, base + hit.index),
        attr: rule.attr,
        kind: rule.kind,
        value: rule.kind === 'place' ? normalizePlace(value) : rule.kind === 'date' ? normalizeDate(value) : value,
      }
      const sig = `${slot.subject}|${slot.attr}|${slot.value}`
      if (seen.has(sig)) continue
      seen.add(sig)
      out.push(slot)
    }
  }
  return out
}

const keyOf = (slot) => `${slot.subject}|${slot.attr}`

/**
 * 找「同一主语 + 同一属性 + 不同值」的记忆对。
 *
 * @returns {{
 *   pairs: Array,     // 强矛盾：同主语同属性不同值
 *   weak: Array,      // 弱候选：同一个人的不同地点属性（居住地 vs 学校/老家）
 *   timeline: Array,  // 单条记忆里自带多个值（时间线），不当矛盾
 *   scanned: number,
 *   slots: number,
 *   gazetteer: string[],
 * }|null}
 */
export function findContradictions(env = process.env, options = {}) {
  try {
    const notes = readNotes(env).filter((n) => !n.deleted && !n.supersededBy)
    const gaz = buildGazetteer(notes.map((n) => n.text))
    const perKey = new Map()
    const timeline = []
    let slotCount = 0

    for (const n of notes) {
      let slots = []
      try {
        slots = extractSlots(n.text, gaz)
      } catch {
        slots = []
      }
      slotCount += slots.length
      const byKey = new Map()
      for (const s of slots) {
        const k = keyOf(s)
        if (!byKey.has(k)) byKey.set(k, [])
        byKey.get(k).push(s)
      }
      for (const [k, list] of byKey) {
        const uniq = [...new Set(list.map((s) => s.value))]
        const multi = uniq.length > 1
        // 一条记忆里自带多个值 = 时间线（「2 月示例…10 月杭州」）。
        // 它不跟**自己**比，但里面的每个值仍然要参与跨条比较 ——
        // 否则「更早在长沙月薪 3000 / 现在 12000」这种最该被看见的更新会被整条跳过。
        if (multi) timeline.push({ note: n, key: k, values: uniq })
        if (!perKey.has(k)) perKey.set(k, [])
        for (const v of new Set(list.map((s) => s.value))) {
          const slot = list.find((s) => s.value === v)
          perKey.get(k).push({ note: n, slot, multiValue: multi })
        }
      }
    }

    const pairs = []
    const seen = new Set()
    for (const [k, list] of perKey) {
      // 同一个值的多条只留一条代表，避免「三张生日卡互相报矛盾」式的噪音
      const byValue = new Map()
      for (const it of list) if (!byValue.has(it.slot.value)) byValue.set(it.slot.value, it)
      const reps = [...byValue.values()]
      for (let i = 0; i < reps.length; i += 1) {
        for (let j = i + 1; j < reps.length; j += 1) {
          const sig = `${k}|${reps[i].slot.value}|${reps[j].slot.value}`
          if (seen.has(sig)) continue
          seen.add(sig)
          // 时间维度：两边的正文日期差 >30 天 && 都带日期 → 更可能是「后来变了」，
          // 同期的不同值才叫真矛盾。这不是判死，只是给结果分档，方便人先看同期的。
          const d1 = Number(reps[i].note.eTs) || eventDate(reps[i].note.text)
          const d2 = Number(reps[j].note.eTs) || eventDate(reps[j].note.text)
          const gapDays = d1 && d2 ? Math.round(Math.abs(d1 - d2) / 86400000) : null
          pairs.push({
            key: k,
            gapDays,
            recent: gapDays === null ? 'unknown' : gapDays > 30 ? 'update' : 'conflict',
            subject: reps[i].slot.subject,
            attr: reps[i].slot.attr,
            kind: reps[i].slot.kind,
            a: { id: reps[i].note.id, text: reps[i].note.text, value: reps[i].slot.value },
            b: { id: reps[j].note.id, text: reps[j].note.text, value: reps[j].slot.value },
          })
        }
      }
    }
    pairs.sort((x, y) => (x.attr + x.subject).localeCompare(y.attr + y.subject))

    // 弱候选：同一个人、「地点类」但属性不同（住在甲城 vs 在乙湖上学）。
    // 这类不能直接判矛盾 —— 住哪和在哪上学本来就可以不同 —— 但它正是「同实体不同值」
    // 最常出现的形态，值得列出来给人扫一眼。
    const weak = []
    const placeSlots = []
    for (const [, list] of perKey) for (const it of list) if (it.slot.kind === 'place') placeSlots.push(it)
    for (let i = 0; i < placeSlots.length; i += 1) {
      for (let j = i + 1; j < placeSlots.length; j += 1) {
        const A = placeSlots[i]
        const B = placeSlots[j]
        if (A.slot.subject !== B.slot.subject) continue
        if (A.slot.attr === B.slot.attr) continue
        if (A.note.id === B.note.id) continue
        if (A.slot.value === B.slot.value) continue
        weak.push({
          key: `${A.slot.subject}|${A.slot.attr}~${B.slot.attr}`,
          subject: A.slot.subject,
          attr: `${A.slot.attr} vs ${B.slot.attr}`,
          kind: 'place',
          a: { id: A.note.id, text: A.note.text, value: A.slot.value },
          b: { id: B.note.id, text: B.note.text, value: B.slot.value },
        })
      }
    }

    return {
      pairs,
      weak: weak.slice(0, Number(options.weakLimit) || 40),
      timeline,
      scanned: notes.length,
      slots: slotCount,
      gazetteer: [...gaz],
    }
  } catch {
    // 绝不打断主流程：这条路只丢「发现矛盾」的能力，不影响记忆读写
    return null
  }
}

/** 给工具层排版的短格式。 */
export function renderContradictions(res, limit = 30) {
  if (!res) return '矛盾检测不可用（读不到记忆）'
  const lines = []
  for (const p of res.pairs.slice(0, limit)) {
    lines.push(
      `· ${p.subject}的${p.attr}：${p.a.value} ≠ ${p.b.value}\n  A ${p.a.id} ${p.a.text.slice(0, 60)}\n  B ${p.b.id} ${p.b.text.slice(0, 60)}`,
    )
  }
  return lines.join('\n')
}

// 直接跑：node lib/contradictions.mjs  （只读，不改任何数据）
// 必须用 import.meta.url 判断：只按文件名后缀判断的话，测试文件 import 这个模块时
// 也会把 CLI 一起跑起来（实测踩过：测试里莫名其妙多出一段真实库的输出）。
const isCli = (() => {
  try {
    return process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
})()
if (isCli) {
  const res = findContradictions(process.env)
  if (!res) {
    console.log('不可用')
    process.exit(0)
  }
  console.log(`扫了 ${res.scanned} 条，抽出 ${res.slots} 个槽位，地名词典 ${res.gazetteer.length} 个：${res.gazetteer.join(' ')}`)
  console.log(`\n强矛盾 ${res.pairs.length} 对：`)
  console.log(renderContradictions(res, 80))
  console.log(`\n弱候选 ${res.weak.length} 对：`)
  for (const w of res.weak.slice(0, 15)) {
    console.log(`· ${w.subject} ${w.attr}：${w.a.value} vs ${w.b.value}`)
    console.log(`  A ${w.a.text.slice(0, 54)}`)
    console.log(`  B ${w.b.text.slice(0, 54)}`)
  }
  console.log(`\n时间线（单条自带多值，不算矛盾）${res.timeline.length} 条：`)
  for (const t of res.timeline.slice(0, 10)) console.log(`· ${t.key} = ${t.values.join(' / ')}  ${t.note.text.slice(0, 90)}`)
}
