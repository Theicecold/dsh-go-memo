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
const force = process.argv.includes('--force')
const confirmed = process.argv.includes('--confirm')

// 发版必须由用户明确要求：没带 --confirm 一律拒绝。
// 规则来源：YG 2026-11-27「我让你发版本你才发」。
if (!confirmed) {
  console.error('\n拒绝发版：版本号只在你明确要求时才动。')
  console.error('要发版请带 --confirm（我会先取得你的同意）：')
  console.error('  npm run ship -- patch "说明" --confirm')
  console.error('不打算发版就直接：git add -A && git commit -m "…" && git push')
  process.exit(1)
}

/** 护栏：自上个标签以来只改了文档/CI 的话，不该占一个版本号（直接 commit + push 即可）。 */
function assertReleaseWorthy() {
  if (force) return
  let lastTag = ''
  try {
    lastTag = execFileSync('git', ['describe', '--tags', '--abbrev=0'], { cwd: root }).toString().trim()
  } catch {
    return // 还没有标签，第一次发版放行
  }
  // 已提交的改动 + 工作区里还没提交的改动都算（否则「刚改完代码就发版」会被误拦）
  const committed = execFileSync('git', ['diff', '--name-only', `${lastTag}..HEAD`], { cwd: root })
    .toString()
    .split('\n')
    .filter(Boolean)
  const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: root })
    .toString()
    .split('\n')
    .filter(Boolean)
    .map((l) => l.slice(3).trim())
  const files = [...new Set([...committed, ...dirty])]
  const meaningful = files.filter((f) => !/^(\.github\/|docs\/|.*\.md$)/.test(f))
  if (meaningful.length === 0) {
    console.error(`\n拒绝发版：自 ${lastTag} 以来只改了文档/CI（${files.length} 个文件），没有可感知的变化。`)
    console.error('直接 commit + push 就好；真要发版加 --force。')
    process.exit(1)
  }
  console.log(`自 ${lastTag} 以来的实质改动：${meaningful.length} 个文件`)
}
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

assertReleaseWorthy()

// 1) 本地发版（含 commit + tag）
run(process.execPath, [path.join(root, 'scripts', 'release.mjs'), want, summary])

// 2) 推代码与标签（手机网络到 GitHub 经常抖，失败自动重试 3 次）
function pushWithRetry(args, label) {
  for (let i = 1; i <= 3; i += 1) {
    try {
      run('git', args)
      return
    } catch {
      console.warn(`
${label} 第 ${i} 次失败（网络抖动？），重试…`)
      if (i === 3) throw new Error(`${label} 连续 3 次失败，本地 commit 与 tag 已保留，稍后手动 git push 即可`)
    }
  }
}
pushWithRetry(['push', 'origin', 'HEAD'], '推送代码')
pushWithRetry(['push', '--tags'], '推送标签')

/** 从 CHANGELOG 里抠出某一版的段落（到下一个二级标题为止）。 */
function sectionOf(version) {
  try {
    const text = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8')
    const start = text.indexOf(`## v${version}`)
    if (start < 0) return ''
    const rest = text.slice(start)
    const next = rest.indexOf('\n## ', 1)
    return (next < 0 ? rest : rest.slice(0, next)).trim()
  } catch {
    return ''
  }
}

// 3) 只有 minor / major 才发 Release；patch 只留 tag 与 CHANGELOG。
//    理由：Releases 页是"版本"的门面，补丁级修复混进去就成了噪音。
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version
const patchLevel = Number(version.split('.')[2]) > 0
if (patchLevel) {
  console.log(`\nv${version} 是补丁级：已打 tag、写入 CHANGELOG，未在 Releases 页发布（只留 minor/major 当版本）。`)
} else {
  // Release 正文取 CHANGELOG 里这一版的段落：--generate-notes 只会列 commit 标题，
  // 而「修了什么、为什么修」写在 CHANGELOG 才是给人看的版本记录。
  const notes = sectionOf(version)
  const title = `v${version}${summary ? ` ${summary}` : ''}`
  if (notes) {
    const notesFile = path.join(root, '.git', 'release-notes.md') // 放 .git 里，不会被 git add 捡走
    fs.writeFileSync(notesFile, `${notes}\n`)
    run('gh', ['release', 'create', `v${version}`, '--title', title, '--notes-file', notesFile, '--verify-tag'])
  } else {
    run('gh', ['release', 'create', `v${version}`, '--title', title, '--generate-notes', '--verify-tag'])
  }
  console.log(`\n已发布 v${version}：https://github.com/Theicecold/dsh-memo/releases/tag/v${version}`)
}
