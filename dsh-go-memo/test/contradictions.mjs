// 矛盾检测的回归测试：全部在临时目录里跑，绝不碰真实记忆本。
// 用法：node test/contradictions.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-contra-'))
const env = { DSH_HOME: tmp }
const store = await import('../lib/store.js')
const { findContradictions, extractSlots, buildGazetteer } = await import('../lib/contradictions.mjs')

let pass = 0
const ok = async (name, fn) => {
  try {
    await fn()
    pass += 1
    console.log(`  ✓ ${name}`)
  } catch (e) {
    console.log(`  ✗ ${name}\n    ${e.message}`)
    process.exitCode = 1
  }
}

const add = (text) => store.addNote({ text, tags: ['阿青'], kind: 'event' }, env)

await ok('空库不报错、返回空结果', () => {
  const r = findContradictions(env)
  assert.ok(r)
  assert.equal(r.pairs.length, 0)
})

await ok('同期同属性不同值 → 报真矛盾', () => {
  add('2026-03-02 她说在学校这边房租 1200，压力很大')
  add('2026-03-05 她跟我算账，说房租其实是 900')
  const r = findContradictions(env)
  const hit = r.pairs.find((p) => p.attr === '房租')
  assert.ok(hit, '应该报出房租不一致')
  assert.equal(hit.recent, 'conflict')
})

await ok('跨月的同属性不同值 → 归「更新」而不是「矛盾」', () => {
  add('我 2026-01-10 月薪 3000；房租 200')
  add('2026-09-22 我到新城市，房租 3916，工资谈到 11000')
  const r = findContradictions(env)
  const hit = r.pairs.find((p) => p.attr === '工资')
  assert.ok(hit, '应该报出工资不一致')
  assert.equal(hit.recent, 'update')
})

await ok('同一属性同一值（只是换个说法）→ 不报', () => {
  add('阿青生日 7 月 12 号，她怕我记不住')
  add('她生日是 7-12（2026 年这次我去青山陪她过）')
  const r = findContradictions(env)
  assert.equal(r.pairs.filter((p) => p.attr === '生日').length, 0)
})

await ok('假设句里的数字不算值', () => {
  add('我认真考虑过离开长沙去武汉，那边工资只有 6000~7000（最后没去）')
  const slots = extractSlots('我认真考虑过离开长沙去武汉，那边工资只有 6000~7000（最后没去）', buildGazetteer(['我在武汉', '在武汉']))
  assert.equal(slots.filter((s) => s.attr === '工资').length, 0)
})

await ok('地名抽的是对象而不是修饰语（住在云州市青山区 → 青山）', () => {
  const gaz = buildGazetteer(['她住在云州市青山区，学校在白鹭区：云州市白鹭中等专业学校'])
  const slots = extractSlots('她住在云州市青山区，学校在白鹭区：云州市白鹭中等专业学校', gaz)
  const live = slots.find((s) => s.attr === '居住地')
  assert.ok(live, '应该抽出居住地')
  assert.equal(live.value, '青山')
  assert.equal(live.subject, '她')
})

await ok('主语跟位置走（我的房租不会记成她的）', () => {
  const t = '我到新城市（高铁站很繁华），房租 3916；她一直在猜我工资'
  const [s] = extractSlots(t, buildGazetteer([t]))
  assert.equal(s.subject, '我')
})

await ok('脏数据不抛异常', () => {
  add('在在在 住住在 房租 岁 生日')
  const r = findContradictions(env)
  assert.ok(r)
})

console.log(`\n${pass} 项通过${process.exitCode ? '，有失败' : '，全部 OK'}`)
try {
  fs.rmSync(tmp, { recursive: true, force: true })
} catch {
  /* 临时目录清不掉无所谓 */
}