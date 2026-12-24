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

const add = (text) => store.addNote({ text, tags: ['测试来源'], kind: 'event' }, env)

await ok('空库不报错、返回空结果', () => {
  const r = findContradictions(env)
  assert.ok(r)
  assert.equal(r.pairs.length, 0)
})

await ok('同期同属性不同值 → 报真矛盾', () => {
  add('2026-03-02 她说在学校这边房租 1000，压力很大')
  add('2026-03-05 她跟我算账，说房租其实是 1200')
  const r = findContradictions(env)
  const hit = r.pairs.find((p) => p.attr === '房租')
  assert.ok(hit, '应该报出房租不一致')
  assert.equal(hit.recent, 'conflict')
})

await ok('跨月的同属性不同值 → 归「更新」而不是「矛盾」', () => {
  add('我 2026-01-10 月薪 8000；房租 1500')
  add('2026-09-22 我到新城市，房租 2200，工资谈到 12000')
  const r = findContradictions(env)
  const hit = r.pairs.find((p) => p.attr === '工资')
  assert.ok(hit, '应该报出工资不一致')
  assert.equal(hit.recent, 'update')
})

await ok('同一属性同一值（只是换个说法）→ 不报', () => {
  add('她生日是 1 月 2 号，她怕我记不住')
  add('她生日是 1-2（2026 年这次我去示例公园陪她过）')
  const r = findContradictions(env)
  assert.equal(r.pairs.filter((p) => p.attr === '生日').length, 0)
})

await ok('假设句里的数字不算值', () => {
  add('我认真考虑过离开甲市去乙市，那边工资只有 7000~8000（最后没去）')
  const slots = extractSlots('我认真考虑过离开甲市去乙市，那边工资只有 7000~8000（最后没去）', buildGazetteer(['我在乙市', '在乙市']))
  assert.equal(slots.filter((s) => s.attr === '工资').length, 0)
})

await ok('地名抽的是对象而不是修饰语（住在示例市甲城区 → 甲城）', () => {
  const gaz = buildGazetteer(['她住在示例市甲城区，学校在乙湖区：示例市乙湖中等专业学校'])
  const slots = extractSlots('她住在示例市甲城区，学校在乙湖区：示例市乙湖中等专业学校', gaz)
  const live = slots.find((s) => s.attr === '居住地')
  assert.ok(live, '应该抽出居住地')
  assert.equal(live.value, '甲城')
  assert.equal(live.subject, '她')
})

await ok('主语跟位置走（我的房租不会记成她的）', () => {
  const t = '我到新城市（车站很繁华），房租 2200；她一直在猜我工资'
  const [s] = extractSlots(t, buildGazetteer([t]))
  assert.equal(s.subject, '我')
})

await ok('脏数据不抛异常', () => {
  add('在在在 住住在 房租 岁 生日')
  const r = findContradictions(env)
  assert.ok(r)
})

await ok('州字城市不被截字，上海/武汉光杆地名能收进词典并抽到', () => {
  assert.equal(extractSlots('她老家在杭州', buildGazetteer(['我在杭州', '在杭州'])).find((s) => s.attr === '老家')?.value, '杭州')
  const wh = buildGazetteer(['我在武汉', '在武汉'])
  assert.equal(extractSlots('她住在武汉', wh).find((s) => s.attr === '居住地')?.value, '武汉')
  assert.equal(extractSlots('我在武汉上班', wh).find((s) => s.attr === '工作地')?.value, '武汉')
  const sh = buildGazetteer(['我在上海', '在上海'])
  assert.equal(extractSlots('她住在上海', sh).find((s) => s.attr === '居住地')?.value, '上海')
})

await ok('年份/面积/首付/月供/折扣不会被误当值', () => {
  const g = buildGazetteer(['x'])
  assert.equal(extractSlots('2026-03-01 房租 2026 年涨到 4000', g).find((s) => s.attr === '房租')?.value, '4000')
  assert.equal(extractSlots('我买的房子 120 平', g).filter((s) => s.attr === '房租').length, 0)
  assert.equal(extractSlots('房子首付 300000，月供 4000', g).filter((s) => s.attr === '房租').length, 0)
  assert.equal(extractSlots('她年龄 2026 年满 18', g).filter((s) => s.attr === '年龄').length, 0)
  assert.equal(extractSlots('她年龄 2026 年满 18 岁', g).find((s) => s.attr === '年龄')?.value, '18')
  assert.equal(extractSlots('她生日礼物 3-5 折', g).filter((s) => s.attr === '生日').length, 0)
})

await ok('假设句只影响本小句；同小句多个属性都抽取', () => {
  const g = buildGazetteer(['x'])
  assert.equal(extractSlots('如果明天有空，我房租 3000', g).find((s) => s.attr === '房租')?.value, '3000')
  assert.equal(extractSlots('我房租 3000，如果她来就一起吃饭', g).find((s) => s.attr === '房租')?.value, '3000')
  const both = extractSlots('我房租 3000 工资 8000', g)
  assert.equal(both.find((s) => s.attr === '房租')?.value, '3000')
  assert.equal(both.find((s) => s.attr === '工资')?.value, '8000')
})

console.log(`\n${pass} 项通过${process.exitCode ? '，有失败' : '，全部 OK'}`)
try {
  fs.rmSync(tmp, { recursive: true, force: true })
} catch {
  /* 临时目录清不掉无所谓 */
}
