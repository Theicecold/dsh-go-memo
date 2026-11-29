# 记忆本（dsh-go-memo）

给 **dsh-go**（Android 版 DeepSeek Harness）用的本地长期记忆：手写记忆本 + 分池检索 + 取代机制
+ 事件卡 + 本机语义召回。数据全是纯文本，默认不联网、不需要 API Key。

- 15 个工具 + 每轮自动注入 + App 原生面板（列表 / 搜索 / 整理 / 回收站）
- 写入只有三个入口：模型调 `memo_remember`、面板「记一条」、长按回复「记到记忆本」
- 每条注入都带出处 `〔id｜记录月份〕`，看到错的可以当场纠正
- 语义检索可选：装了本地模型就更准，不装自动退回词面检索（不会崩）

完整说明与技术复盘见仓库：<https://github.com/Theicecold/dsh-go-memo>

## 安装

**方式一：从 npm 装（推荐）**

```sh
dsh plugin --profile web add dsh-go-memo
```

**方式二：从仓库装（要改代码时用这个）**

```sh
git clone https://github.com/Theicecold/dsh-go-memo.git
cd dsh-go-memo
dsh plugin --profile web add "$(pwd)/dsh-go-memo"
```

装完会写进 profile 的 `package.json`；没自动写就手动加进 `dsh.profile.bundles`，
然后**重启引擎**（App → 设置 → 插件 → 记忆本 → 详情页下滑 → 重启内核）。

## 第一次用

1. 重启内核后，App 的「设置 → 插件」里会出现**记忆本 dsh-go-memo**，开关默认打开。
2. 面板入口在**对话详情 → 插件页签 → 记忆本**，也能从「全部功能」进。
3. 自动注入默认开启：你问问题时，相关的记忆会被自动递进上下文，**命中才注入**，一轮一次。
4. 想手动记：长按我的回复 →「记到记忆本」，或在面板里点「记一条」。

## 可选：语义检索（装了更准）

```sh
pip install onnxruntime          # 推理运行时，约 63MB
node scripts/fetch-model.mjs     # 下载 bge-small-zh 量化模型，约 23MB
```

跳过这两步也能用：`semantic: auto` 在找不到模型时静默降级成词面检索。
想省内存：设置里把「语义检索」改成 `off`（省约 37MB 常驻）。

## 配置

全部在 **插件详情页 → 设置**（12 项，改完重启内核生效）：

| 项 | 默认 | 说明 |
|---|---|---|
| 总开关 / 自动注入 | 开 | 关掉就不注入、不再记录 |
| 每轮最多注入几条 | 4 | 超过的按分数截断 |
| 注入文本字符上限 | 520 | 防止记忆挤占上下文 |
| 命中门槛 | 1 | 低于它不注入 |
| 问题短于多少字不翻记忆 | 6 | 「嗯」「好」这种不查 |
| 自动淡忘天数 | 0 | 0 = 不淡忘 |
| 每多少轮提醒归档 | 12 | 0 = 关 |
| 语义检索 | auto | auto / off |
| 自动提取 | off | off / host（零成本）/ api（要填 Key） |
| 提取间隔 / 最短字数 | 3 / 20 | 省 token |

API Key 不放设置表单里，在**面板 → 整理 → 自动提取**里填（有脱敏显示和测试连接）。

## 数据在哪、怎么备份

```
$DSH_HOME/memo/notes.jsonl      唯一真源，一行一条，人和模型都能直接改
$DSH_HOME/memo/config.json      设置写的那份，每轮现读
$DSH_HOME/memo/INDEX.md         自动生成的目录
$DSH_HOME/memo/cards.jsonl      事件卡，派生数据，可重建
$DSH_HOME/memo/index.sqlite     检索索引，可删，重建约 1 秒
$DSH_HOME/memo/embeddings.bin   向量缓存，删了 30 秒重建
$DSH_HOME/memo/backups/         自动快照，保留最近 10 份
```

备份：面板 → 整理 → 导出（或 `node node_modules/dsh-go-memo/scripts/backup-export.mjs`，带 sha256 校验，可回灌）。

## 注意这几件事

1. **别在多台设备上共享同一个 `$DSH_HOME`**——文件锁只管单机，两边同时写会互相覆盖。
2. **手改 `notes.jsonl` 要一行一个 JSON**，写坏了会被隔离到 `notes.jsonl.bad`，不会连累好数据。
3. **作废是软删**：标记后不进检索，但还在文件里，回收站能恢复；「彻底删除」才真删。
4. **自动提取会出错**（实测能把「住 A 区」记成「在 A 区上学」），所以产出先存候选，
   在**面板 → 整理 → 待归档**里过一眼再入库。默认 `off`。
5. **事件卡约 4% 串味**（24M 模型分不清「同一件事」和「同一个人不同事」），单卡上限压到 4 条限制传播。
6. 需求只有 dsh-go 0.2.0+ 与 Node 22+；桌面版 dsh 里不会出现原生面板。

## 卸载

插件详情页 → 卸载。数据在 `$DSH_HOME/memo/`，不删就一直留着；要清空直接删这个目录。

## 许可证

MIT，见 [LICENSE](LICENSE)。

## 支持作者

如果这个插件帮你省了时间，可以随意打赏，多少不限，不打赏也完全不影响使用。

- 国内（微信 / 支付宝）：<https://afdian.com/u/57ab18feeb6b11f1a1db52540025c377>
- 海外：暂未开通。如果你在国外又想支持，可以在 GitHub 提一个 issue 说一声，人多了我再想办法。
