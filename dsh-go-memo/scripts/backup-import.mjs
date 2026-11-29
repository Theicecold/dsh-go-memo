// 从备份文件恢复记忆本。配套 scripts/backup-export.mjs。
//
// 三条安全规则：
//   ① 校验不过就不导（宁可不导，不要导一半）
//   ② 导入前自动快照现有数据到 backups/（导错了能退回去）
//   ③ --dry-run 先看会导进来多少条
//
// 用法：
//   node scripts/backup-import.mjs <文件> --dry-run
//   node scripts/backup-import.mjs <文件>
import { importBackup } from './backup-export.mjs'

const file = process.argv[2]
const dryRun = process.argv.includes('--dry-run')

if (!file) {
  console.error('用法：node scripts/backup-import.mjs <备份文件> [--dry-run]')
  process.exitCode = 1
} else {
  try {
    const r = importBackup(file, { dryRun })
    if (r.dryRun) {
      console.log('【预览，未改动】')
      console.log(`  备份导出于：${r.exportedAt}`)
      console.log(`  会覆盖成：${r.notes} 条记忆（其中有效 ${r.live} 条）/ ${r.edges} 条关系`)
      console.log('  确认无误后去掉 --dry-run 再跑一次。')
    } else {
      console.log(`已导入 ${r.notes} 条记忆（有效 ${r.live}）/ ${r.edges} 条关系`)
      console.log(`导入前的数据已快照到：${r.snapshotDir}`)
      console.log('还要做两件事：① 重启引擎 ② 面板「整理 → 语义索引 → 重建全部向量」')
    }
  } catch (e) {
    console.error(`导入失败：${e.message}`)
    process.exitCode = 1
  }
}