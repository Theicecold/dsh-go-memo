# 发布到 GitHub

本机已实测：`git ls-remote https://github.com/…` 与 `api.github.com` 都能通，`git` 可用（2.43.0），
**`gh` 没装**（也不需要——用 git 就够）。

## 一次性准备

1. 在 GitHub 上建一个**空仓库**（不要勾 README / .gitignore，避免首推冲突）。
2. 生成一个 Personal Access Token（Fine-grained 或 classic 都行，勾 `repo` 权限即可）。
3. 加远端并推：

```bash
cd "/sdcard/DSH工作区/插件"
git remote add origin https://github.com/<你的用户名>/dsh-memo.git
git push -u origin master
git push --tags
```

推的时候用户名填 GitHub 用户名，密码位置填 **token**（不是登录密码）。

想免掉每次输 token：

```bash
git config credential.helper store      # 明文存到 ~/.git-credentials（手机上慎用）
```

## 建议的仓库设置

- 仓库名：`dsh-memo`
- 描述：给 dsh-go 手机端用的长期记忆（纯文本、零依赖、可解释）
- **私有仓库更稳**：`data/` 已在 `.gitignore` 里，但 `notes.jsonl` 之类的私人内容不要提交；
  如果哪天要提交样例，先脱敏。

## 本地护栏（替代分支保护）

免费私有仓不支持分支保护，所以用 git 钩子替代：`.githooks/pre-push` 在每次推送前跑测试，失败就拦住。

装法：

```bash
npm run hooks:install
```

**注意**：不能直接把 `core.hooksPath` 指向仓库里的 `.githooks/`——手机存储是 FUSE 挂载，
`chmod +x` 不生效，git 会提示 `hook was ignored because it's not set as executable`。
所以安装脚本会把钩子复制到 `$DSH_HOME/git-hooks/dsh-memo/`（proot 内部，支持执行位）再启用。

## 每次发版

```bash
npm run release -- patch "修了 X"
git push && git push --tags
```

`scripts/release.mjs` 会一次做三件事：改三个 `package.json` 的版本 → 往 `CHANGELOG.md` 顶部插一段 → 提交 + 打 `vX.Y.Z` 标签。

## 别人怎么装

```bash
git clone https://github.com/<你>/dsh-memo.git /sdcard/DSH工作区/插件
cd /sdcard/DSH工作区/插件
dsh plugin --profile web add "$(pwd)/dsh-memo"
dsh plugin --profile web add "$(pwd)/local-memo"
```

然后把 `dsh-memo`、`local-memo` 加进 `~/.dsh/profiles/web/package.json` 的
`dsh.profile.bundles`，重启引擎。

## 可见性与脱敏（2026-11-29 复核）

- 仓库当前是 **private**（`gh repo view --json isPrivate` 返回 true；匿名访问 `api.github.com/repos/…` 返回 404）。
- 已推送的历史里**没有**任何私人称呼或真实地名；要留意的是「以后新提交的内容」。
- 发布前脱敏口径：
  - 代码里不写任何具体人名：来源标签读 `config.json` 的 `eventSources`（默认只有平台名「微信」）。
  - 注释、文档、测试夹具里的人名地名一律用虚构示例（阿青 / 云州市青山区·白鹭区）。
  - 本机的敏感词名单在 `$DSH_HOME/git-hooks/dsh-memo/deny.txt`，**不进仓库**。
- `.githooks/pre-push` 现在两道闸：敏感词 → 测试。命中就拦住推送（实测可拦）。
  改了钩子记得 `npm run hooks:install` 重新装到 `$DSH_HOME/git-hooks/dsh-memo/`。
- `HANDOFF.md`（内部交接文档）已进 `.gitignore`。

## 还没做的

- CI（GitHub Actions）：现在测试是本地 `npm test`；要 CI 得先确认 Actions 上也能跑
  `node:sqlite`（Node 22+ 才有，工作流要指定 node-version: 24）。
- npm 发布：包是私有的本地插件（`private: true`），暂不发 npm。