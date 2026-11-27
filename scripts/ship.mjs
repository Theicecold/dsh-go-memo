// 一条龙发版：release（改版本+CHANGELOG+commit+tag）→ push → 发 Release。
//
// 用法：
//   npm run ship -- patch "修了 X"
//   npm run ship -- 0.5.0 "主题聚合"
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const run = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { cwd: root, stdio: 'inherit', ...opts })

const want = process.argv[2]
const summary = process.argv[3] || ''
if (!want) {
  console.error('用法：npm run ship -- <x.y.z|patch|minor|major> ["说明"]')
  process.exit(1)
}

// 0) 前置检查：远端与 gh 都得可用，否则推到一半会留个假发版
try {
  run('git', ['remote', 'get-url', 'origin'], { stdio: 'pipe' })
} catch {
  console.error('没有 origin 远端，先 git remote add origin …')
  process.exit(1)
}
try {
  run('gh', ['auth', 'status'], { stdio: 'pipe' })
} catch {
  console.error('gh 未登录，先 gh auth login')
  process.exit(1)
}

// 1) 本地发版（含 commit + tag）
run(process.execPath, [path.join(root, 'scripts', 'release.mjs'), want, summary])

// 2) 推代码与标签
run('git', ['push', 'origin', 'HEAD'])
run('git', ['push', '--tags'])

// 3) 发 Release
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version
run('gh', ['release', 'create', `v${version}`, '--title', `v${version}${summary ? ` ${summary}` : ''}`, '--generate-notes', '--verify-tag'])

console.log(`\n已发布 v${version}：https://github.com/Theicecold/dsh-memo/releases/tag/v${version}`)
