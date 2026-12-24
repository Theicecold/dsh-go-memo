// 发版工具：默认只做本地 release（改版本+CHANGELOG+commit+tag），不会自动 push 或发布。
//
// 用法：
//   npm run ship -- patch "修了 X" --confirm                    # 仅本地 release
//   npm run ship -- patch "修了 X" --confirm --push             # 额外 push（+ GitHub Release）
//   npm run ship -- patch "修了 X" --confirm --push --npm-publish  # 再走 npm 预检与发布
//
// 安全约定：
//   · 必须带 --confirm（版本号只在明确要求时才动）；
//   · 默认不 push、不 publish，必须显式加 --push / --npm-publish；
//   · --npm-publish 会先检查：工作区干净、npm 已登录 npmjs、目标版本未被占用、npm pack 预检通过，
//     任一不满足就在改版本/打标签之前中止。
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkgDir = path.join(root, 'dsh-go-memo')
const run = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { cwd: root, stdio: 'inherit', ...opts })
const NPM_REGISTRY = 'https://registry.npmjs.org/'

const want = process.argv[2]
const summary = process.argv[3] || ''
const force = process.argv.includes('--force')
const confirmed = process.argv.includes('--confirm')
const shouldPush = process.argv.includes('--push')
const shouldPublishNpm = process.argv.includes('--npm-publish')

// 发版必须由用户明确要求：没带 --confirm 一律拒绝。
if (!confirmed) {
  console.error('\n拒绝发版：版本号只在你明确要求时才动。')
  console.error('要发版请带 --confirm（我会先取得你的同意）：')
  console.error('  npm run ship -- patch "说明" --confirm')
  console.error('本工具默认只做本地 release，不自动 push、不自动发布 npm。')
  process.exit(1)
}
if (!want) {
  console.error('用法：npm run ship -- <x.y.z|patch|minor|major> ["说明"] [--confirm] [--push] [--npm-publish]')
  process.exit(1)
}
if (shouldPublishNpm && !shouldPush) {
  console.error('拒绝：--npm-publish 需要同时带 --push，保证 npm 上的版本都有对应的远端提交与标签。')
  process.exit(1)
}

function currentVersion() {
  return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version
}

function nextVersion(input) {
  const cur = currentVersion()
  if (/^\d+\.\d+\.\d+$/.test(input)) return input
  const [maj, min, pat] = cur.split('.').map(Number)
  if (input === 'major') return `${maj + 1}.0.0`
  if (input === 'minor') return `${maj}.${min + 1}.0`
  if (input === 'patch') return `${maj}.${min}.${pat + 1}`
  throw new Error(`版本号只接受 x.y.z 或 patch/minor/major，收到：${input}`)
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

function assertCleanWorktree() {
  const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: root }).toString().trim()
  if (dirty) {
    console.error('\n拒绝发布 npm：工作区有未提交改动，先把它们提交/清理掉，避免把未提交内容打进包。')
    console.error(dirty.split('\n').slice(0, 10).join('\n'))
    process.exit(1)
  }
}

/** npm 预检：已登录 npmjs、目标版本未被占用、npm pack 能找到 LICENSE。 */
function npmPreflight(version) {
  try {
    const who = execFileSync('npm', ['whoami', '--registry', NPM_REGISTRY], { cwd: pkgDir, stdio: 'pipe' })
      .toString()
      .trim()
    console.log(`npm 登录正常：${who}（${NPM_REGISTRY}）`)
  } catch {
    console.error(`\n拒绝发布 npm：未登录 ${NPM_REGISTRY}（本机默认 registry 可能是镜像）。`)
    console.error('先执行：npm login --registry=https://registry.npmjs.org/')
    process.exit(1)
  }

  let occupied = ''
  try {
    occupied = execFileSync('npm', ['view', `dsh-go-memo@${version}`, 'version', '--registry', NPM_REGISTRY], {
      cwd: pkgDir,
      stdio: 'pipe',
    })
      .toString()
      .trim()
  } catch {
    occupied = '' // npm view 对不存在的版本返回非 0，属预期
  }
  if (occupied) {
    console.error(`\n拒绝发布 npm：dsh-go-memo@${version} 已存在于 npm，版本号不能复用。`)
    process.exit(1)
  }
  console.log(`npm 版本检查通过：dsh-go-memo@${version} 尚未占用`)

  const pack = spawnSync('npm', ['pack', '--dry-run'], { cwd: pkgDir, encoding: 'utf8' })
  const packText = `${pack.stdout || ''}\n${pack.stderr || ''}`
  if (pack.status !== 0) {
    console.error('\n拒绝发布 npm：npm pack --dry-run 失败。\n' + packText)
    process.exit(1)
  }
  if (!/LICENSE/.test(packText)) {
    console.error('\n拒绝发布 npm：npm pack --dry-run 的输出里没有 LICENSE，包不完整。')
    process.exit(1)
  }
  console.log('npm pack 预检通过：包内含 LICENSE')
}

const version = nextVersion(want)

// 0) 前置检查尽量都放在改版本/打标签之前，避免留下一个「本地已打 tag 但发布失败」的半成品。
if (shouldPush) {
  try {
    execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: root, stdio: 'pipe' })
  } catch {
    console.error('没有 origin 远端，先 git remote add origin …')
    process.exit(1)
  }
  try {
    execFileSync('gh', ['auth', 'status'], { cwd: root, stdio: 'pipe' })
  } catch {
    console.error('gh 未登录，先 gh auth login')
    process.exit(1)
  }
}
if (shouldPublishNpm) {
  assertCleanWorktree()
  npmPreflight(version)
}

assertReleaseWorthy()

// 1) 本地发版（含 commit + tag）；release.mjs 只 add 明确的发布文件
run(process.execPath, [path.join(root, 'scripts', 'release.mjs'), want, summary])

// 2) 只有显式带 --push 才推送
function pushWithRetry(args, label) {
  for (let i = 1; i <= 3; i += 1) {
    try {
      run('git', args)
      return
    } catch {
      console.warn(`\n${label} 第 ${i} 次失败（网络抖动？），重试…`)
      if (i === 3) throw new Error(`${label} 连续 3 次失败，本地 commit 与 tag 已保留，稍后手动 git push 即可`)
    }
  }
}

/** 从 CHANGELOG 里抠出某一版的段落（到下一个二级标题为止）。 */
function sectionOf(ver) {
  try {
    const text = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8')
    const start = text.indexOf(`## v${ver}`)
    if (start < 0) return ''
    const rest = text.slice(start)
    const next = rest.indexOf('\n## ', 1)
    return (next < 0 ? rest : rest.slice(0, next)).trim()
  } catch {
    return ''
  }
}

if (shouldPush) {
  pushWithRetry(['push', 'origin', 'HEAD'], '推送代码')
  pushWithRetry(['push', '--tags'], '推送标签')

  // 3) 只有 minor / major 才发 Release；patch 只留 tag 与 CHANGELOG。
  const patchLevel = Number(version.split('.')[2]) > 0
  if (patchLevel) {
    console.log(`\nv${version} 是补丁级：已打 tag、写入 CHANGELOG，未在 Releases 页发布（只留 minor/major 当版本）。`)
  } else {
    const notes = sectionOf(version)
    const title = `v${version}${summary ? ` ${summary}` : ''}`
    if (notes) {
      const notesFile = path.join(root, '.git', 'release-notes.md') // 放 .git 里，不会被 git add 捡走
      fs.writeFileSync(notesFile, `${notes}\n`)
      run('gh', ['release', 'create', `v${version}`, '--title', title, '--notes-file', notesFile, '--verify-tag'])
    } else {
      run('gh', ['release', 'create', `v${version}`, '--title', title, '--generate-notes', '--verify-tag'])
    }
    console.log(`\n已发布 v${version}：https://github.com/Theicecold/dsh-go-memo/releases/tag/v${version}`)
  }

  // 4) 只有显式带 --npm-publish 才发布 npm（预检已在上方完成）
  if (shouldPublishNpm) {
    run('npm', ['publish', '--access', 'public', '--registry', NPM_REGISTRY], { cwd: pkgDir })
    console.log(`\n已发布到 npm：dsh-go-memo@${version}`)
  } else {
    console.log(`\n未发布 npm。要发的话先确认登录与版本未被占用：`)
    console.log(`  cd dsh-go-memo && npm publish --access public --registry ${NPM_REGISTRY}`)
  }
} else {
  console.log(`\n已发版 v${version}（仅本地 commit + tag，未 push、未发布）。`)
  console.log('下一步（按需手动执行）：')
  console.log('  git push origin master && git push origin v' + version)
  console.log(`  cd dsh-go-memo && npm publish --access public --registry ${NPM_REGISTRY}`)
}
