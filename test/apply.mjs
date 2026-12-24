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
const config = await import('../dsh-go-memo/lib/config.js')
store.setEventSources(['微信'])
store.addNote({ text: '工程口径：插件清理之前先核对加载状态，别直接删目录', tags: ['插件'], kind: 'fact' }, process.env)
store.addNote({ text: '她生日是 1-2，那天我在甲城陪她过的', tags: ['微信'], kind: 'event' }, process.env)

const mod = await import('../dsh-go-memo/lib/index.js')

const handlers = {}
const tools = []
const turnNotes = {}
const ctx = {
  on: (name, fn) => {
    handlers[name] = fn
  },
  tools: { register: (d) => tools.push(d.name) },
  inject: (_deps, cb) => cb(scoped), // 只为了捕获 turnNote 注册；面板用假 dshGo 接住
  logger: { info() {}, warn: (m) => console.log('[warn]', m) },
}
const scoped = {
  on: () => {},
  logger: ctx.logger,
  dshGo: {
    on: () => {},
    panel: () => ({ isLive: () => true }),
    turnNote: (id, fn) => {
      turnNotes[id] = fn
    },
  },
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

await ok('注入记录只算真正进正文的条目，正文每条带 id', async () => {
  for (let i = 1; i <= 4; i += 1) {
    store.addNote({ text: `注入记账专项条目 ${i}：检查正文与记录一致`, tags: ['插件'], kind: 'fact' }, process.env)
  }
  emitUser('s-inject', '注入记账专项条目 检查正文与记录一致')
  const contexts = await assemble('s-inject')
  const body = contexts.find((c) => c.name === 'dsh-memo')?.text || ''
  assert.ok(body, '应该注入正文')
  const snap = JSON.parse(fs.readFileSync(path.join(tmp, 'memo', 'last-inject.json'), 'utf8'))
  const idsInBody = body.match(/〔m_[^｜〕]+/g) || []
  assert.equal(snap.injected.length, idsInBody.length, '记录条数与正文不一致')
  assert.ok(snap.injected.length > 0)
  for (const entry of snap.injected) assert.ok(body.includes(entry.id), `正文缺少 ${entry.id}`)
  assert.equal(snap.below, 0)
})

await ok('没有命中时也会写空记录，不让面板显示上一轮旧结果', async () => {
  emitUser('s-empty', '量子色动力学不存在的术语组合')
  const contexts = await assemble('s-empty')
  assert.equal(contexts.filter((c) => c.name === 'dsh-memo').length, 0)
  const snap = JSON.parse(fs.readFileSync(path.join(tmp, 'memo', 'last-inject.json'), 'utf8'))
  assert.deepEqual(snap.injected, [])
  assert.equal(snap.query, '量子色动力学不存在的术语组合')
})

await ok('host 提取：能接住助手回复事件，下一轮提示不会丢', async () => {
  const h2 = {}
  const ctx2 = {
    on: (name, fn) => {
      h2[name] = fn
    },
    tools: { register() {} },
    inject() {},
    logger: { info() {}, warn() {} },
  }
  mod.apply(ctx2, { semantic: 'off', autoInject: true, minQueryChars: 99, archiveEvery: 0, extract: 'host', extractEvery: 1, extractMinChars: 4 })
  const user = (text) =>
    h2['session/event']({ id: 's-host' }, { type: 'user/message', data: { source: { kind: 'user' }, content: text } })
  user('以后都先备份配置再改代码')
  h2['session/event']({ id: 's-host' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '好的，我记住了。' }] } } })
  user('先这样')
  // maybeExtract 是 fire-and-forget（不阻断对话），等它落完信号
  await new Promise((r) => setTimeout(r, 200))
  const assembly = { contexts: [] }
  await new Promise((resolve) => h2['system-prompt/assemble'](assembly, { agent: { session: { id: 's-host' } } }, resolve))
  const hint = assembly.contexts.find((c) => c.name === 'dsh-memo:extract-host')
  assert.ok(hint, 'host 提取提示没有出现')
  assert.match(hint.text, /先备份配置/)
})

await ok('enabled=false：工具仍注册但 execute 全部被拦，自动提取不运行', async () => {
  const offHome = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-apply-off-'))
  const offEnv = { DSH_HOME: offHome }
  const prevHome = process.env.DSH_HOME
  const realFetch = globalThis.fetch
  process.env.DSH_HOME = offHome
  try {
    config.saveConfigFile({ enabled: false }, offEnv)
    const defs = []
    const hOff = {}
    const ctxOff = {
      on: (name, fn) => {
        hOff[name] = fn
      },
      tools: { register: (d) => defs.push(d) },
      inject() {},
      logger: { info() {}, warn() {} },
    }
    // 启动时 enabled 已经是 false：工具仍必须注册（关掉后由执行前 gate 拦）
    mod.apply(ctxOff, { semantic: 'off', autoInject: true, minQueryChars: 4, archiveEvery: 0, extract: 'api', extractEvery: 1, extractMinChars: 4 })
    assert.ok(defs.length >= 15, `总开关关闭时工具仍应注册，实际只有 ${defs.length} 个`)
    assert.ok(defs.some((d) => d.name === 'memo_remember'))

    for (const d of defs) {
      const r = await d.execute({ text: '总开关关闭时不该写入', id: 'm_x', ids: ['m_x'], query: '不该检索', action: 'reject' })
      assert.equal(r.ok, false, `${d.name} 在总开关关闭时仍执行了`)
      assert.match(r.summary, /总开关已关闭/)
    }
    assert.equal(store.readNotes(offEnv).length, 0, '工具被拦下后仍然写了记忆')

    // extract=api + 假 key：如果 session/event 还在跑自动提取，fetch 一定会被调用
    config.saveConfigFile(
      { extract: 'api', extractEvery: 1, extractMinChars: 4, extractApi: { apiKey: 'test-key', baseURL: 'http://127.0.0.1:9/v1', model: 'x' } },
      offEnv,
    )
    const calls = []
    globalThis.fetch = async (...args) => {
      calls.push(args)
      throw new Error('offline')
    }
    const user = (text) =>
      hOff['session/event']({ id: 's-off' }, { type: 'user/message', data: { source: { kind: 'user' }, content: text } })
    user('以后都先备份配置再改代码')
    user('先这样，验证一下关闭后提取不运行')
    await new Promise((r) => setTimeout(r, 400))
    assert.equal(calls.length, 0, `总开关关闭后自动提取仍调用了外部 API（${calls.length} 次）`)
    assert.equal(fs.existsSync(path.join(offHome, 'memo', 'candidates.jsonl')), false, '总开关关闭后仍写了自动提取候选')
  } finally {
    globalThis.fetch = realFetch
    process.env.DSH_HOME = prevHome
    fs.rmSync(offHome, { recursive: true, force: true })
  }
})

await ok('memo_export 工具把 env 传给导出，数据来自当前 DSH_HOME', async () => {
  const defs = []
  const ctxE = {
    on() {},
    tools: { register: (d) => defs.push(d) },
    inject() {},
    logger: { info() {}, warn() {} },
  }
  mod.apply(ctxE, { semantic: 'off', extract: 'off', autoInject: false, archiveEvery: 0 })
  const tool = defs.find((d) => d.name === 'memo_export')
  assert.ok(tool, 'memo_export 没注册')
  const out = path.join(tmp, 'memo-tool-export.json')
  const r = await tool.execute({ path: out })
  assert.ok(!r.error, r.summary)
  const payload = JSON.parse(fs.readFileSync(out, 'utf8'))
  assert.equal(payload.counts.notes, store.readNotes(process.env).length, '导出条数与当前 env 的 notes 不一致')
  assert.ok(payload.counts.notes > 0)
})

await ok('常驻记忆：短问题也注入、最多 3 条、计入 last-inject 且不与常规检索重复', async () => {
  const pinHome = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-apply-pin-'))
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = pinHome
  try {
    const pinEnv = { DSH_HOME: pinHome }
    const pinned = []
    for (let i = 1; i <= 4; i += 1) {
      const n = store.addNote({ text: `常驻事实第${i}条：重要口径${i}`, tags: ['常驻测试'], kind: 'fact' }, pinEnv)
      assert.ok(store.pinNote(n.id, true, pinEnv))
      pinned.push(n)
    }
    const normal = store.addNote(
      { text: '普通条目补充：常驻事实第1条 重要口径1 的延伸说明', tags: ['常驻测试'], kind: 'fact' },
      pinEnv,
    )
    const hp = {}
    const ctxP = {
      on: (name, fn) => {
        hp[name] = fn
      },
      tools: { register() {} },
      inject() {},
      logger: { info() {}, warn: (m) => console.log('[warn]', m) },
    }
    mod.apply(ctxP, { semantic: 'off', autoInject: true, minQueryChars: 8, archiveEvery: 0, extract: 'off' })
    const user = (sid, text) =>
      hp['session/event'](
        { id: sid },
        { type: 'user/message', data: { source: { kind: 'user' }, content: text } },
      )
    const assemble = async (sid) => {
      const assembly = { contexts: [] }
      await new Promise((resolve) => {
        hp['system-prompt/assemble'](assembly, { agent: { session: { id: sid } } }, resolve)
      })
      return assembly.contexts
    }

    // 问题过短（'嗯' < minQueryChars）跳过检索，但常驻块仍然要带上
    user('pin-short', '嗯')
    const shortCtx = await assemble('pin-short')
    const shortMemo = shortCtx.find((c) => c.name === 'dsh-memo')
    assert.ok(shortMemo, '短问题也应注入常驻块')
    assert.match(shortMemo.text, /【记忆本 · 常驻】/)
    assert.ok(shortMemo.text.includes(pinned[0].id), '正文应包含常驻条目 id')
    assert.ok(shortMemo.text.includes(pinned[2].id))
    assert.ok(!shortMemo.text.includes(pinned[3].id), '最多 3 条')
    assert.ok(shortMemo.text.includes('我记得你说过'), '末尾应有自然提及短指令')
    assert.ok(shortMemo.text.length <= 520, `正文超过预算：${shortMemo.text.length}`)
    const snapShort = JSON.parse(fs.readFileSync(path.join(pinHome, 'memo', 'last-inject.json'), 'utf8'))
    assert.equal(snapShort.via, 'skip')
    assert.equal(snapShort.injected.length, 3)
    assert.ok(snapShort.injected.every((e) => e.level === '常驻' && e.pinned === true))
    assert.ok(snapShort.injected.every((e) => shortMemo.text.includes(e.id)))
    assert.equal(snapShort.pinned, 3)

    // 常规检索命中同一条常驻记忆时，不能再重复注入一次
    user('pin-dedupe', '常驻事实第1条 重要口径1 补充说明')
    const dedupeCtx = await assemble('pin-dedupe')
    const dedupeMemo = dedupeCtx.find((c) => c.name === 'dsh-memo')
    assert.ok(dedupeMemo, '应有注入正文')
    assert.ok(dedupeMemo.text.includes(normal.id), '普通条目应被常规检索命中')
    assert.equal(dedupeMemo.text.split(pinned[0].id).length - 1, 1, '常驻条目不应与常规检索重复出现')
    const snapDedupe = JSON.parse(fs.readFileSync(path.join(pinHome, 'memo', 'last-inject.json'), 'utf8'))
    const ids = snapDedupe.injected.map((e) => e.id)
    assert.equal(new Set(ids).size, ids.length, 'injected 里不应有重复 id')
    assert.equal(snapDedupe.injected.filter((e) => e.level === '常驻').length, 3)

    // 预算很紧时，常驻 + 常规 + 短指令合计也不能明显超过 injectBudget
    config.saveConfigFile({ injectBudget: 140 }, pinEnv)
    user('pin-tight', '嗯')
    const tightCtx = await assemble('pin-tight')
    const tightMemo = tightCtx.find((c) => c.name === 'dsh-memo')
    assert.ok(tightMemo, '紧预算下仍应注入常驻块')
    assert.ok(tightMemo.text.length <= 140, `紧预算正文超了：${tightMemo.text.length}`)
    assert.match(tightMemo.text, /【记忆本 · 常驻】/)
  } finally {
    process.env.DSH_HOME = prevHome
    fs.rmSync(pinHome, { recursive: true, force: true })
  }
})

await ok('追问召回：短追问拼上一条用户消息检索；客套短句和无上文维持 skip', async () => {
  const followHome = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-apply-follow-'))
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = followHome
  try {
    const followEnv = { DSH_HOME: followHome }
    store.addNote(
      { text: '对方最喜欢吃蓝莓蛋糕，生日是 1-2', tags: ['微信'], kind: 'event' },
      followEnv,
    )
    const hf = {}
    const ctxF = {
      on: (name, fn) => {
        hf[name] = fn
      },
      tools: { register() {} },
      inject() {},
      logger: { info() {}, warn: (m) => console.log('[warn]', m) },
    }
    mod.apply(ctxF, { semantic: 'off', autoInject: true, minQueryChars: 6, archiveEvery: 0, extract: 'off' })
    const user = (sid, text) =>
      hf['session/event'](
        { id: sid },
        { type: 'user/message', data: { source: { kind: 'user' }, content: text } },
      )
    const assemble = async (sid) => {
      const assembly = { contexts: [] }
      await new Promise((resolve) => {
        hf['system-prompt/assemble'](assembly, { agent: { session: { id: sid } } }, resolve)
      })
      return assembly.contexts
    }

    user('s-follow', '对方喜欢吃什么蛋糕')
    await assemble('s-follow')
    user('s-follow', '那她呢')
    const followCtx = await assemble('s-follow')
    const followMemo = followCtx.find((c) => c.name === 'dsh-memo')
    assert.ok(followMemo, '追问应触发检索并注入')
    assert.ok(followMemo.text.includes('蓝莓蛋糕'), `追问没召回上文相关记忆：${followMemo.text}`)
    const snap = JSON.parse(fs.readFileSync(path.join(followHome, 'memo', 'last-inject.json'), 'utf8'))
    assert.equal(snap.query, '那她呢', 'last-inject 应保留当前 query')
    assert.match(snap.contextQuery, /对方喜欢吃什么蛋糕/, '应附加 contextQuery')
    assert.equal(snap.via, 'lexical')

    // 客套短句不触发上下文检索
    user('s-follow', '谢谢')
    const thanksCtx = await assemble('s-follow')
    assert.equal(thanksCtx.filter((c) => c.name === 'dsh-memo').length, 0)
    const snapThanks = JSON.parse(fs.readFileSync(path.join(followHome, 'memo', 'last-inject.json'), 'utf8'))
    assert.equal(snapThanks.via, 'skip')
    assert.equal(snapThanks.query, '谢谢')
    assert.equal(snapThanks.contextQuery, undefined)
    assert.deepEqual(snapThanks.injected, [])

    // 没有上一条用户消息时，短追问仍维持原来的 skip
    user('s-no-prev', '那她呢')
    const noPrevCtx = await assemble('s-no-prev')
    assert.equal(noPrevCtx.filter((c) => c.name === 'dsh-memo').length, 0)
    const snapNoPrev = JSON.parse(
      fs.readFileSync(path.join(followHome, 'memo', `last-inject.${(await import('node:crypto')).createHash('sha1').update('s-no-prev').digest('hex').slice(0, 16)}.json`), 'utf8'),
    )
    assert.equal(snapNoPrev.via, 'skip')
    assert.equal(snapNoPrev.contextQuery, undefined)
  } finally {
    process.env.DSH_HOME = prevHome
    fs.rmSync(followHome, { recursive: true, force: true })
  }
})

await ok('回合尾注：真正注入后 app 能读到「记忆本：用了 N 条」', async () => {
  emitUser('s-turn-note', '插件清理口径是什么')
  const c = await assemble('s-turn-note')
  assert.ok(c.some((x) => x.name === 'dsh-memo'), '测试前提：这轮应注入记忆')
  assert.equal(typeof turnNotes.used, 'function', '没有注册 turnNote("used")')
  let got = null
  const cancel = turnNotes.used({ sessionId: 's-turn-note' }, (data) => {
    got = data
  })
  assert.ok(got && typeof got === 'object', '尾注 feed 没收到数据')
  assert.match(got['1']?.text || '', /^记忆本：用了\d+条·插件$/)
  cancel?.()
})

await ok('回合尾注用宿主 turn/start 的真实轮次，引擎重启后不覆盖旧轮', async () => {
  handlers['session/event']({ id: 's-turn-island' }, { type: 'turn/start', data: { turn: 7 } })
  emitUser('s-turn-island', '插件清理口径是什么')
  const c = await assemble('s-turn-island')
  assert.ok(c.some((x) => x.name === 'dsh-memo'))
  let got = null
  const cancel = turnNotes.used({ sessionId: 's-turn-island' }, (data) => {
    got = data
  })
  assert.match(got?.['7']?.text || '', /^记忆本：用了\d+条·插件$/)
  assert.equal(got?.['1'], undefined, '不应把真实第 7 轮写成第 1 轮')
  cancel?.()
})

await ok('autoInject/enabled 关闭时，常驻记忆也不注入', async () => {
  const offHome = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-apply-pinoff-'))
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = offHome
  try {
    const offEnv = { DSH_HOME: offHome }
    const n = store.addNote({ text: '常驻测试：关闭时不应注入', tags: ['常驻测试'], kind: 'fact' }, offEnv)
    store.pinNote(n.id, true, offEnv)
    config.saveConfigFile({ autoInject: false }, offEnv)
    const ho = {}
    const ctxO = {
      on: (name, fn) => {
        ho[name] = fn
      },
      tools: { register() {} },
      inject() {},
      logger: { info() {}, warn() {} },
    }
    mod.apply(ctxO, { semantic: 'off', autoInject: true, minQueryChars: 6, archiveEvery: 0, extract: 'off' })
    const user = (sid, text) =>
      ho['session/event'](
        { id: sid },
        { type: 'user/message', data: { source: { kind: 'user' }, content: text } },
      )
    const assemble = async (sid) => {
      const assembly = { contexts: [] }
      await new Promise((resolve) => {
        ho['system-prompt/assemble'](assembly, { agent: { session: { id: sid } } }, resolve)
      })
      return assembly.contexts
    }

    user('poff-auto', '嗯')
    const c1 = await assemble('poff-auto')
    assert.equal(c1.filter((c) => c.name === 'dsh-memo').length, 0)
    let snap = JSON.parse(fs.readFileSync(path.join(offHome, 'memo', 'last-inject.json'), 'utf8'))
    assert.equal(snap.via, 'off')
    assert.deepEqual(snap.injected, [])

    config.saveConfigFile({ autoInject: true, enabled: false }, offEnv)
    user('poff-enabled', '嗯')
    const c2 = await assemble('poff-enabled')
    assert.equal(c2.filter((c) => c.name === 'dsh-memo').length, 0, '总开关关闭时不该注入常驻')
  } finally {
    process.env.DSH_HOME = prevHome
    fs.rmSync(offHome, { recursive: true, force: true })
  }
})

fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n${pass} 项通过${process.exitCode ? '，有失败' : '，全部 OK'}`)
