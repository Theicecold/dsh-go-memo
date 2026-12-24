// 模型 sidecar 加载失败不应把每次检索拖满 20 秒（ready:false 要立即识别）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-embed-'))
const model = path.join(tmp, 'model')
fs.mkdirSync(model, { recursive: true })
// 文件存在且非空，embedReady() 会放行；内容故意是坏的，让 Python 立刻报 ready:false。
for (const f of ['model_q8.onnx', 'tokenizer.json', 'config.json']) {
  fs.writeFileSync(path.join(model, f), 'not-a-real-model')
}
const env = { DSH_HOME: tmp, DSH_MEMO_MODEL_DIR: model }
const { embedTexts } = await import('../dsh-go-memo/lib/embed.mjs')
const started = Date.now()
const r = await embedTexts(['测试'], 'doc', env)
const ms = Date.now() - started
assert.equal(r, null)
assert.ok(ms < 8000, `模型加载失败后等待了 ${ms}ms，应该快速降级`)
console.log(`  ✓ 模型加载失败在 ${ms}ms 内快速返回 null（不拖满 20 秒）`)
fs.rmSync(tmp, { recursive: true, force: true })
