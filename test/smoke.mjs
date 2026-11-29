// 冒烟测试：不开引擎，直接把核心逻辑跑一遍。
// 用法：node test/smoke.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-smoke-'))
const env = { DSH_HOME: tmp }

const store = await import('../dsh-go-memo/lib/store.js')
const config = await import('../dsh-go-memo/lib/config.js')

let pass = 0
const ok = (name, fn) => {
  try {
    fn()
    pass += 1
    console.log(`  ✓ ${name}`)
  } catch (error) {
    console.log(`  ✗ ${name} — ${error.message}`)
    process.exitCode = 1
  }
}

console.log('记忆本冒烟测试')

ok('写入并读回', () => {
  const n = store.addNote({ text: '插件清理口径：先核对加载状态', tags: ['插件'] }, env)
  assert.equal(n.text, '插件清理口径：先核对加载状态')
  assert.equal(store.readNotes(env).length, 1)
})

ok('同样内容不重复写', () => {
  const dup = store.addNote({ text: '插件清理口径：先核对加载状态  ' }, env)
  assert.equal(dup.duplicate, true)
  assert.equal(store.readNotes(env).length, 1)
})

ok('空内容不写', () => {
  assert.equal(store.addNote({ text: '   ' }, env), null)
  assert.equal(store.readNotes(env).length, 1)
})

ok('超长正文截断到 2000 字', () => {
  const n = store.addNote({ text: 'x'.repeat(5000) }, env)
  assert.equal(n.text.length, store.MAX_NOTE_CHARS)
})

ok('检索命中', () => {
  const hits = store.searchNotes('插件 加载 状态', env, 3)
  assert.ok(hits.length >= 1)
  assert.ok(hits[0].note.text.includes('插件清理口径'))
})

ok('无关查询不硬塞', () => {
  assert.equal(store.searchNotes('量子色动力学', env, 3).length, 0)
})

ok('作废后不再参与检索，恢复后回来', () => {
  const first = store.readNotes(env)[0]
  store.setDeleted(first.id, true, env)
  assert.equal(store.searchNotes('插件清理口径', env, 3).length, 0)
  store.setDeleted(first.id, false, env)
  assert.ok(store.searchNotes('插件清理口径', env, 3).length >= 1)
})

ok('别名让换说法也能命中', () => {
  store.addNote({ text: '插件清理口径：先核对加载状态', aliases: ['清理扩展', '精简插件'] }, env)
  const viaAlias = store.searchNotes('清理扩展', env, 3)
  assert.ok(viaAlias.length >= 1, '别名应能命中')
  const direct = store.searchNotes('精简插件', env, 3)
  assert.ok(direct.length >= 1, '第二个别名也应能命中')
})

ok('单个实词也能命中（放宽阈值）', () => {
  assert.ok(store.searchNotes('加载', env, 3).length >= 1, '单个实词「加载」应能命中')
})

ok('使用次数会被记录', () => {
  const hits = store.searchNotes('清理扩展', env, 3)
  store.recordHits(hits.map((h) => h.note.id), env)
  const stats = store.readHits(env)
  assert.ok(Object.values(stats).some((v) => v.c >= 1))
})

ok('自动淡忘按天数排除', () => {
  const notes = store.readNotes(env)
  const old = notes[0]
  old.ts = Date.now() - 40 * 86400000
  // 直接改写文件模拟一条 40 天前的记忆
  const all = store.readNotes(env).map((n) => (n.id === old.id ? { ...n, ts: Date.now() - 40 * 86400000 } : n))
  fs.writeFileSync(path.join(tmp, 'memo', 'notes.jsonl'), all.map((n) => JSON.stringify(n)).join('\n') + '\n')
  assert.equal(store.searchNotes('插件清理口径', env, 3, { expireDays: 30 }).length, 0)
  assert.ok(store.searchNotes('插件清理口径', env, 3, { expireDays: 0 }).length >= 1)
})

ok('注入渲染有字数上限', () => {
  for (let i = 0; i < 20; i += 1) store.addNote({ text: `注入预算测试 ${i} ${'字'.repeat(200)}` }, env)
  const hits = store.searchNotes('注入预算测试', env, 10)
  const body = store.renderHits(hits, 520)
  assert.ok(body.length <= 620, `实际 ${body.length}`)
})

ok('目录文件会重建', () => {
  assert.ok(fs.readFileSync(path.join(tmp, 'memo', 'INDEX.md'), 'utf8').includes('# 记忆本目录'))
})

ok('配置默认值', () => {
  assert.deepEqual(config.loadConfig({}, env), {
    enabled: true,
    autoInject: true,
    recallLimit: 4,
    injectBudget: 520,
    minScore: 1,
    minQueryChars: 6,
    expireDays: 0,
    archiveEvery: 12,
    semantic: 'auto',
    extract: 'off',
    extractEvery: 3,
    extractMinChars: 20,
    extractApi: { baseURL: 'https://api.deepseek.com/v1', apiKey: '', model: 'deepseek-chat' },
    eventSources: ['微信'],
  })
})

ok('配置越界会被夹住', () => {
  const saved = config.saveConfigFile({ recallLimit: 99, injectBudget: 5, expireDays: -3 }, env)
  assert.equal(saved.recallLimit, 10)
  assert.equal(saved.injectBudget, 120)
  assert.equal(saved.expireDays, 0)
})

ok('注入门槛 minScore：能存、能读回、越界会夹住', () => {
  // 这一项以前是坏的：loadConfig 里硬编码 minScore: 1，saveConfigFile 又不收这个 key，
  // 面板上写着「命中门槛可调」，实际怎么改都是 1。测试要把三条路径都钉住。
  const saved = config.saveConfigFile({ minScore: 7 }, env)
  assert.equal(saved.minScore, 7, 'saveConfigFile 应把 minScore 写进 config.json 并回读')
  assert.equal(config.loadConfig({}, env).minScore, 7, 'config.json 里的 minScore 必须压过默认值')
  assert.equal(config.saveConfigFile({ minScore: 999 }, env).minScore, 20, '上限 20')
  assert.equal(config.saveConfigFile({ minScore: -5 }, env).minScore, 0, '下限 0')
  config.saveConfigFile({ minScore: 1 }, env) // 还原成默认，别影响后面的断言
})

ok('config.json 优先于默认值', () => {
  const merged = config.loadConfig({ recallLimit: 2 }, env)
  assert.equal(merged.recallLimit, 10)
})

// ── 分池 ─────────────────────────────────────────────
ok('分池：来源标签归 event，其余归 fact', () => {
  // 来源名单走配置：这里显式给一份，验证「名单里有的归 event」
  store.setEventSources(['阿青', '微信'])
  assert.equal(store.noteKind({ text: 'x', tags: ['阿青'] }), 'event')
  assert.equal(store.noteKind({ text: 'x', tags: ['微信'] }), 'event')
  assert.equal(store.noteKind({ text: 'x', tags: ['插件'] }), 'fact')
  // 显式写过 kind 就听它的，不再猜
  assert.equal(store.noteKind({ text: 'x', tags: ['阿青'], kind: 'fact' }), 'fact')
})

ok('分池检索：kind 过滤不串池', () => {
  store.addNote({ text: '她说今晚想吃火锅，别忘了', tags: ['阿青'] }, env)
  store.addNote({ text: '今天她心情不错，聊到很晚', tags: ['阿青'] }, env)
  store.addNote({ text: '她说明天要早起坐车回家', tags: ['阿青'] }, env)
  store.addNote({ text: '她问我要不要一起吃晚饭', tags: ['阿青'] }, env)
  store.addNote({ text: '火锅相关配置在 gw.mjs 里，端口 8787', tags: ['工程'] }, env)
  const fact = store.searchNotes('火锅', env, 5, { kind: 'fact' })
  const event = store.searchNotes('火锅', env, 5, { kind: 'event' })
  assert.ok(fact.every((h) => store.noteKind(h.note) === 'fact'), 'fact 池混进了 event')
  assert.ok(event.every((h) => store.noteKind(h.note) === 'event'), 'event 池混进了 fact')
  assert.ok(event.some((h) => h.note.text.includes('火锅')), 'event 池没命中')
})

// ── 注入冷却 ──────────────────────────────────────────
ok('注入冷却：刚注入过的会被降权而不是消失', () => {
  const a = store.addNote({ text: '冷却测试甲：注入冷却的用例', tags: ['工程'] }, env)
  const b = store.addNote({ text: '冷却测试乙：注入冷却的另一个用例', tags: ['工程'] }, env)
  const before = store.searchNotes('注入冷却测试甲', env, 5)
  const scoreBefore = before.find((h) => h.note.id === a.id)?.score || 0
  assert.ok(scoreBefore > 0, '基线没命中')
  store.recordInject([a.id], env)
  const after = store.searchNotes('注入冷却测试甲', env, 5)
  const scoreAfter = after.find((h) => h.note.id === a.id)?.score || 0
  // 冷却只降权（0.35），不会让它彻底搜不到
  assert.ok(scoreAfter > 0, '冷却后直接搜不到了')
  assert.ok(scoreAfter < scoreBefore, `冷却没降权：${scoreBefore} → ${scoreAfter}`)
})

ok('冷却只记「注入」，检索不触发冷却', () => {
  const c = store.addNote({ text: '冷却测试丙：检索不该触发冷却', tags: ['工程'] }, env)
  store.searchNotes('冷却测试丙', env, 5)
  store.recordHits([c.id], env) // 用户主动找，不是系统塞
  const stats = store.readHits(env)
  assert.equal(stats[c.id].c, 1, '检索次数没记上')
  // recordHits 只更新 c/t，不该写注入专用的 i/it —— 否则手查一次就被自己冷却掉
  assert.equal(stats[c.id].it, undefined, 'recordHits 误写了注入时间')
  assert.equal(stats[c.id].i, undefined, 'recordHits 误写了注入次数')
})

// ── 面板写入的两个新入口（2026-11-29：面板不再自己写文件）──
ok('彻底删除：只删目标、留 purge 快照、不存在的 id 返回 null', () => {
  const n1 = store.addNote({ text: '待彻底删除的条目', tags: ['测试'] }, env)
  const n2 = store.addNote({ text: '不该被牵连的条目' }, env)
  const before = store.readNotes(env).length

  const removed = store.purgeNote(n1.id, env)
  assert.equal(removed.id, n1.id)
  assert.equal(store.readNotes(env).length, before - 1)
  assert.ok(!store.readNotes(env).some((n) => n.id === n1.id), '目标还在')
  assert.ok(store.readNotes(env).some((n) => n.id === n2.id), '误删了别的条目')

  // 不可恢复的动作必须留一份能被找到的快照
  const snaps = fs.readdirSync(path.join(tmp, 'memo', 'backups')).filter((f) => f.includes('-purge'))
  assert.ok(snaps.length >= 1, '没有 purge 快照')
  const saved = fs.readFileSync(path.join(tmp, 'memo', 'backups', snaps[snaps.length - 1]), 'utf8')
  assert.ok(saved.includes(n1.id), '快照里找不到被删的那条')

  assert.equal(store.purgeNote('m_nope', env), null)
})

ok('批量加标签：只命中已有 id、满 8 个挤掉最后一个', () => {
  const tags8 = ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8']
  const a = store.addNote({ text: '批量打标签甲', tags: tags8 }, env)
  const b = store.addNote({ text: '批量打标签乙' }, env)
  const r = store.addTags([a.id, b.id, 'm_missing'], '新分类', env)
  assert.equal(r.count, 2, '只算真正命中的条数')

  const after = store.readNotes(env)
  const a2 = after.find((n) => n.id === a.id)
  assert.equal(a2.tags.length, 8, '标签数超上限')
  assert.ok(a2.tags.includes('新分类'))
  assert.ok(!a2.tags.includes('t8'), '满了应该挤掉最后一个')
  assert.deepEqual(after.find((n) => n.id === b.id).tags, ['新分类'])

  assert.equal(store.addTags([a.id], '   ', env), null, '空标签应拒绝')
})

fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n${pass} 项通过${process.exitCode ? '，有失败' : '，全部 OK'}`)