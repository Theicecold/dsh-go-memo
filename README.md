# 记忆本（dsh-go-memo）

给 dsh-go（Android 版 DeepSeek Harness）用的长期记忆：**轻量、实用、可靠**。

纯文本存储、零 npm 依赖、不调任何外部 API。语义检索用的模型跑在本机（22.9MB，CPU 推理），
**不联网、不需要 API Key**；不装它也能用，只是退回词面检索。

## 三个数

| | 值 |
|---|---|
| 磁盘 | 89 MB（模型 24 + 推理运行时 63 + 数据 1.8） |
| 内存 | 峰值 37.7 MB，空闲 5 分钟自动释放 |
| 速度 | 冷启动 488ms，查询 18ms，建库一次性 30 秒 |

只想省到 26MB？两条路：
- 不装 `onnxruntime` / `tokenizers`（`pip` 那一步跳过）→ 只用词面检索，准确率从 100% 掉到 73%
- 装了但不用：设置里把「语义检索」改成 `off` → 省 37MB 常驻内存，磁盘照旧

一个包全包：工具 + 每轮自动注入 + App 原生面板 + 长按回复「记到记忆本」，
都在 `dsh-go-memo/` 里（面板由包内 `dshGo` 字段声明，不需要额外装第二个包）。

数据全在这个目录里：

```
$DSH_HOME/memo/notes.jsonl      一行一条，人和模型都能直接改（唯一真源）
$DSH_HOME/memo/config.json      全部设置（面板「整理 → 全部设置」），内核每轮现读
$DSH_HOME/memo/INDEX.md         自动生成的目录
$DSH_HOME/memo/embeddings.bin   向量缓存，删了 30 秒重建
$DSH_HOME/memo/cards.jsonl      事件卡，派生数据，可重建
$DSH_HOME/memo/backups/         自动快照，保留最近 10 份
$DSH_HOME/memo/index.sqlite     检索索引，可重建
```

## 已知限制（诚实列出）

| 限制 | 影响 | 现状 |
|---|---|---|
| **源数据会错** | 从聊天记录自动提取的事实可能错（实测两次：把住址记成上学地点、把两个日期记混） | 每条带出处 id + 时间，用户能当场纠正；系统自己发现不了「内容错」 |
| **锁只管本机** | 文件锁是单机的。同一份数据被两台设备同时写会互相覆盖 | 不要在多台设备上共享同一个 `$DSH_HOME` |
| **语义矛盾抓不到** | 「她住在 A 区」vs「她在 A 区上学」余弦只有 0.7，落在噪音区 | 只报「措辞几乎一样」的重复（≥0.90） |
| **事件卡仍可能串味（约 4%，早期约 30%）** | 24M 模型分不清「同一件事」和「同一个人不同事」 | 单卡上限压到 4 条限制传播；换 bge-base 可改善但要 100MB |
| **口语化查询接不住** | 「怎么让它别胡思乱想」这类，正确答案分数反而更低 | 低置信时提示模型自己换措辞重查（实测 92% vs 75%） |

## 设计规矩

1. **点一下永远不会破坏数据**：列表点按只切到详情；作废、彻底删除都要再点一次确认。
2. **命中才注入**：不是每句话都往上下文里塞，捞不到就闭嘴；一轮一次，有字数上限。
3. **软删除优先**：作废只是打标记，随时能恢复；真要抹掉才用「彻底删除」。
4. **不跨面板跳转**：列表/详情是同一个面板的两种状态，避免跳转失败。

## 运行环境

- **dsh-go（Android 版 App）0.2.0 或更新**——原生面板和长按菜单是 App 侧的接口，桌面版 dsh 里不会出现。
- Node 22+（用到内置 `node:sqlite`）。
- 可选：`python3` + `onnxruntime` + `tokenizers`（只有语义检索需要，不装就退回词面检索）。

## 安装

一行装好，不用下载仓库：

```sh
dsh plugin --profile web add dsh-go-memo@0.11.0
```

装完**重启引擎**。

<details>
<summary>从源码装 / 改了代码要调试</summary>

```sh
git clone https://github.com/Theicecold/dsh-go-memo.git
cd dsh-go-memo
dsh plugin --profile web add "$(pwd)/dsh-go-memo"
```

安装脚本会把 `dsh-go-memo` 写进 profile 的 `package.json`；没有自动写的话，手动加进
`~/.dsh/profiles/web/package.json` 的 `dsh.profile.bundles`，然后重启引擎（`lib/` 改动都要重启）。
</details>

### 语义检索（可选，装了更准）

Python 侧车同时需要 `onnxruntime` 和 `tokenizers`，两个都要装：

```sh
pip install onnxruntime tokenizers   # 推理运行时 + 分词器
```

再下载 bge-small-zh-v1.5 量化模型（约 23MB），脚本路径取决于安装方式：

```sh
# 从 npm 安装：在安装该包的 profile 目录（通常是 ~/.dsh/profiles/web）
node node_modules/dsh-go-memo/scripts/fetch-model.mjs

# 从源码安装：在仓库根目录
node scripts/fetch-model.mjs
```

缺少 `onnxruntime` / `tokenizers` 或模型文件时不会报错，但语义检索不可用，
会静默退回词面检索（`semantic: "auto"` 的降级行为）。
想彻底关掉语义检索：设置里把「语义检索」改成 `off`（省 37MB 常驻内存）。

### 导出目录

备份和导出的默认落点是 Android 的 `Download/DSH-Go/`；别的环境会落到 `~/Downloads/DSH-Go/`。
想改：设环境变量 `DSH_MEMO_EXPORT_DIR`。

## 工具

共 15 个工具。

| 层 | 工具 | 用途 |
|---|---|---|
| L0 | `memo_topic`（无参） | 主题目录：每类几条、最近更新 |
| L1 | `memo_topic(topic)` | 该主题按分组整理，每条一行 + id |
| L2 | `memo_get(id)` | 原文 + 标签/别名 + 关系邻居 |
| 基本 | `memo_remember` / `memo_search` / `memo_forget` / `memo_list` / `memo_update` | 写入 / 检索 / 作废 / 目录 / 纠正 |
| 图 | `memo_link` / `memo_neighbors` | 建边（5 种关系）/ 查 1 跳邻居 |
| 整理 | `memo_batch` / `memo_merge` / `memo_conflicts` / `memo_doctor` | 批量清洗 / 合并 / 矛盾检测 / 体检 |
| 自动提取 | `memo_candidates` | 看模型提取出来的候选，确认后才入库 |
| 备份 | `memo_export` | 导出可回灌的备份（带 sha256 校验） |

## 三层渐进披露

```
L0 主题目录（受 injectBudget 限制，默认 520 字）
 └─ L1 某个主题的分组摘要（按需，~700 字）
      └─ L2 单条原文（按需）
```

词面检索路径：命中 ≤2 条直接给原文；命中 ≥3 条只给最相关的两条 + 展开提示，
避免同主题重复条目灌满上下文。语义检索路径则按余弦相关性分档（≥0.62 给原文，
低于 0.62 但在语义门槛以上的只给标题 + id；门槛默认 0.5，可在设置里调）。
两条路径的分档规则不同，别混着理解；注入记录只统计真正写进上下文的那几条。

## 索引与图

- 索引：`$DSH_HOME/memo/index.sqlite`（`node:sqlite` 内置，**可随时删**，重建 119ms/32 条）
- 主题定义：`$DSH_HOME/memo/topics.json`（可手改）
- 关系边：`$DSH_HOME/memo/edges.jsonl`（只存确认过的边）

## 归档提醒

写入只有三个入口（工具 / 面板 / 长按回复），所以「该记的没记」是真实风险。
`archiveEvery`（默认 12 轮）会在每 N 轮用户消息后注入一句提醒，让我检查本轮有没有新的
事实、口径或踩坑需要归档；`0` 关闭。提醒只出现在命中那一轮，不常驻。

## 支持作者

如果这个插件帮你省了时间，可以随意打赏，多少不限，不打赏也完全不影响使用。

- 国内（微信 / 支付宝）：<https://afdian.com/a/zyllovelys>
- 海外：暂未开通。如果你在国外又想支持，可以在 GitHub 提一个 issue 说一声，人多了我再想办法。

第一次打开记忆本面板时会显示一次「支持作者」页（GitHub Star / 爱发电），之后不再自动出现；
它和「反馈 / 评论」入口常驻在 **整理 → 全部设置** 里。反馈默认通过 GitHub Issue 提交（会打开浏览器让你确认，
不会自动上传），也可以复制内容或保存到本机 `feedback.jsonl`。

## 许可证

MIT，见 [LICENSE](LICENSE)。

## 版本

见 [CHANGELOG.md](CHANGELOG.md)。
