// 一条命令发版：改三个 package.json 的版本 → 往 CHANGELOG 顶部插一段 → 提交 → 打 tag。
//
// 用法：
//   node scripts/release.mjs 0.4.1 "一句话说明这次改了什么"
//   node scripts/release.mjs patch "修了 X"      # patch / minor / major 自动递增
//
// 只做本地动作；要推到 GitHub 再 `git push && git push --tags`（见 docs/PUBLISHING.md）。
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// local-memo 是早年的目录名，2026-11 已经并进 dsh-go-memo 并删掉了。
// 路径写死会让「目录不存在」变成发版中断（ENOENT），所以按存在性过滤。
const targets = ['package.json', 'dsh-go-memo/package.json', 'local-memo/package.json'].filter((f) =>
  fs.existsSync(path.join(root, f)),
)

function readVersion() {
  return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version
}

function nextVersion(want) {
  const cur = readVersion()
  if (/^\d+\.\d+\.\d+$/.test(want)) return want
  const [maj, min, pat] = cur.split('.').map(Number)
  if (want === 'major') return `${maj + 1}.0.0`
  if (want === 'minor') return `${maj}.${min + 1}.0`
  if (want === 'patch') return `${maj}.${min}.${pat + 1}`
  throw new Error(`版本号只接受 x.y.z 或 patch/minor/major，收到：${want}`)
}

const want = process.argv[2]
const summary = process.argv[3] || ''
if (!want) {
  console.error('用法：node scripts/release.mjs <x.y.z|patch|minor|major> ["说明"]')
  process.exit(1)
}

const version = nextVersion(want)
const date = new Date().toISOString().slice(0, 10)

// 1) 三个包的版本
for (const rel of targets) {
  const file = path.join(root, rel)
  const json = JSON.parse(fs.readFileSync(file, 'utf8'))
  json.version = version
  fs.writeFileSync(file, JSON.stringify(json, null, 2) + '\n')
}

// 2) CHANGELOG 顶部插入
const changelogFile = path.join(root, 'CHANGELOG.md')
const changelog = fs.readFileSync(changelogFile, 'utf8')
const entry = `## v${version} — ${date}\n\n${summary ? `- ${summary}\n\n` : ''}`
const body = changelog.startsWith('# 更新日志\n')
  ? `# 更新日志\n\n${entry}${changelog.slice('# 更新日志\n'.length).replace(/^\n+/, '')}`
  : `# 更新日志\n\n${entry}${changelog}`
fs.writeFileSync(changelogFile, body)

// 2.5) README 里写死的安装版本号跟着版本走。
//      不跟的话忘改一次，按 README 装的人就装到旧版，而且没人会发现。
const readmeFile = path.join(root, 'README.md')
if (fs.existsSync(readmeFile)) {
  const readme = fs.readFileSync(readmeFile, 'utf8')
  const synced = readme.replace(/dsh-go-memo@\d+\.\d+\.\d+/g, `dsh-go-memo@${version}`)
  if (synced !== readme) {
    fs.writeFileSync(readmeFile, synced)
    const n = (readme.match(/dsh-go-memo@\d+\.\d+\.\d+/g) || []).length
    console.log(`README 安装命令已同步：${n} 处 → @${version}`)
  }
}

// 3) 提交与打标签
const run = (...args) => execFileSync('git', args, { cwd: root, stdio: 'inherit' })
run('add', '-A')
run('commit', '-m', `v${version}${summary ? `：${summary}` : ''}`)
run('tag', '-a', `v${version}`, '-m', `v${version}`)

console.log(`\n已发版 v${version}（本地）。推到远端：git push && git push --tags`)