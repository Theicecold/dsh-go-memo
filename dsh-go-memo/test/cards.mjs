// 事件卡回归测试：日期校验、eTs 优先、被取代版本过滤。全部用临时目录。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-cards-'))
const env = { DSH_HOME: tmp }
const store = await import('../lib/store.js')
const { eventDate, rebuildCards, loadCards } = await import('../lib/cards.mjs')

let pass = 0
const ok = (name, fn) => {
  try {
    fn()
    pass += 1
    console.log(`  ✓ ${name}`)
  } catch (e) {
    console.log(`  ✗ ${name} — ${e.message}`)
    process.exitCode = 1
  }
}

console.log('事件卡测试')

ok('日期解析拒绝非法日期与数量词', () => {
  assert.equal(eventDate('练习 6-8 小时'), 0)
  assert.equal(eventDate('6-8 折'), 0)
  assert.equal(eventDate('2026-13-40'), 0)
  assert.equal(eventDate('2026-02-30'), 0)
  assert.ok(eventDate('2026-02-28') > 0)
  assert.ok(eventDate('2026年2月28日') > 0)
  assert.ok(eventDate('2026-11') > 0)
})

ok('有 eTs 但正文没写日期的条目也进事件卡', () => {
  const eTs = Date.UTC(2026, 4, 5)
  const n = store.addNote({ text: '整理书桌', kind: 'event', eTs }, env)
  const { cards, dated } = rebuildCards(env)
  assert.equal(dated, 1)
  assert.ok(cards.some((c) => c.members.includes(n.id)))
})

ok('被新版本取代的旧条目不进事件卡，也不留在已有卡里', () => {
  const old = store.addNote({ text: '2026-06-01 旧版本事件', kind: 'event' }, env)
  const r = store.updateNote(old.id, { text: '2026-06-01 新版本事件' }, env)
  assert.ok(r?.note?.id)
  const { cards } = rebuildCards(env)
  const members = cards.flatMap((c) => c.members)
  assert.ok(!members.includes(old.id), '旧版本还在卡里')
  assert.ok(members.includes(r.note.id), '新版本没进卡')
  // 写出来的 cards.jsonl 再读，也不能把旧版本带回来
  const readBack = loadCards(env).flatMap((c) => c.members)
  assert.ok(!readBack.includes(old.id))
})

fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n${pass} 项通过${process.exitCode ? '，有失败' : '，全部 OK'}`)
