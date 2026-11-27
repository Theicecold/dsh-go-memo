# 记忆本（dsh-memo）

给 dsh-go（Android 版 DeepSeek Harness）用的长期记忆：纯文本、零依赖、不调模型、不要 API Key。

一个仓库两个包：

| 目录 | 包名 | 干什么 |
|---|---|---|
| `dsh-memo/` | `dsh-memo` | **内核**：四个工具（记/查/忘/列）+ 每轮自动注入 |
| `local-memo/` | `local-memo` | **原生界面**：App 内的「记忆本设置」「记忆本」面板 + 长按回复「记到记忆本」 |

两边共用同一本账：

```
$DSH_HOME/memo/notes.jsonl   一行一条，人和模型都能直接改
$DSH_HOME/memo/config.json   设置面板写的那份，内核每轮现读
$DSH_HOME/memo/INDEX.md      自动生成的目录
```

## 设计规矩

1. **点一下永远不会破坏数据**：列表点按只切到详情；作废、彻底删除都要再点一次确认。
2. **命中才注入**：不是每句话都往上下文里塞，捞不到就闭嘴；一轮一次，有字数上限。
3. **软删除优先**：作废只是打标记，随时能恢复；真要抹掉才用「彻底删除」。
4. **不跨面板跳转**：列表/详情是同一个面板的两种状态，避免跳转失败。

## 安装

```sh
dsh plugin --profile web add "$(pwd)/dsh-memo"
dsh plugin --profile web add "$(pwd)/local-memo"
```

装完把两个包名加进 `~/.dsh/profiles/web/package.json` 的 `dsh.profile.bundles`，
然后重启引擎（`lib/` 改动都要重启；只改清单不用）。

## 工具

| 层 | 工具 | 用途 |
|---|---|---|
| L0 | `memo_topic`（无参） | 主题目录：每类几条、最近更新 |
| L1 | `memo_topic(topic)` | 该主题按分组整理，每条一行 + id |
| L2 | `memo_get(id)` | 原文 + 标签/别名 + 关系邻居 |
| — | `memo_search` / `memo_remember` / `memo_forget` / `memo_list` | 词面检索 / 写入 / 作废 / 目录 |
| 图 | `memo_link` / `memo_neighbors` | 建边（5 种关系）/ 查 1 跳邻居 |

## 三层渐进披露

```
L0 主题目录（每轮注入 ~260 字上限）
 └─ L1 某个主题的分组摘要（按需，~700 字）
      └─ L2 单条原文（按需）
```

命中 ≤2 条直接给原文；命中 ≥3 条只给「主题分布 + 前两条 + 展开提示」，避免同主题重复条目灌满上下文。

## 索引与图

- 索引：`$DSH_HOME/memo/index.sqlite`（`node:sqlite` 内置，**可随时删**，重建 119ms/32 条）
- 主题定义：`$DSH_HOME/memo/topics.json`（可手改）
- 关系边：`$DSH_HOME/memo/edges.jsonl`（只存确认过的边）

## 归档提醒

写入只有三个入口（工具 / 面板 / 长按回复），所以「该记的没记」是真实风险。
`archiveEvery`（默认 12 轮）会在每 N 轮用户消息后注入一句提醒，让我检查本轮有没有新的
事实、口径或踩坑需要归档；`0` 关闭。提醒只出现在命中那一轮，不常驻。

## 版本

见 [CHANGELOG.md](CHANGELOG.md)。
