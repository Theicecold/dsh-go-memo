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
let onSave = null
const ctx = {
  dshGo: {
    on(id, fn) {
      if (id === 'save-message') onSave = fn
    },
    panel(id, d) {
      def = d
      return { isLive: () => true }
    },
  },
}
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

ok('首次打开显示支持作者页，继续后消失', () => {
  const copy = JSON.stringify(def.view())
  assert.ok(copy.includes('谢谢你用记忆本'))
  assert.equal(typeof def.actions['support-continue'], 'function')
  def.actions['support-continue']()
  assert.ok(!JSON.stringify(def.view()).includes('谢谢你用记忆本'))
})

ok('面板 data 初始化设置与搜索表单，不再空白', () => {
  let data = null
  def.data({}, (value) => {
    data = value
  })
  assert.ok(data)
  for (const key of ['enabled', 'autoInject', 'recallLimit', 'semantic', 'semanticMinScore', 'archiveEvery', 'query', 'cat', 'src', 'range', 'feedbackMethod']) {
    assert.ok(key in data, `缺少 data.${key}`)
  }
  def.actions['open-settings']({})
  const copy = JSON.stringify(def.view())
  assert.ok(copy.includes('每轮最多注入几条'))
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

ok('长按回复按协议传 message 字符串也能保存', () => {
  const r = onSave({ message: '这是一段足够长的回复正文，应该被保存进记忆本', sessionId: 's-long' })
  assert.ok(r.toast.startsWith('已记到记忆本：'))
  assert.equal(r.open, 'panel:memo')
  const note = read().find((n) => n.text.includes('回复正文'))
  assert.ok(note.id)
  assert.equal(note.session, 's-long')
  assert.equal(note.evidence, '长按回复保存')
  assert.ok(JSON.stringify(def.view()).includes('回复正文'), '面板没有停在刚保存条目的详情')
})

ok('面板新写的条目立刻出现在首屏，不再显示“还没有记忆”', () => {
  const r = def.actions['save-note']({}, { value: { text: '首页可见测试条目', kind: 'event', tags: '测试，来源' } })
  assert.equal(r.toast, '已写入')
  const note = read().find((n) => n.text === '首页可见测试条目')
  assert.equal(note.kind, 'event')
  assert.deepEqual(note.tags, ['测试', '来源'])
  const view = def.view()
  const flat = JSON.stringify(view)
  assert.ok(flat.includes('首页可见测试条目'), '首页没有展示刚写的条目')
  assert.ok(!flat.includes('还没有记忆'), '首页仍显示空态')
})

ok('导出成文本只含有效条目，不含被取代旧版本', () => {
  const old = read()[0]
  def.actions['open-note']({}, { value: { id: old.id } })
  def.actions['open-edit']()
  def.actions['save-edit']({}, { value: { editText: '导出测试的新版正文' } })
  const exportDir = path.join(tmp, 'exports')
  process.env.DSH_MEMO_EXPORT_DIR = exportDir
  const r = def.actions.export()
  assert.ok(r.toast.startsWith('已导出'))
  const file = fs.readdirSync(exportDir).find((f) => f.startsWith('memory-'))
  const text = fs.readFileSync(path.join(exportDir, file), 'utf8')
  assert.ok(text.includes('导出测试的新版正文'))
  assert.ok(!text.includes('这是一段足够长的回复正文'), '已完成改写的旧版不应被再次导出')
  assert.ok(text.includes('首页可见测试条目'), '其他有效条目不应丢失')
  delete process.env.DSH_MEMO_EXPORT_DIR
})

ok('全部设置进入面板：12 项能保存并回读', () => {
  def.actions['open-settings']({})
  const viewText = JSON.stringify(def.view())
  for (const label of ['总开关', '自动注入', '语义检索', '语义命中门槛', '每多少轮提醒归档']) {
    assert.ok(viewText.includes(label), `设置页缺少 ${label}`)
  }
  const r = def.actions['save-settings']({}, {
    value: {
      enabled: 'on', autoInject: 'off', recallLimit: '6', injectBudget: '600', minScore: '3',
      minQueryChars: '8', expireDays: '30', archiveEvery: '20', semantic: 'off',
      semanticMinScore: '0.62', extractEvery: '4', extractMinChars: '25',
    },
  })
  assert.equal(r.toast, '设置已保存，下一轮生效')
  const cfg = JSON.parse(fs.readFileSync(path.join(tmp, 'memo', 'config.json'), 'utf8'))
  assert.equal(cfg.autoInject, false)
  assert.equal(cfg.recallLimit, 6)
  assert.equal(cfg.archiveEvery, 20)
  assert.equal(cfg.semanticMinScore, 0.62)
  assert.equal(cfg.extractEvery, 4)
})

ok('反馈页可打开并保存到本机', () => {
  def.actions['open-feedback']({})
  const viewText = JSON.stringify(def.view())
  assert.ok(viewText.includes('反馈与评论'))
  const r = def.actions['feedback-submit']({}, { value: { feedback: '这是一条测试反馈', feedbackMethod: 'local' } })
  assert.equal(r.toast, '已保存到本机 feedback.jsonl')
  assert.ok(fs.readFileSync(path.join(tmp, 'memo', 'feedback.jsonl'), 'utf8').includes('这是一条测试反馈'))
})

await (async () => {
  const pending = def.actions['check-update']()
  assert.ok(pending?.pending && typeof pending.result === 'function', '检查更新应返回 pending/result')
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ version: '99.0.0' }) })
  const r = await pending.result(undefined)
  globalThis.fetch = realFetch
  assert.ok(r.toast.includes('有新版 99.0.0'))
  pass += 1
  console.log('  ✓ 检查更新：有新版时给出提示')
})()

ok('语义搜索页、标签治理、矛盾页和备份页都能打开', () => {
  def.actions['open-semantic']({})
  assert.ok(JSON.stringify(def.view()).includes('按意思找'))
  const pending = def.actions['semantic-search']({}, { value: { semanticQuery: '测试语义' } })
  assert.ok(pending?.pending && typeof pending.result === 'function')
  def.actions['open-tags']({})
  assert.ok(JSON.stringify(def.view()).includes('合并标签'))
  def.actions['open-conflicts']({})
  assert.ok(JSON.stringify(def.view()).includes('需要确认的矛盾'))
  def.actions['open-backups']({})
  assert.ok(JSON.stringify(def.view()).includes('从备份导入'))
  def.actions['open-health']({})
  assert.ok(JSON.stringify(def.view()).includes('常规体检'))
  def.actions['open-model']({})
  assert.ok(JSON.stringify(def.view()).includes('本地语义模型'))
  def.actions['open-pinned']({})
  assert.ok(JSON.stringify(def.view()).includes('常驻记忆'))
})

ok('合并标签先确认、再写库', () => {
  def.actions['save-note']({}, { value: { text: '标签治理测试甲', tags: '旧标签', kind: 'fact' } })
  def.actions['save-note']({}, { value: { text: '标签治理测试乙', tags: '新标签', kind: 'fact' } })
  def.actions['open-tags']({})
  const first = def.actions['merge-tags']({}, { value: { tagFrom: '旧标签', tagTo: '新标签' } })
  assert.ok(first.toast.includes('再点一次'))
  const second = def.actions['merge-tags']({}, { value: { tagFrom: '旧标签', tagTo: '新标签' } })
  assert.ok(second.toast.includes('已合并'))
  const rows = fs.readFileSync(path.join(tmp, 'memo', 'notes.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse)
  assert.ok(rows.some((n) => (n.tags || []).includes('新标签')))
  assert.ok(!rows.some((n) => (n.tags || []).includes('旧标签')))
})

ok('常驻记忆：设为常驻、取消，并在页面显示', () => {
  const rows = fs.readFileSync(path.join(tmp, 'memo', 'notes.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse)
  const id = rows.find((n) => !n.deleted && !n.supersededBy).id
  def.actions['open-note']({}, { value: { id } })
  const a = def.actions['pin-note']({})
  assert.ok(a.toast.includes('常驻'))
  assert.equal(fs.readFileSync(path.join(tmp, 'memo', 'notes.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse).find((n) => n.id === id).pinned, true)
  def.actions['open-pinned']({})
  assert.ok(JSON.stringify(def.view()).includes('常驻'))
  def.actions['open-note']({}, { value: { id } })
  const b = def.actions['pin-note']({})
  assert.ok(b.toast.includes('取消'))
  assert.ok(!fs.readFileSync(path.join(tmp, 'memo', 'notes.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse).find((n) => n.id === id).pinned)
})

ok('切换会话后不会沿用上一个会话的面板状态', () => {
  def.view({ sessionId: 'session-a' })
  def.actions['open-settings']({})
  assert.ok(JSON.stringify(def.view({ sessionId: 'session-a' })).includes('保存全部设置'))
  assert.ok(!JSON.stringify(def.view({ sessionId: 'session-b' })).includes('保存全部设置'))
})

fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n${pass} 项通过${process.exitCode ? '，有失败' : '，全部 OK'}`)
