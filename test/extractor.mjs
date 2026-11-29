// 自动提取器的测试：三层漏斗 + host 信号 + 候选落库时的分池。
//
// 为什么单独一个文件：extractor 以前零测试覆盖，而 P0/P1 里两个坑
// （host 模式空转、候选恒进 fact 池）都出在这里。规则层是纯函数，测起来很便宜。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-extract-'))
const env = { DSH_HOME: tmp }

const store = await import('../dsh-go-memo/lib/store.js')
const ex = await import('../dsh-go-memo/lib/extractor.mjs')

let pass = 0
const ok = (name, fn) => {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      pass += 1
      console.log(`  ✓ ${name}`)
    })
    .catch((error) => {
      console.log(`  ✗ ${name} — ${error.message}`)
      process.exitCode = 1
    })
}

console.log('自动提取器测试')

await ok('规则层：寒暄和空指令不往下送', () => {
  assert.equal(ex.rulePass('嗯').ok, false)
  assert.equal(ex.rulePass('继续').ok, false)
  assert.equal(ex.rulePass('？').ok, false)
})

await ok('规则层：信号词优先于长度门槛', () => {
  // 「她不住青山，住在白鹭区」只有十几个字，但它是纠正事实——短不等于没价值
  const short = ex.rulePass('她不住青山，住在白鹭区')
  assert.equal(short.ok, true)
  assert.match(short.why, /纠正/)
  assert.equal(ex.rulePass('以后都先备份再改配置').ok, true)
})

await ok('规则层：够长但没信号 → 不送', () => {
  const r = ex.rulePass('今天阳光挺好的我出去走了一圈回来感觉还行吧')
  assert.equal(r.ok, false)
  assert.equal(r.why, '没有触发信号')
})

await ok('语义层：太像 / 太不像都丢，中间才留', () => {
  assert.equal(ex.noveltyPass(0.05).ok, false) // 几乎重复
  assert.equal(ex.noveltyPass(0.9).ok, false) // 毫不相关
  assert.equal(ex.noveltyPass(0.3).ok, true)
  assert.equal(ex.noveltyPass(null).ok, true) // 没模型就放行，不能因此丢东西
})

await ok('host 模式：返回信号而不是写库', async () => {
  const r = await ex.maybeExtract({
    prompt: '以后都先备份再改配置',
    turn: 1,
    env,
    cfg: { extract: 'host', extractEvery: 1, extractMinChars: 4 },
  })
  assert.equal(r?.stage, 'host')
  assert.equal(ex.readCandidates(env).length, 0, 'host 模式不该产生候选')
})

await ok('候选落库：带来源标签的进 event 池', () => {
  store.setEventSources(['某人', '微信'])
  const cand = ex.pushCandidate(
    { candidate: { action: 'add', text: '她说周五想去公园', tags: ['某人'] }, why: '测试', source: 'api' },
    env,
  )
  const note = ex.acceptCandidate(cand.id, env)
  assert.ok(note?.id)
  assert.equal(store.noteKind(store.readNotes(env).find((n) => n.id === note.id)), 'event')
})

await ok('候选落库：工程类标签仍进 fact 池', () => {
  const cand = ex.pushCandidate(
    { candidate: { action: 'add', text: '记忆本写入要先过锁再落盘', tags: ['插件'] }, why: '测试', source: 'api' },
    env,
  )
  const note = ex.acceptCandidate(cand.id, env)
  assert.equal(store.noteKind(store.readNotes(env).find((n) => n.id === note.id)), 'fact')
})

await ok('候选文件里混进坏行：其余照常读出', () => {
  const before = ex.readCandidates(env).length
  fs.appendFileSync(path.join(tmp, 'memo', 'candidates.jsonl'), '{这不是 JSON\n')
  assert.equal(ex.readCandidates(env).length, before, '一行坏掉不该让整份列表消失')
})

await ok('候选只能被接受一次', () => {
  const cand = ex.pushCandidate({ candidate: { action: 'add', text: '一次性候选' }, why: '测试', source: 'api' }, env)
  assert.ok(ex.acceptCandidate(cand.id, env))
  assert.equal(ex.acceptCandidate(cand.id, env), null)
})

fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n${pass} 项通过${process.exitCode ? '，有失败' : '，全部 OK'}`)