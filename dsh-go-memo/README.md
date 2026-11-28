# 记忆本（dsh-memo）

给 dsh-go 用的本地长期记忆插件。完整说明见仓库 README：
https://github.com/Theicecold/dsh-go-memo

- 15 个工具 + 每轮自动注入 + App 原生面板
- 数据是 `$DSH_HOME/memo/` 下的纯文本，删了索引随时重建
- 语义检索可选：`pip install onnxruntime` 后跑 `node scripts/fetch-model.mjs`
