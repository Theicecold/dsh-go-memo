// apply() 级端到端：真的把插件装进一个假 ctx，验证「一轮注入」这条主链路。
//
// 重点是**多会话隔离**：以前 state 是单例，A 会话的问题会被 B 会话拿去检索，
// 注入进错的那一边。这个测试同时覆盖注入分流（fact/event 池）和「一轮只注入一次」。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-apply-'))
process.env.DSH_HOME = tmp

const store = await import('../dsh-go-memo/lib/store.js')
store.setEventSources(['微信'])
store.addNote({ text: '工程口径：插件清理之前先核对加载状态，别直接删目录', tags: ['插件'], kind: 'fact' }, process.env)
store.addNote({ text: '她生日是 7-12，那天我在青山陪她过的', tags: ['微信'], kind: 'event' }, process.env)

const mod = await import('../dsh-go-memo/lib/index.js')

const handlers = {}
const tools = []
const ctx = {
  on: (name, fn) => {
    handlers[name] = fn
  },
  tools: { register: (d) => tools.push(d.name) },
  inject: () => {}, // 不真装面板（那是 App 侧的事）
  logger: { info() {}, warn: (m) => console.log('[warn]', m) },
}
mod.apply(ctx, { semantic: 'off', autoInject: true, minQueryChars: 4, archiveEvery: 0, extract: 'off' })

const emitUser = (sid, text) =>
  handlers['session/event']({ id: sid }, { type: 'user/message', data: { source: { kind: 'user' }, content: text } })

const assemble = async (sid) => {
  const assembly = { contexts: [] }
  await new Promise((resolve) => {
    handlers['system-prompt/assemble'](assembly, { agent: { session: { id: sid } } }, resolve)
  })
  return assembly.contexts
}

let pass = 0
const ok = async (name, fn) => {
  try {
    await fn()
    pass += 1
    console.log(`  ✓ ${name}`)
  } catch (error) {
    console.log(`  ✗ ${name} — ${error.message}`)
    process.exitCode = 1
  }
}

console.log('apply() 端到端测试')

await ok('工具都注册上了', () => {
  assert.ok(tools.length >= 15, `只注册了 ${tools.length} 个`)
  assert.ok(tools.includes('memo_remember'))
})

await ok('两个会话各说一句，注入不串台', async () => {
  emitUser('sa', '插件清理口径是什么')
  emitUser('sb', '她生日是哪天')

  // A 的注入必须来自 A 的问题（工程池），不是 B 的
  const a = await assemble('sa')
  const aText = a.map((c) => c.text).join('\n')
  assert.ok(aText.includes('插件清理'), `A 没拿到工程条目：${aText.slice(0, 80)}`)

  // B 的注入必须来自 B 的问题（生活池）
  const b = await assemble('sb')
  const bText = b.map((c) => c.text).join('\n')
  assert.ok(bText.includes('生日'), `B 没拿到生活条目：${bText.slice(0, 80)}`)
})

await ok('一轮只注入一次（宿主每步都会重新组装）', async () => {
  const again = await assemble('sa')
  assert.equal(again.filter((c) => c.name === 'dsh-memo').length, 0, '同一轮注入了两次')
})

await ok('短消息不检索，也不报错', async () => {
  emitUser('sc', '嗯')
  const c = await assemble('sc')
  assert.equal(c.filter((x) => x.name === 'dsh-memo').length, 0)
})

await ok('拿不到 session id 时不崩、也不误伤别人', async () => {
  const c = await assemble(null)
  assert.ok(Array.isArray(c))
})

fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n${pass} 项通过${process.exitCode ? '，有失败' : '，全部 OK'}`)