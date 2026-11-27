// 冒烟测试：不开引擎，直接把核心逻辑跑一遍。
// 用法：node test/smoke.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-smoke-'))
const env = { DSH_HOME: tmp }

const store = await import('../dsh-memo/lib/store.js')
const config = await import('../dsh-memo/lib/config.js')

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
    minQueryChars: 6,
    expireDays: 0,
    archiveEvery: 12,
  })
})

ok('配置越界会被夹住', () => {
  const saved = config.saveConfigFile({ recallLimit: 99, injectBudget: 5, expireDays: -3 }, env)
  assert.equal(saved.recallLimit, 10)
  assert.equal(saved.injectBudget, 120)
  assert.equal(saved.expireDays, 0)
})

ok('config.json 优先于默认值', () => {
  const merged = config.loadConfig({ recallLimit: 2 }, env)
  assert.equal(merged.recallLimit, 10)
})

fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n${pass} 项通过${process.exitCode ? '，有失败' : '，全部 OK'}`)