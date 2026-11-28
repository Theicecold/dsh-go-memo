// 下载本地语义模型（bge-small-zh-v1.5 量化版，约 23MB）。
//
// 为什么单独放个脚本：模型不能进 git（23MB 二进制），而缺了它语义检索就静默降级成
// 词面检索——不报错，只是变笨。所以给用户一条能自己跑的命令，装完就用。
//
// 用法：
//   node scripts/fetch-model.mjs            # 下载并校验（在插件包里跑）
//   node scripts/fetch-model.mjs --force    # 重下
//
// 落点：$DSH_HOME/memo/models/bge-small-zh/（跟记忆数据放一起，不进仓库）
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const HOME = process.env.DSH_HOME || path.join(process.env.HOME || os.homedir(), '.dsh')
const DIR = process.env.DSH_MEMO_MODEL_DIR || path.join(HOME, 'memo', 'models', 'bge-small-zh')
const force = process.argv.includes('--force')

// 按顺序试，国内网络第一个基本就通
const MIRRORS = [
  'https://hf-mirror.com/Xenova/bge-small-zh-v1.5/resolve/main/',
  'https://huggingface.co/Xenova/bge-small-zh-v1.5/resolve/main/',
]

const FILES = [
  ['onnx/model_quantized.onnx', 'model_q8.onnx', 20 * 1024 * 1024], // 下限，防止下到半截
  ['tokenizer.json', 'tokenizer.json', 100 * 1024],
  ['config.json', 'config.json', 100],
]

async function fetchOne(rel) {
  let lastErr = ''
  for (const base of MIRRORS) {
    const url = base + rel
    try {
      process.stdout.write(`  ${rel} … `)
      const res = await fetch(url, { redirect: 'follow' })
      if (!res.ok) {
        console.log(`HTTP ${res.status}`)
        lastErr = `HTTP ${res.status}`
        continue
      }
      const buf = Buffer.from(await res.arrayBuffer())
      console.log(`${(buf.length / 1048576).toFixed(1)}MB`)
      return buf
    } catch (e) {
      console.log(`失败：${e.message}`)
      lastErr = e.message
    }
  }
  throw new Error(`${rel} 全部镜像都拿不到（最后错误：${lastErr}）`)
}

async function main() {
  console.log(`模型目录：${DIR}`)
  fs.mkdirSync(DIR, { recursive: true })

  const missing = FILES.filter(([, out, min]) => {
    const p = path.join(DIR, out)
    try {
      return force || fs.statSync(p).size < min
    } catch {
      return true
    }
  })

  if (missing.length === 0) {
    console.log('三个文件都在，跳过下载（要重下加 --force）')
  } else {
    console.log(`需要下载 ${missing.length} 个文件`)
    for (const [rel, out, min] of missing) {
      const buf = await fetchOne(rel)
      if (buf.length < min) throw new Error(`${out} 太小（${buf.length} 字节），像是下载被截断`)
      const tmp = path.join(DIR, out + '.tmp')
      fs.writeFileSync(tmp, buf)
      fs.renameSync(tmp, path.join(DIR, out))
    }
  }

  // 自检：三个文件齐了才算装好
  for (const [, out] of FILES) {
    const p = path.join(DIR, out)
    if (!fs.existsSync(p)) throw new Error(`缺文件：${p}`)
  }
  const onnx = path.join(DIR, 'model_q8.onnx')
  console.log(`\n完成。模型 ${(fs.statSync(onnx).size / 1048576).toFixed(1)}MB → ${onnx}`)
  console.log('还需要 onnxruntime + tokenizers（Python 侧）：')
  console.log('  pip install onnxruntime tokenizers')
  console.log('装完重启引擎，然后问 memо 状态（memo_list）会显示「语义检索：已建库 N 条」')
}

main().catch((e) => {
  console.error(`\n安装失败：${e.message}`)
  process.exitCode = 1
})