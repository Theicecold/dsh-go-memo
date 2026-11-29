// 入口转发：实现已经挪进包内（dsh-go-memo/scripts/），因为 npm 安装时
// 包外的 scripts/ 不会跟着走，memo_export 工具在那种布局下会找不到文件。
// 这里保留同路径的薄壳，让 `node scripts/backup-export.mjs` 和旧文档继续可用。
export * from '../dsh-go-memo/scripts/backup-export.mjs'
