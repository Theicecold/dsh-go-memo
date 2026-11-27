// 把仓库里的钩子装到 proot 内部路径并启用。
// 为什么不能直接用仓库里的：/sdcard 是 FUSE 挂载，chmod +x 不生效，
// git 会提示「hook was ignored because it's not set as executable」。
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const home = process.env.DSH_HOME || path.join(process.env.HOME || '/root', '.dsh')
const dest = path.join(home, 'git-hooks', 'dsh-memo')

fs.mkdirSync(dest, { recursive: true })

for (const name of fs.readdirSync(path.join(root, '.githooks'))) {
  const src = path.join(root, '.githooks', name)
  const out = path.join(dest, name)
  fs.copyFileSync(src, out)
  fs.chmodSync(out, 0o755)
}

execFileSync('git', ['config', 'core.hooksPath', dest], { cwd: root, stdio: 'inherit' })
console.log(`钩子已装到 ${dest} 并启用（core.hooksPath）`)
console.log('可用文件：' + fs.readdirSync(dest).join(', '))
