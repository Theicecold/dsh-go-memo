// 面板端到端：mock 掉 dshGo，直接驱动面板 actions。
//
// 为什么需要这个文件：面板是「用户真正点的那个东西」，但它以前完全没有测试——
// 于是「永久删除直接 writeFileSync 覆盖整库」这种问题能一直躺着没人发现。
// 这里不渲染 UI，只验证「点下去之后数据怎么变」。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-panel-'))
process.env.DSH_HOME = tmp // panel.js 自己读 process.env，不走 env 参数

const panel = await import('../dsh-go-memo/lib/panel.js')

let def = null
const ctx = { dshGo: { on() {}, panel(id, d) { def = d; return { isLive: () => true } } } }
panel.installPanel(ctx)

const file = path.join(tmp, 'memo', 'notes.jsonl')
const read = () => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse)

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

console.log('面板端到端测试')

ok('面板注册成功，save-message 也接上了', () => {
  assert.ok(def && def.actions, '面板没注册上')
  assert.equal(typeof def.actions['save-note'], 'function')
})

ok('记一条：走 store（判重 + 重建 INDEX）', () => {
  const r = def.actions['save-note']({}, { value: { text: '面板端到端测试条目' } })
  assert.equal(r.toast, '已写入')
  const all = read()
  assert.equal(all.length, 1)
  assert.ok(all[0].id.startsWith('m_'), 'id 应由 store 生成')
  assert.ok(fs.existsSync(path.join(tmp, 'memo', 'INDEX.md')), 'INDEX.md 没重建')
})

ok('同一条再写一次不重复（旧实现会堆两条）', () => {
  const r = def.actions['save-note']({}, { value: { text: '面板端到端测试条目' } })
  assert.equal(r.toast, '这条已经在记忆本里了')
  assert.equal(read().length, 1)
})

ok('加分类：原地改 tags，不产生新版本', () => {
  const id = read()[0].id
  def.actions['open-note']({}, { value: { id } })
  def.actions['add-tag']({}, { value: { tag: '面板分类' } })
  const note = read().find((n) => n.id === id)
  assert.deepEqual(note.tags, ['面板分类'])
  assert.equal(note.supersededBy, undefined, '加分类不该产生历史版本')
})

ok('作废要按两下，第一下只上膛', () => {
  const id = read()[0].id
  def.actions['open-note']({}, { value: { id } })
  def.actions['forget']()
  assert.equal(read().find((n) => n.id === id).deleted, false, '第一下就删了')
  def.actions['forget']()
  assert.equal(read().find((n) => n.id === id).deleted, true)
})

ok('彻底删除：留 purge 快照、文件里真没了', () => {
  const id = read()[0].id
  def.actions['open-note']({}, { value: { id } })
  def.actions['purge']()
  assert.equal(read().length, 1, '第一下就删了')
  def.actions['purge']()
  assert.equal(read().length, 0, '文件里不该再有这条')
  const snaps = fs.readdirSync(path.join(tmp, 'memo', 'backups')).filter((f) => f.includes('-purge'))
  assert.ok(snaps.length >= 1, 'purge 没留快照')
  assert.ok(fs.readFileSync(path.join(tmp, 'memo', 'backups', snaps[snaps.length - 1]), 'utf8').includes(id))
})

fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n${pass} 项通过${process.exitCode ? '，有失败' : '，全部 OK'}`)