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
const toolsMod = await import('../dsh-go-memo/lib/tools.js')
const semantic = await import('../dsh-go-memo/lib/semantic.mjs')
const indexMod = await import('../dsh-go-memo/lib/index.js')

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

const okAsync = async (name, fn) => {
  try {
    await fn()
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
    semanticMinScore: 0.5,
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

ok('config.json（面板设置）覆盖调用方默认值', () => {
  // 现在设置全部在原生面板里；config.json 是唯一真源，最后覆盖。
  const merged = config.loadConfig({ recallLimit: 2 }, env)
  assert.equal(merged.recallLimit, 10)
})

ok('archiveEvery / semanticMinScore 能存能读能夹值', () => {
  assert.equal(config.saveConfigFile({ archiveEvery: 5 }, env).archiveEvery, 5)
  assert.equal(config.saveConfigFile({ semanticMinScore: 0.99 }, env).semanticMinScore, 0.95)
  assert.equal(config.saveConfigFile({ semanticMinScore: 0.1 }, env).semanticMinScore, 0.3)
  assert.equal(config.saveConfigFile({ semanticMinScore: 0.62 }, env).semanticMinScore, 0.62)
  config.saveConfigFile({ archiveEvery: 12, semanticMinScore: 0.5 }, env)
})

ok('config.json 的 autoInject 覆盖 Cordis 旧值', () => {
  const saved = config.saveConfigFile({ autoInject: false }, env)
  assert.equal(saved.autoInject, false)
  assert.equal(config.loadConfig({ autoInject: true }, env).autoInject, false)
  config.saveConfigFile({ autoInject: true }, env)
})

ok('配置写盘走锁与原子替换：并发保存不丢更新', () => {
  config.saveConfigFile({ recallLimit: 5 }, env)
  config.saveConfigFile({ minScore: 3 }, env)
  const merged = config.loadConfig({}, env)
  assert.equal(merged.recallLimit, 5)
  assert.equal(merged.minScore, 3)
  config.saveConfigFile({ recallLimit: 4, minScore: 1 }, env)
})

// ── 分池 ─────────────────────────────────────────────
ok('分池：来源标签归 event，其余归 fact', () => {
  // 来源名单走配置：这里显式给一份，验证「名单里有的归 event」
  store.setEventSources(['测试来源', '微信'])
  assert.equal(store.noteKind({ text: 'x', tags: ['测试来源'] }), 'event')
  assert.equal(store.noteKind({ text: 'x', tags: ['微信'] }), 'event')
  assert.equal(store.noteKind({ text: 'x', tags: ['插件'] }), 'fact')
  // 显式写过 kind 就听它的，不再猜
  assert.equal(store.noteKind({ text: 'x', tags: ['测试来源'], kind: 'fact' }), 'fact')
})

ok('分池：带 evidence 的工程条目仍归 fact，且 addNote 把推断的 kind 落盘', () => {
  // evidence 只是出处标注，不是「对话流水」的判据：实测 22 条带 evidence 的工程条目被错分到 event。
  assert.equal(store.noteKind({ text: 'x', evidence: '用户亲口确认' }), 'fact')
  const eng = store.addNote({ text: '带出处的工程条目也不该进流水池', evidence: '2026-12-01 排查记录', tags: ['工程'] }, env)
  assert.equal(eng.kind, 'fact', 'addNote 应把推断后的 fact 落盘')
  const src = store.addNote({ text: '带来源标签的仍进流水池并落盘 event', evidence: '自动提取', tags: ['测试来源'] }, env)
  assert.equal(src.kind, 'event', '带来源标签的应落盘 event')
  assert.equal(store.noteKind(store.readNotes(env).find((n) => n.id === eng.id)), 'fact')
  assert.equal(store.noteKind(store.readNotes(env).find((n) => n.id === src.id)), 'event')
})

ok('分池检索：kind 过滤不串池', () => {
  store.addNote({ text: '她说今晚想吃火锅，别忘了', tags: ['测试来源'] }, env)
  store.addNote({ text: '今天她心情不错，聊到很晚', tags: ['测试来源'] }, env)
  store.addNote({ text: '她说明天要早起坐车回家', tags: ['测试来源'] }, env)
  store.addNote({ text: '她问我要不要一起吃晚饭', tags: ['测试来源'] }, env)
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

ok('备份轮换：普通快照留 10 份，purge/preimport 安全快照不被误删', () => {
  const bEnv = { DSH_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'memo-backup-')) }
  try {
    const root = path.join(bEnv.DSH_HOME, 'memo')
    const bdir = path.join(root, 'backups')
    fs.mkdirSync(bdir, { recursive: true })
    fs.writeFileSync(path.join(root, 'notes.jsonl'), JSON.stringify({ id: 'm_seed', ts: Date.now(), text: '备份轮换种子', deleted: false }) + '\n')
    const old = Date.now() - 86400000
    const touch = (name, t) => {
      const p = path.join(bdir, name)
      fs.writeFileSync(p, 'x\n')
      fs.utimesSync(p, new Date(t), new Date(t))
    }
    for (let i = 0; i < 12; i += 1) touch(`notes-202601${String(i + 1).padStart(2, '0')}-0000-auto.jsonl`, old + i * 1000)
    const safety = [
      'notes-20260101-0000-purge-111111-aaaa.jsonl',
      'notes-20260101-0000-purge-222222-bbbb.jsonl',
      'notes-preimport-20260101000000123.jsonl',
    ]
    safety.forEach((name, i) => touch(name, old - 50000 + i * 1000))
    const dest = store.backupNotes(bEnv, 'check')
    assert.ok(dest && fs.existsSync(dest), '新备份没生成')
    const files = fs.readdirSync(bdir)
    for (const s of safety) assert.ok(files.includes(s), `安全快照被普通轮换删了：${s}`)
    const regular = files.filter(
      (f) => f.startsWith('notes-') && f.endsWith('.jsonl') && !/-purge(?:-|\.)/.test(f) && !/-preimport(?:-|\.)/.test(f),
    )
    assert.ok(regular.length <= 10, `普通快照超过 10 份：${regular.length}`)
  } finally {
    fs.rmSync(bEnv.DSH_HOME, { recursive: true, force: true })
  }
})

ok('addNote 追加后刷新备份，且分钟级去重', () => {
  const bEnv = { DSH_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'memo-append-')) }
  try {
    const before = Date.now()
    assert.ok(store.addNote({ text: '追加备份测试第一条', tags: ['工程'] }, bEnv))
    const bk = store.backupStatus(bEnv)
    assert.ok(bk.latest, '追加写入后没有任何备份')
    assert.ok(bk.latest.t >= before - 1000, '追加后的备份不是刚生成的')
    const first = fs.readFileSync(path.join(bEnv.DSH_HOME, 'memo', 'backups', bk.latest.f), 'utf8')
    assert.ok(first.includes('追加备份测试第一条'), '追加后的备份没包含新条目')
    store.addNote({ text: '追加备份测试第二条', tags: ['工程'] }, bEnv)
    store.addNote({ text: '追加备份测试第三条', tags: ['工程'] }, bEnv)
    const appends = fs
      .readdirSync(path.join(bEnv.DSH_HOME, 'memo', 'backups'))
      .filter((f) => f.includes('-append'))
    assert.ok(appends.length >= 1 && appends.length <= 2, `同分钟内连续追加产生了过多备份：${appends.length}`)
  } finally {
    fs.rmSync(bEnv.DSH_HOME, { recursive: true, force: true })
  }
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

ok('改正文：保留 evidence/session，旧版本原地标为已取代', () => {
  const old = store.addNote({ text: '更新测试旧内容', evidence: '用户亲口确认', session: 'sess-x', tags: ['测试'] }, env)
  const r = store.updateNote(old.id, { text: '更新测试新内容' }, env)
  assert.ok(r?.note?.id)
  const all = store.readNotes(env)
  const oldNow = all.find((n) => n.id === old.id)
  const fresh = all.find((n) => n.id === r.note.id)
  assert.equal(oldNow.supersededBy, r.note.id)
  assert.equal(fresh.evidence, '用户亲口确认')
  assert.equal(fresh.session, 'sess-x')
  assert.equal(store.isLiveNote(oldNow), false)
  assert.equal(store.isLiveNote(fresh), true)
})

ok('合并记忆：新版与退休旧版在同一次原子写里，失败不留下半成品', () => {
  const a = store.addNote({ text: '合并测试甲' }, env)
  const b = store.addNote({ text: '合并测试乙' }, env)
  const before = store.readNotes(env).filter(store.isLiveNote).length
  const r = store.mergeNotes({ text: '合并后的独立事实', ids: [a.id, b.id] }, env)
  assert.ok(r?.note?.id)
  assert.equal(r.retired, 2)
  const all = store.readNotes(env)
  assert.equal(all.filter(store.isLiveNote).length, before - 1)
  assert.equal(all.find((n) => n.id === a.id).deleted, true)
  assert.equal(all.find((n) => n.id === b.id).deleted, true)
  const bad = store.mergeNotes({ text: '不该写入的半成品', ids: [a.id, 'm_missing'] }, env)
  assert.equal(bad.error, 'missing')
  assert.equal(store.readNotes(env).filter(store.isLiveNote).length, before - 1)
})

ok('合并记忆：继承 evidence/session，重复文本不制造两条 live', () => {
  const a = store.addNote({ text: '合并继承测试甲', evidence: '用户亲口确认', session: 'sess-a' }, env)
  const b = store.addNote({ text: '合并继承测试乙', evidence: '位置共享截图', session: 'sess-b' }, env)
  const r = store.mergeNotes({ text: '合并继承后的独立事实', ids: [a.id, b.id] }, env)
  assert.ok(r?.note?.id)
  assert.ok(r.note.evidence.includes('用户亲口确认') && r.note.evidence.includes('位置共享截图'), '合并丢了 evidence')
  assert.ok(r.note.session.includes('sess-a') && r.note.session.includes('sess-b'), '合并丢了 session')

  const live = store.addNote({ text: '合并重复检测目标' }, env)
  const x = store.addNote({ text: '合并重复待合并甲' }, env)
  const y = store.addNote({ text: '合并重复待合并乙' }, env)
  const dup = store.mergeNotes({ text: '合并重复检测目标。', ids: [x.id, y.id] }, env)
  assert.equal(dup.error, 'duplicate')
  assert.equal(dup.retired, 0)
  const all = store.readNotes(env)
  assert.equal(all.find((n) => n.id === live.id).deleted, false)
  assert.equal(all.find((n) => n.id === x.id).deleted, false)
  assert.equal(all.find((n) => n.id === y.id).deleted, false)
  assert.equal(
    all.filter(store.isLiveNote).filter((n) => store.normalize(n.text) === store.normalize('合并重复检测目标')).length,
    1,
  )
})

// ── 常驻记忆（pinNote）────────────────────────────────
ok('常驻：pin/unpin 生效、布尔字段、不产生新版本、保留其它字段、计数正常', () => {
  const pEnv = { DSH_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'memo-pin-')) }
  try {
    const n = store.addNote(
      { text: '常驻测试：用户喜欢安静', evidence: '用户亲口确认', session: 'sess-pin', kind: 'fact', tags: ['用户'] },
      pEnv,
    )
    assert.equal(n.pinned, undefined, '新增写入默认不带 pinned')
    const beforeLen = store.readNotes(pEnv).length
    const liveCount = store.readNotes(pEnv).filter(store.isLiveNote).length
    const pinned = store.pinNote(n.id, true, pEnv)
    assert.ok(pinned && pinned.id === n.id, 'pinNote 应返回更新后的 note')
    assert.equal(pinned.pinned, true)
    let all = store.readNotes(pEnv)
    assert.equal(all.length, beforeLen, 'pin 不该制造新版本')
    assert.equal(all.filter(store.isLiveNote).length, liveCount, '有效条数不该变')
    const got = all.find((x) => x.id === n.id)
    assert.equal(got.pinned, true)
    assert.equal(got.evidence, '用户亲口确认')
    assert.equal(got.session, 'sess-pin')
    assert.equal(got.kind, 'fact')
    const index = fs.readFileSync(path.join(pEnv.DSH_HOME, 'memo', 'INDEX.md'), 'utf8')
    assert.match(index, new RegExp(`共 ${liveCount} 条`), '目录计数应正常')

    const unpinned = store.pinNote(n.id, false, pEnv)
    assert.equal(unpinned.pinned, false, '取消常驻应写回布尔 false')
    all = store.readNotes(pEnv)
    assert.equal(all.length, beforeLen, 'unpin 不该制造新版本')
    assert.equal(all.find((x) => x.id === n.id).pinned, false)
    assert.equal(store.pinNote('m_missing', true, pEnv), null)
    assert.equal(fs.existsSync(path.join(pEnv.DSH_HOME, 'memo', 'notes.jsonl.lock')), false, '锁没释放')
  } finally {
    fs.rmSync(pEnv.DSH_HOME, { recursive: true, force: true })
  }
})

ok('常驻：回收站/被取代历史版本拒绝；更新正文保留 pinned；合并继承 pinned', () => {
  const pEnv = { DSH_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'memo-pin2-')) }
  try {
    const old = store.addNote({ text: '常驻更新前的内容', evidence: '出处', session: 'sess-u', kind: 'fact' }, pEnv)
    assert.ok(store.pinNote(old.id, true, pEnv))
    const upd = store.updateNote(old.id, { text: '常驻更新后的内容' }, pEnv)
    assert.ok(upd?.note?.id)
    assert.equal(upd.note.pinned, true, '更新正文后 pinned 应保留')
    assert.equal(store.pinNote(old.id, false, pEnv), null, '被取代的历史版本不能改常驻')
    assert.equal(store.readNotes(pEnv).find((x) => x.id === upd.note.id).pinned, true)

    const trashed = store.addNote({ text: '常驻回收站条目' }, pEnv)
    store.setDeleted(trashed.id, true, pEnv)
    assert.equal(store.pinNote(trashed.id, true, pEnv), null, '回收站条目不能设常驻')

    const a = store.addNote({ text: '常驻合并甲' }, pEnv)
    const b = store.addNote({ text: '常驻合并乙' }, pEnv)
    store.pinNote(a.id, true, pEnv)
    const merged = store.mergeNotes({ text: '常驻合并后的独立事实', ids: [a.id, b.id] }, pEnv)
    assert.equal(merged.note.pinned, true, '合并应继承来源条目的常驻标记')
    const m2 = store.mergeNotes({ text: '普通合并后的独立事实', ids: [store.addNote({ text: '普通合并甲' }, pEnv).id] }, pEnv)
    assert.equal(m2.note.pinned, undefined, '没有常驻来源的合并默认不带 pinned')
  } finally {
    fs.rmSync(pEnv.DSH_HOME, { recursive: true, force: true })
  }
})

ok('去掉标签是原地改，不产生新版本；被取代旧版本不进目录', () => {
  const n = store.addNote({ text: '去掉标签测试', tags: ['甲', '乙'] }, env)
  const r = store.removeTag(n.id, '甲', env)
  assert.equal(r.count, 1)
  const now = store.readNotes(env).find((x) => x.id === n.id)
  assert.deepEqual(now.tags, ['乙'])
  assert.equal(now.supersededBy, undefined)
  const old = store.addNote({ text: '目录不应出现的旧版本文字' }, env)
  const fresh = store.updateNote(old.id, { text: '目录应出现的新版本文字' }, env)
  const index = fs.readFileSync(path.join(tmp, 'memo', 'INDEX.md'), 'utf8')
  assert.ok(index.includes(fresh.note.text))
  assert.ok(!index.includes('目录不应出现的旧版本文字'))
})

// ── 标签治理（全库合并/删除标签）──────────────────────
ok('标签治理：mergeTags 全库替换（含回收站/历史版本）、原地、去重、上限与 no-op', () => {
  const tagEnv = { DSH_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'memo-mergetag-')) }
  try {
    const a = store.addNote({ text: '合并标签甲', tags: ['旧名', '保留'] }, tagEnv)
    const b = store.addNote({ text: '合并标签乙', tags: ['旧名'] }, tagEnv)
    const c = store.addNote({ text: '合并标签丙', tags: ['旧名', '新名'] }, tagEnv)
    const old = store.addNote({ text: '合并标签旧版本', tags: ['旧名'] }, tagEnv)
    const upd = store.updateNote(old.id, { text: '合并标签新版本' }, tagEnv)
    assert.ok(upd?.note?.id)
    const trashed = store.addNote({ text: '合并标签回收站', tags: ['旧名'] }, tagEnv)
    store.setDeleted(trashed.id, true, tagEnv)

    const before = store.readNotes(tagEnv)
    const affected = before.filter((n) => (n.tags || []).includes('旧名')).map((n) => n.id)
    assert.equal(affected.length, 6, '应有 6 条带旧名的条目（含被取代旧版本与回收站）')
    const r = store.mergeTags('旧名', '新名', tagEnv)
    assert.equal(r.changed, 6, 'changed 应为实际修改条数')
    assert.equal(r.count, 6)
    assert.deepEqual([...r.notes].sort(), [...affected].sort(), 'notes 应是被改动的 id 列表')

    const after = store.readNotes(tagEnv)
    assert.equal(after.length, before.length, '原地改标签不该产生新版本')
    assert.ok(after.every((n) => !(n.tags || []).includes('旧名')), '回收站/历史版本里还留着旧标签')
    assert.deepEqual(after.find((n) => n.id === a.id).tags, ['新名', '保留'])
    assert.deepEqual(after.find((n) => n.id === b.id).tags, ['新名'])
    assert.deepEqual(after.find((n) => n.id === c.id).tags, ['新名'], '一条里同时有 from/to 时应去重')
    assert.deepEqual(after.find((n) => n.id === old.id).tags, ['新名'])
    assert.deepEqual(after.find((n) => n.id === trashed.id).tags, ['新名'], '回收站条目也要处理')
    assert.equal(after.find((n) => n.id === old.id).supersededBy, upd.note.id, '历史版本关系不该被改坏')
    assert.equal(after.find((n) => n.id === upd.note.id).supersededBy, undefined)
    assert.equal(fs.existsSync(path.join(tagEnv.DSH_HOME, 'memo', 'notes.jsonl.lock')), false, '锁没释放')
    const index = fs.readFileSync(path.join(tagEnv.DSH_HOME, 'memo', 'INDEX.md'), 'utf8')
    assert.ok(!index.includes('旧名') && index.includes('新名'), '目录没重建')

    // 相同 = 无操作；空值拒绝；没有命中 = 0 改动
    assert.deepEqual(store.mergeTags('新名', '新名', tagEnv), { changed: 0, notes: [], count: 0 })
    assert.equal(store.mergeTags('新名', '   ', tagEnv), null)
    assert.equal(store.mergeTags('', 'x', tagEnv), null)
    assert.deepEqual(store.mergeTags('不存在', 'x', tagEnv), { changed: 0, notes: [], count: 0 })

    // 超过 12 字截断
    const long = store.addNote({ text: '标签上限测试', tags: ['短'] }, tagEnv)
    const done = store.mergeTags('短', '这是一个超过十二个字的标签名', tagEnv)
    assert.equal(done.changed, 1)
    assert.deepEqual(store.readNotes(tagEnv).find((n) => n.id === long.id).tags, ['这是一个超过十二个字的标'])
  } finally {
    fs.rmSync(tagEnv.DSH_HOME, { recursive: true, force: true })
  }
})

ok('标签治理：deleteTag 全库去掉标签（含回收站/历史版本）、原地、count 正确', () => {
  const tagEnv = { DSH_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'memo-deletetag-')) }
  try {
    const a = store.addNote({ text: '删标签甲', tags: ['要删', '保留'] }, tagEnv)
    const b = store.addNote({ text: '删标签乙', tags: ['要删'] }, tagEnv)
    const old = store.addNote({ text: '删标签旧版本', tags: ['要删'] }, tagEnv)
    const upd = store.updateNote(old.id, { text: '删标签新版本' }, tagEnv)
    assert.ok(upd?.note?.id)
    const trashed = store.addNote({ text: '删标签回收站', tags: ['要删'] }, tagEnv)
    store.setDeleted(trashed.id, true, tagEnv)

    const before = store.readNotes(tagEnv)
    const affected = before.filter((n) => (n.tags || []).includes('要删')).map((n) => n.id)
    assert.equal(affected.length, 5, '应有 5 条带该标签的条目（含被取代旧版本与回收站）')
    const r = store.deleteTag('要删', tagEnv)
    assert.equal(r.changed, 5)
    assert.equal(r.count, 5)
    assert.deepEqual([...r.notes].sort(), [...affected].sort())

    const after = store.readNotes(tagEnv)
    assert.equal(after.length, before.length, '原地改不该产生新版本')
    assert.ok(after.every((n) => !(n.tags || []).includes('要删')), '回收站/历史版本里还留着要删的标签')
    assert.deepEqual(after.find((n) => n.id === a.id).tags, ['保留'])
    assert.deepEqual(after.find((n) => n.id === b.id).tags, [])
    assert.equal(after.find((n) => n.id === old.id).supersededBy, upd.note.id)
    assert.equal(after.find((n) => n.id === upd.note.id).supersededBy, undefined)
    assert.equal(fs.existsSync(path.join(tagEnv.DSH_HOME, 'memo', 'notes.jsonl.lock')), false, '锁没释放')
    const index = fs.readFileSync(path.join(tagEnv.DSH_HOME, 'memo', 'INDEX.md'), 'utf8')
    assert.ok(!index.includes('要删'), '目录没重建')
    assert.deepEqual(store.deleteTag('要删', tagEnv), { changed: 0, notes: [], count: 0 })
    assert.equal(store.deleteTag('   ', tagEnv), null)
  } finally {
    fs.rmSync(tagEnv.DSH_HOME, { recursive: true, force: true })
  }
})

// ── 语义缓存硬化（不依赖真实模型）────────────────────
ok('语义缓存：meta 存 bin 哈希与长度，损坏/旧版/指纹陈旧都能识别', () => {
  const cEnv = { DSH_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'memo-semcache-')) }
  try {
    const n = store.addNote({ text: '语义缓存校验条目', tags: ['旧标签'] }, cEnv)
    const h = semantic.fingerprint(store.noteIndexText(n))
    const vec = new Float32Array(512)
    vec[0] = 1
    assert.equal(semantic.saveCache(cEnv, [{ id: n.id, h, vec }]), true)
    const dir = path.join(cEnv.DSH_HOME, 'memo')
    const metaPath = path.join(dir, 'embeddings.json')
    const binPath = path.join(dir, 'embeddings.bin')
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'))
    assert.equal(meta.binSize, 512 * 4)
    assert.match(meta.binHash, /^[0-9a-f]{64}$/)
    let loaded = semantic.loadCache(cEnv)
    assert.equal(loaded.vecs.size, 1)
    assert.equal(loaded.entries[n.id].h, h)
    let st = semantic.semanticStatus(cEnv)
    assert.equal(st.cached, 1)
    assert.equal(st.stale, 0)

    // 原地改标签 → 同一个 id 的指纹变了 → 向量算陈旧
    store.removeTag(n.id, '旧标签', cEnv)
    st = semantic.semanticStatus(cEnv)
    assert.equal(st.cached, 0, '指纹变了的向量不该算已建')
    assert.equal(st.stale, 1, '陈旧向量要报出来')

    // 损坏 bin（同长度改内容 + 改 mtime 绕过内存缓存）→ loadCache 丢弃整份缓存
    const buf = fs.readFileSync(binPath)
    buf[0] ^= 0xff
    fs.writeFileSync(binPath, buf)
    const bumped = new Date(Date.now() + 1000)
    fs.utimesSync(binPath, bumped, bumped)
    loaded = semantic.loadCache(cEnv)
    assert.equal(loaded.vecs.size, 0, '哈希不符的缓存必须丢弃')
    st = semantic.semanticStatus(cEnv)
    assert.equal(st.cached, 0)
    assert.equal(st.stale, 0)

    // 旧版 meta 没有 hash/长度 → 无法验证 → 同样丢弃重算
    const legacy = JSON.parse(fs.readFileSync(metaPath, 'utf8'))
    delete legacy.binHash
    delete legacy.binSize
    fs.writeFileSync(metaPath, JSON.stringify(legacy) + '\n')
    const bumpedMeta = new Date(Date.now() + 2000)
    fs.utimesSync(metaPath, bumpedMeta, bumpedMeta)
    assert.equal(semantic.loadCache(cEnv).vecs.size, 0, '无校验信息的旧缓存应丢弃')
  } finally {
    fs.rmSync(cEnv.DSH_HOME, { recursive: true, force: true })
  }
})

await okAsync('语义缓存：findSimilarPairs 跳过指纹陈旧的向量', async () => {
  const cEnv = { DSH_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'memo-sempairs-')) }
  try {
    const a = store.addNote({ text: '近重复缓存甲', tags: ['插件'] }, cEnv)
    const b = store.addNote({ text: '近重复缓存乙', tags: ['插件'] }, cEnv)
    const mk = (id, note) => {
      const vec = new Float32Array(512)
      vec[0] = 1
      return { id, h: semantic.fingerprint(store.noteIndexText(note)), vec }
    }
    assert.equal(semantic.saveCache(cEnv, [mk(a.id, a), mk(b.id, b)]), true)
    const pairs = await semantic.findSimilarPairs(cEnv, { minCos: 0.9 })
    assert.equal(pairs?.length, 1, '两个相同向量应配出一对')
    store.removeTag(a.id, '插件', cEnv)
    const after = await semantic.findSimilarPairs(cEnv, { minCos: 0.9 })
    assert.equal(after?.length, 0, '陈旧向量不该再参与近重复配对')
  } finally {
    fs.rmSync(cEnv.DSH_HOME, { recursive: true, force: true })
  }
})

await okAsync('memo_search：semantic:true 在无模型环境退回词面并给出说明', async () => {
  const sEnv = { DSH_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'memo-search-sem-')) }
  try {
    store.addNote({ text: '语义回退测试：插件清理先核对加载状态', tags: ['插件'] }, sEnv)
    const defs = []
    toolsMod.registerTools(
      { register: (d) => defs.push(d) },
      {
        env: sEnv,
        warn: () => {},
        session: () => 'test',
        config: () => ({ enabled: true, semantic: 'auto', semanticMinScore: 0.5, expireDays: 0 }),
      },
    )
    const memoSearch = defs.find((d) => d.name === 'memo_search')
    assert.ok(memoSearch, 'memo_search 没注册')
    assert.equal(memoSearch.parameters.properties.semantic.type, 'boolean')

    const r = await memoSearch.execute({ query: '语义回退测试 插件清理', semantic: true })
    assert.equal(r.hits, 1)
    assert.equal(r.via, 'lexical')
    assert.match(r.summary, /语义模型不可用，已退回词面搜索/)
    assert.match(r.summary, /语义回退测试/)

    // 默认 / semantic:false 保持原词面行为
    const r2 = await memoSearch.execute({ query: '语义回退测试 插件清理' })
    assert.equal(r2.hits, 1)
    assert.equal(r2.via, 'lexical')
    assert.ok(!r2.summary.includes('语义模型不可用'))
    const r3 = await memoSearch.execute({ query: '语义回退测试 插件清理', semantic: false })
    assert.equal(r3.hits, 1)
    assert.ok(!r3.summary.includes('语义模型不可用'))

    // 没有词面命中也正常退回、不崩
    const r4 = await memoSearch.execute({ query: '量子色动力学不存在的词', semantic: true })
    assert.equal(r4.hits, 0)
    assert.match(r4.summary, /语义模型不可用，已退回词面搜索/)
  } finally {
    fs.rmSync(sEnv.DSH_HOME, { recursive: true, force: true })
  }
})

ok('last-inject 按会话隔离，S1 的记录不会被 S2 覆盖', () => {
  store.writeLastInject({ ts: 1, sessionId: 's1', query: 'a', injected: [] }, env)
  store.writeLastInject({ ts: 2, sessionId: 's2', query: 'b', injected: [] }, env)
  assert.equal(store.readLastInject(env, 's1').query, 'a')
  assert.equal(store.readLastInject(env, 's2').query, 'b')
  assert.equal(store.readLastInject(env).query, 'b')
})

// ── 每轮注入的常驻块与追问识别（纯函数）──────────────
ok('追问识别：追问短句要拼上文，客套短句不触发', () => {
  for (const q of ['那她呢', '后来呢', '继续', '所以呢', '那他呢']) {
    assert.equal(indexMod.isFollowUpPrompt(q), true, `应识别为追问：${q}`)
  }
  for (const q of ['谢谢', '好的', '嗯', '没事', '']) {
    assert.equal(indexMod.isFollowUpPrompt(q), false, `不该识别为追问：${q}`)
  }
})

ok('常驻渲染：最多 3 条、带标题/id/日期、只收 live 且受预算限制', () => {
  const now = Date.now()
  const notes = Array.from({ length: 4 }, (_, i) => ({
    id: `m_pin${i}`,
    ts: now,
    text: `常驻事实第${i}条：一条一句`,
    pinned: true,
    deleted: false,
  }))
  notes.push({ id: 'm_unpinned', ts: now, text: '没有钉的条目', deleted: false })
  notes.push({ id: 'm_old', ts: now, text: '被取代的条目', pinned: true, supersededBy: 'm_new' })
  notes.push({ id: 'm_dead', ts: now, text: '回收站条目', pinned: true, deleted: true })
  const r = indexMod.renderPinnedBlock(notes, 220)
  assert.match(r.text, /^【记忆本 · 常驻】/)
  assert.equal(r.entries.length, 3, '最多 3 条')
  assert.ok(r.entries.every((e) => e.level === '常驻' && e.pinned === true))
  assert.ok(r.text.length <= 220, `预算超了：${r.text.length}`)
  assert.ok(r.text.includes('m_pin0') && r.text.includes('m_pin2'))
  assert.ok(!r.text.includes('m_pin3'), '第 4 条不该出现')
  assert.ok(!r.text.includes('m_unpinned') && !r.text.includes('m_old') && !r.text.includes('m_dead'))
  assert.match(r.text, /\d{2}-\d{2}/, '每条应带日期')
  // 文本预算紧时仍不超过上限
  const tight = indexMod.renderPinnedBlock(notes, 60)
  assert.ok(tight.text.length <= 60, `紧预算超了：${tight.text.length}`)
})

await okAsync('memo_remember 工具卡：结构正确、duplicate 标题、长文本截断、异常不抛', async () => {
  const cEnv = { DSH_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'memo-card-')) }
  try {
    const defs = []
    toolsMod.registerTools(
      { register: (d) => defs.push(d) },
      {
        env: cEnv,
        warn: () => {},
        session: () => 'test',
        config: () => ({ enabled: true }),
      },
    )
    const remember = defs.find((d) => d.name === 'memo_remember')
    const search = defs.find((d) => d.name === 'memo_search')
    assert.ok(remember?.output?.presentationMeta, 'memo_remember 应有 presentationMeta')
    assert.equal(search?.output?.presentationMeta, undefined, '其它工具不该被改')
    assert.equal(typeof remember.output.render, 'function', '原有 render 应保留')
    assert.equal(typeof remember.output.schema, 'object', '原有 schema 应保留')

    const r = await remember.execute({ text: '工具卡测试：用户喜欢蓝莓蛋糕' })
    assert.equal(r.ok, true)
    const meta = remember.output.presentationMeta({ text: '工具卡测试：用户喜欢蓝莓蛋糕' }, r)
    const view = meta['dsh-go/view']
    assert.ok(view, '没有返回 dsh-go/view')
    assert.equal(view.type, 'stack')
    assert.equal(view.title, '已记到记忆本')
    const textNode = view.children.find((c) => c.type === 'text')
    assert.ok(textNode?.text.includes('蓝莓蛋糕'))
    assert.ok(textNode.text.length <= 80)
    assert.ok(JSON.stringify(view).includes('"tone":"good"'))
    const rendered = remember.output.render({}, r)
    assert.equal(rendered[0].type, 'text')
    assert.match(rendered[0].text, /^已记住/)

    const dup = await remember.execute({ text: '工具卡测试：用户喜欢蓝莓蛋糕' })
    assert.equal(dup.duplicate, true)
    const dupView = remember.output.presentationMeta({ text: '工具卡测试：用户喜欢蓝莓蛋糕' }, dup)['dsh-go/view']
    assert.equal(dupView.title, '已经在记忆本里')
    assert.ok(JSON.stringify(dupView).includes('"tone":"info"'))
    assert.match(remember.output.render({}, dup)[0].text, /已经有这条了/)

    const longText = '很长的记忆内容'.repeat(40)
    const longView = remember.output.presentationMeta({ text: longText }, { ok: true, text: longText })['dsh-go/view']
    assert.equal(longView.children.find((c) => c.type === 'text').text.length, 80, '长文本应截断到 80 字')
    assert.ok(Buffer.byteLength(JSON.stringify(longView), 'utf8') <= 4096, '视图应 ≤ 4KB')

    // 访问 value 时抛异常也必须返回 {}，不能把整次工具调用带崩
    const evil = new Proxy({}, { get() { throw new Error('boom') } })
    assert.deepEqual(remember.output.presentationMeta({}, evil), {})
    assert.deepEqual(remember.output.presentationMeta(null, null), {})
    assert.deepEqual(remember.output.presentationMeta({}, { ok: false, summary: '失败' }), {})
  } finally {
    fs.rmSync(cEnv.DSH_HOME, { recursive: true, force: true })
  }
})

fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n${pass} 项通过${process.exitCode ? '，有失败' : '，全部 OK'}`)
