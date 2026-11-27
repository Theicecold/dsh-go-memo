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

`memo_remember` `memo_search` `memo_forget` `memo_list`

## 版本

见 [CHANGELOG.md](CHANGELOG.md)。
