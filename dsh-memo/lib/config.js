// 配置：三层合并，后一层覆盖前一层
//   ① DEFAULTS（代码里的默认值，保证插件永远能跑）
//   ② cordis 里给的 config（profile 的 cordis.patch.yml，高级用户用）
//   ③ $DSH_HOME/memo/config.json（设置界面写的那份，普通人用）
// 这样设置界面改了立刻生效，又不会把手写的 yaml 弄丢。
import fs from 'node:fs'
import { memoFile, memoRoot } from './store.js'

export const DEFAULTS = {
  enabled: true,        // 总开关：关掉后既不注入也不记
  autoInject: true,     // 自动注入：回答前自动把命中的记忆递给我
  recallLimit: 4,       // 每轮最多注入几条
  injectBudget: 520,    // 注入文本的字符上限
  minQueryChars: 6,     // 用户这句太短（「嗯」「好」）就不去检索
  expireDays: 0,        // >0 时，超过这么多天的记忆不再参与注入（0 = 永不过期）
  archiveEvery: 12,     // 每 N 轮用户消息提醒一次「该归档了吗」（0 = 关）
}

const BOUNDS = {
  recallLimit: [1, 10],
  injectBudget: [120, 2000],
  minQueryChars: [1, 50],
  expireDays: [0, 3650],
  archiveEvery: [0, 100],
}

function clampNumber(key, value, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  const [lo, hi] = BOUNDS[key]
  return Math.min(hi, Math.max(lo, Math.floor(n)))
}

export function readConfigFile(env) {
  try {
    const raw = fs.readFileSync(memoFile('config.json', env), 'utf8')
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export function loadConfig(yamlConfig, env) {
  const fromFile = readConfigFile(env)
  const merged = { ...DEFAULTS, ...(yamlConfig || {}) }
  for (const key of Object.keys(DEFAULTS)) {
    if (key in fromFile && fromFile[key] !== undefined) merged[key] = fromFile[key]
  }
  return {
    enabled: merged.enabled !== false,
    autoInject: merged.autoInject !== false,
    recallLimit: clampNumber('recallLimit', merged.recallLimit, DEFAULTS.recallLimit),
    injectBudget: clampNumber('injectBudget', merged.injectBudget, DEFAULTS.injectBudget),
    minQueryChars: clampNumber('minQueryChars', merged.minQueryChars, DEFAULTS.minQueryChars),
    expireDays: clampNumber('expireDays', merged.expireDays, DEFAULTS.expireDays),
    archiveEvery: clampNumber('archiveEvery', merged.archiveEvery, DEFAULTS.archiveEvery),
  }
}

export function saveConfigFile(patch, env) {
  const current = readConfigFile(env)
  const next = { ...current }
  if ('enabled' in patch) next.enabled = patch.enabled !== false
  if ('autoInject' in patch) next.autoInject = patch.autoInject !== false
  for (const key of ['recallLimit', 'injectBudget', 'minQueryChars', 'expireDays']) {
    if (key in patch) next[key] = clampNumber(key, patch[key], DEFAULTS[key])
  }
  fs.mkdirSync(memoRoot(env), { recursive: true })
  fs.writeFileSync(memoFile('config.json', env), JSON.stringify(next, null, 2) + '\n')
  return loadConfig({}, env)
}