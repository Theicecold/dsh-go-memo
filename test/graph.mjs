// 主题层 / 图谱 / 索引 的测试。用法：node test/graph.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-graph-'))
const env = { DSH_HOME: tmp }

const store = await import('../dsh-go-memo/lib/store.js')
const db = await import('../dsh-go-memo/lib/db.js')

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

console.log('主题层与图谱测试')

const a = store.addNote({ text: '酒馆数据在 App 私有目录，引擎看不到', tags: ['酒馆'] }, env)
const b = store.addNote({ text: '删角色卡不能裸删文件，要与 manifest 同步', tags: ['酒馆'] }, env)
const c = store.addNote({ text: '气泡模式遇到内嵌 base64 图会崩', tags: ['酒馆'] }, env)
const d = store.addNote({ text: '梯子全局代理导致 DNS 解析失败', tags: ['网络'] }, env)

ok('索引重建统计到全部记忆', () => {
  const r = db.rebuild(env, { force: true })
  assert.equal(r.notes, 4)
})

ok('主题目录含酒馆与环境', () => {
  const rows = db.catalog(env)
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]))
  assert.equal(byId.tavern.count, 3)
  assert.equal(byId.env.count, 1)
})

ok('主题摘要按分组归位', () => {
  const pack = db.topicPack('tavern', env, 800)
  assert.ok(pack.text.includes('【数据】'), '应有「数据」组')
  assert.ok(pack.text.includes('【渲染】') || pack.text.includes('【其他】'))
})

ok('FTS 能按 2-gram 换序命中', () => {
  const hits = db.searchFts('酒馆 私有目录', env, 3)
  assert.ok(hits.length >= 1)
  assert.ok(hits[0].text.includes('私有目录'))
})

ok('FTS 拒绝非法关系、接受合法关系', () => {
  assert.equal(db.link(a.id, b.id, 'wat', '', env), null)
  assert.ok(db.link(a.id, b.id, 'depends', '删卡前要知道数据在哪', env))
})

ok('邻居能双向查到', () => {
  db.rebuild(env, { force: true })
  assert.equal(db.neighbors(a.id, env).length, 1)
  assert.equal(db.neighbors(b.id, env).length, 1)
  assert.equal(db.neighbors(c.id, env).length, 0)
})

ok('删掉的记忆不进主题与检索', () => {
  store.setDeleted(d.id, true, env)
  db.rebuild(env, { force: true })
  assert.equal(db.searchFts('梯子 DNS', env, 3).length, 0)
})

fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n${pass} 项通过${process.exitCode ? '，有失败' : '，全部 OK'}`)