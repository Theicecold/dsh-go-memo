# 上架材料与发布清单（dsh-go 插件市场）

> 给 dsh-go 的「适配 DSH Go」区提交用的材料，以及自己发 npm 的步骤。
> 写于 2026-11-29。名字定为 **`@zyllovelys/dsh-memo`**（npm 上 `dsh-memo` / `dsh-memory` 都已被别人占用）。

---

## 0. 先搞清楚机制（结论）

- 市场是**厂商维护的目录**，收录的是 **npm 包**：详情页显示「npm 来源 + 版本 + 更新日期 + 风险等级 + 自动检查结论」。
- 分区：**官方** / **适配 DSH Go** / 全部。我们要进的是「适配 DSH Go」。
- App 内**没有插件投稿入口**；创意工坊的「投稿」只收宠物 / 主题 / 伙伴。
- 所以顺序是：**发 npm → 厂商收录**。GitHub 上发布对市场没有任何自动影响。

---

## 1. 发布前必做（按顺序）

### 1.1 改名（连带三处，必须一起改）

```bash
cd "/sdcard/DSH工作区/插件"

# ① 包名
#    dsh-memo/package.json       name: "@zyllovelys/dsh-memo"，并删掉 "private": true
# ② 插件树条目
#    dsh-memo/cordis.patch.yml   insert 里的 name: "@zyllovelys/dsh-memo"（id 保持 dsh-memo）
# ③ 本机 profile（否则下次重启内核插件加载不到）
cp /root/.dsh/profiles/web/package.json /tmp/profile-package.json.bak
#    dependencies 里的键 "dsh-memo" → "@zyllovelys/dsh-memo"
#    dsh.profile.bundles 数组里的 "dsh-memo" → "@zyllovelys/dsh-memo"

dsh plugin --profile web add "/sdcard/DSH工作区/插件/dsh-memo"
ls -la /root/.dsh/profiles/web/node_modules/@theicecold/   # 应看到 dsh-memo -> 工作区
```

改完**重启内核**确认插件还在、面板还能开。回滚就是把备份的 package.json 拷回去、`pnpm add` 原来的名字。

### 1.2 打包自检

```bash
cd dsh-memo && npm pack --dry-run
```

当前结果：108.6 kB（解包 302.6 kB）、15 个文件，只含 `lib/` + `package.json`。
**不能进包的**：模型（23MB，靠 `scripts/fetch-model.mjs` 下载）、`data/`、任何 jsonl 数据。

### 1.3 打标签发版

```bash
npm run release -- minor "首次公开发布：长期记忆插件"
git push origin master --tags
cd dsh-memo && npm publish --access public
```

`npm publish` 需要本机登录过 npm（`npm login`），这一步得由账号持有人执行。

---

## 2. 给市场的材料

### 2.1 基本字段

| 字段 | 值 |
|---|---|
| 包名 | `@zyllovelys/dsh-memo` |
| 显示名 | 记忆本 / Memory Book |
| 分类 | productivity（`dshGo` 里可加分类标签） |
| 仓库 | https://github.com/Theicecold/dsh-memo |
| 许可 | MIT |
| 最低 App 版本 | dsh-go 0.2.0+（原生面板与消息菜单依赖 App 侧 `dshGo` 桥接） |
| 最低 DSH | `engines.dsh: >=0.2.0` |
| 依赖 | 无 npm 依赖；语义检索可选 `python3` + `onnxruntime` + 23MB 本地模型 |

### 2.2 一句话（中文）

> 给 dsh-go 的本地长期记忆：手写记忆本 + 分池检索 + 取代机制 + 事件卡 + 本地语义召回，全部落在纯文本文件里，不联网、不需要 API Key。

### 2.3 One-liner (English)

> A local-first long-term memory for dsh-go: a human-curated memory book with fact/event pooling, supersede history, event cards, and on-device semantic recall — plain text files, no network, no API key.

### 2.4 长描述（中文）

记忆本把「记住」做成一本可以随时翻、随时改的账，而不是把对话整个塞回上下文。

- **写入只有三个入口**：模型主动调 `memo_remember`、面板「记一条」、长按回复「记到记忆本」。不会偷抓每条消息。
- **分池**：工程口径（fact）和生活流水（event）分开检索，避免生活话题把工程结论挤掉；来源标签可配置（`eventSources`），默认只认平台名。
- **取代而不是删除**：`memo_update` 保留旧版本、检索只返回新的，历史随时能查。
- **三层披露**：先给主题目录，再给分组摘要，最后才是单条原文；命中才注入，一轮一次，有字数上限。
- **每条带出处**：注入的记忆后面跟着 `〔id｜记录月份〕`，用户能当场指出哪条错了。
- **事件卡**：把「一件事被拆成几条流水」重新合成一张卡，零模型、可重建。
- **语义检索在本机**：bge-small-zh 量化模型 + onnxruntime，512 维向量；不装就退回词面检索，不会崩。
- **15 个工具 + App 原生面板**：浏览、搜索、整理、回收站、自动提取候选，都能在手机上点。

和市面上另外两个记忆插件的区别：那两个走「索引官方会话记录」的路子，索引的是对话本身；记忆本存的是**经过人和模型确认过的事实**，带取代链和分池，检索精度靠结构而不是靠更大的向量模型。

### 2.5 风险自评（供审核参考）

| 能力 | 说明 | 我的标注 |
|---|---|---|
| 读写本机文件 | 只读写 `$DSH_HOME/memo/`；导出默认落 `Download/DSH-Go/`，可用 `DSH_MEMO_EXPORT_DIR` 改 | 中 |
| 注入上下文 | 每轮最多 4 条、520 字符，命中才注入 | 低 |
| 起子进程 | 仅在启用语义检索时启动 `python3 py/embed_service.py`，空闲 5 分钟自动退出 | 中 |
| 联网 | 默认不联网。只有 `extract: api` 且用户自己填了 API Key 才会外发 | 低（默认关） |
| 执行命令 | 无 | 低 |
| 安装脚本 | 无 postinstall | 低 |

### 2.6 截图清单（上架用，建议 4 张）

1. 面板「记忆」列表（标题 + 统计行 + 筛选器）
2. 单条详情（原文 + 标签 + 出处 + 作废/恢复按钮）
3. 整理页（分类管理 / 语义索引 / 待归档）
4. 设置页（12 项配置，展示 `自动提取 = 宿主模型`）

---

## 3. 提交给厂商时怎么说

> 「记忆本（@zyllovelys/dsh-memo）是为 dsh-go 写的本地记忆插件，MIT，无 npm 依赖，默认不联网。
> 用到了 App 的原生面板（`session.tab` / `chat.panel` / `features` 三处）和消息菜单，最低 App 版本 0.2.0。
> 仓库 README 里有安装与降级说明；语义检索是可选项，不装 `onnxruntime` 也能用。
> 想要的信息（风险能力、截图、双语介绍）都在 docs/MARKET-SUBMISSION.md。」

---

## 4. 还没做的

- [ ] 改名 + 重新链接 profile（1.1），需要重启内核验证
- [ ] `npm login` 后 `npm publish --access public`
- [ ] 打 tag、写 Release notes
- [ ] 拍 4 张截图
- [ ] 把仓库描述改成市场里那句一句话