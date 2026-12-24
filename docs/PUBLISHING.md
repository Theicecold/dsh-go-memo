# 发布到 GitHub 与 npm

> 2026-12-24 核对：仓库 <https://github.com/Theicecold/dsh-go-memo> 为 **public**，默认分支 `master`；
> npm 包名 `dsh-go-memo`，已发布 `0.12.0`。本机 `git` 与 `gh` 都可用，`gh` 已登录 Theicecold。

## 两个 package.json

- 根 `package.json`：工作区脚本与版本源，不发布。
- `dsh-go-memo/package.json`：实际 npm 发布包（包名 `dsh-go-memo`）；
  `dsh-go-memo/LICENSE`（与根 LICENSE 相同）随包发布，npm 会自动包含包根的 LICENSE。

## 本地护栏（建议始终安装）

`.githooks/pre-push` 在推送前做两道检查：敏感词名单 → 完整 `npm test`，任一失败就拦下推送。
仓库现在是 public，也可以启用 GitHub 分支保护；本地钩子仍是误推前的第一道防线。

安装：

```bash
npm run hooks:install
```

注意：不能直接把 `core.hooksPath` 指向仓库里的 `.githooks/` —— 手机存储是 FUSE 挂载，
`chmod +x` 不生效。安装脚本会把钩子复制到 `$DSH_HOME/git-hooks/dsh-memo/` 再启用。

## 每次发版（推荐顺序）

前置：工作区只包含本次要发的改动；用 `--npm-publish` 时脚本会强制要求工作区干净，
避免把未提交内容打进 npm 包。
`scripts/release.mjs` 现在也会在开始时检查 `git status --porcelain`：有未提交/未跟踪文件就直接拒绝发版，
所以请先把功能改动和新增测试 commit，再执行 release。

1. 本地改版本 + 写 CHANGELOG + commit + tag（不 push、不 publish）：

```bash
npm run release -- patch "修了 X"
```

`scripts/release.mjs` 会：

- 同步更新两个 `package.json` 的版本；
- 把 `docs/market-entry/dsh-go-memo.json` 的 `version` 一起改掉；
- 往 `CHANGELOG.md` 顶部插一段；
- 同步 `README.md` 里的 `dsh-go-memo@x.y.z` 安装命令；
- 只 `git add` 明确列出的发布/记录文件（两个 package.json、CHANGELOG、根 README、
  包 README、market entry、根 LICENSE 与包 LICENSE，按实际存在过滤），
  **不再用 `git add -A`**，未跟踪文件不会被带上；
- 提交并打本地 annotated tag `vX.Y.Z`。

2. 检查包内容（必须包含 `LICENSE`，不能包含模型、`data/`、jsonl 数据）：

```bash
cd dsh-go-memo && npm pack --dry-run
```

3. 推送代码与标签：

```bash
git push origin master
git push origin vX.Y.Z        # 或 git push --tags
```

4. GitHub Release（只给 minor / major 发；patch 只留 tag 与 CHANGELOG）：

```bash
gh release create vX.Y.Z --title "vX.Y.Z …" --notes-file <说明文件>
```

5. 发布 npm（先查登录与版本未被占用，再 publish 包目录）：

```bash
npm whoami --registry https://registry.npmjs.org/
# 应报 404 / 无输出（版本未被占用）
npm view dsh-go-memo@X.Y.Z version --registry https://registry.npmjs.org/
cd dsh-go-memo
npm publish --access public --registry https://registry.npmjs.org/
```

本机默认 registry 是镜像（npmmirror），登录、查询、发布都要显式指向 npmjs；
`dsh-go-memo/package.json` 的 `publishConfig.registry` 也已指向 npmjs。

6. 把 `docs/market-entry/dsh-go-memo.json` 提交到市场仓库（版本已由 release.mjs 同步）。

### 可选一条龙 `scripts/ship.mjs`

默认只做本地 release（必须带 `--confirm`），**不会自动 push、不会自动发布**：

```bash
npm run ship -- patch "说明" --confirm
npm run ship -- patch "说明" --confirm --push
npm run ship -- patch "说明" --confirm --push --npm-publish
```

- 加 `--push`：推送代码与标签，minor / major 额外创建 GitHub Release；
- 加 `--npm-publish`：先检查工作区干净、npm 已登录 npmjs、目标版本未被占用、`npm pack` 预检，
  任一不满足会在改版本/打标签前中止；通过后从 `dsh-go-memo/` 目录 publish。需要同时带 `--push`。

## 别人怎么装

npm 安装：

```bash
dsh plugin --profile web add dsh-go-memo@X.Y.Z
# 或跟随最新版：dsh plugin --profile web add dsh-go-memo
```

源码安装：

```bash
git clone https://github.com/Theicecold/dsh-go-memo.git
cd dsh-go-memo
dsh plugin --profile web add "$(pwd)/dsh-go-memo"
```

装完**重启引擎**。语义检索可选，Python 侧车同时需要 `onnxruntime` 和 `tokenizers`：

```bash
pip install onnxruntime tokenizers
# 从 npm 安装：在安装该包的 profile 目录（通常是 ~/.dsh/profiles/web）
node node_modules/dsh-go-memo/scripts/fetch-model.mjs
# 从源码安装：在仓库根目录
node scripts/fetch-model.mjs
```

缺依赖或模型文件时不会报错，会静默退回词面检索。

## 可见性与脱敏（2026-12-24 复核）

- 仓库现在是 **public**；已发布的 npm 包也是公开的。
- **已推送的 git 历史可能仍包含脱敏前的内容**（早期提交里的文档、注释与测试夹具中的个人细节）。
  本次只修改当前工作区文件，**没有重写 git 历史**；如需彻底清理，需另行决定并执行历史重写
  （例如 `git filter-repo`，通知协作者重新克隆；若曾暴露密钥/凭据还要轮换）。
- 当前口径：代码、文档、测试夹具里的人名、地名、日期、金额、学校等一律用虚构示例；
  来源标签只保留平台名（如「微信」）。
- 本机的敏感词名单在 `$DSH_HOME/git-hooks/dsh-memo/deny.txt`，不进仓库。
- `HANDOFF.md` 是内部交接文档，已进 `.gitignore`，不要提交。
