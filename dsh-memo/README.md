# 记忆本（dsh-memo）

一个刻意做小的长期记忆插件。它不聪明，但它听话、透明、可改。

## 它干什么

| 你做什么 | 它做什么 |
|---|---|
| 说「记住：以后插件都按这个口径」 | 往本子里写一行 |
| 问「我以前说过什么」 | 按词面从本子里捞，把命中的几条递给我 |
| 什么都不做 | 它什么都不塞。**命中才注入，每轮一次，上限 520 字** |

## 它故意不做什么

- 不自动抄录你每一句话（那是把上下文变成垃圾场的最快方式）
- 不建知识图谱、不算向量、不调模型（所以不需要 API Key，也不联网）
- 不删东西：`memo_forget` 只是打标记，原文一直在

## 文件在哪

```
$DSH_HOME/memo/
  notes.jsonl   一行一条记忆，唯一真源，手改也认
  INDEX.md      自动生成的目录，给人看
```

手机上就是 `/root/.dsh/memo/`。拷走这个目录就是备份，换设备就是迁移。

## 工具

| 工具 | 用途 |
|---|---|
| `memo_remember` | 记一条（text 必填，tags 可选） |
| `memo_search` | 按关键词查（query 必填，limit 默认 5） |
| `memo_forget` | 作废一条（id 必填，`restore: true` 可恢复） |
| `memo_list` | 看目录和最近几条 |

## 文件

```
lib/index.js   钩子与主流程（session/event、system-prompt/assemble、初始化）
lib/store.js   存取、分词、检索、目录重建
lib/config.js  三层配置合并与校验
lib/tools.js   四个工具
```

## 设置界面

设置界面在**原生插件** `local-memo` 里（App 内「记忆本设置」面板），不在本插件里。两边共用同一份
`config.json`，本插件每轮现读它，所以面板一保存就生效，不用重启。

字段：`enabled` `autoInject` `recallLimit` `injectBudget` `minQueryChars` `expireDays`。
高级用户也可以在 profile 的 `cordis.patch.yml` 里按 id 覆盖（yaml 是默认值，`config.json` 优先）。

## 实现只有两个扩展点

- `ctx.on('session/event')` 记住本轮用户说了什么
- `ctx.on('system-prompt/assemble')` 组装提示词时注入命中的记忆

工具走 `ctx.tools.register`，与官方工具插件同一套写法。零依赖、纯 ESM。