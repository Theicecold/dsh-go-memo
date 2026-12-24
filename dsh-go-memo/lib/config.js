// 配置：DEFAULTS → cordis liveConfig（兼容旧的 profile patch）→ config.json。
// 现在全部设置都在原生面板里，config.json 是界面的那份真源，最后一层覆盖前两层。
import fs from 'node:fs'
import path from 'node:path'
import { memoFile, memoRoot } from './store.js'
import { withFileLock } from './integrity.mjs'

export const DEFAULTS = {
  enabled: true,        // 总开关：关掉后既不注入也不记
  autoInject: true,     // 自动注入：回答前自动把命中的记忆递给我
  recallLimit: 4,       // 每轮最多注入几条
  injectBudget: 520,    // 注入文本的字符上限
  minScore: 1,
  minQueryChars: 6,     // 用户这句太短（「嗯」「好」）就不去检索
  expireDays: 0,        // >0 时，超过这么多天的记忆不再参与注入（0 = 永不过期）
  archiveEvery: 12,     // 每 N 轮用户消息提醒一次「该归档了吗」（0 = 关）
  semantic: 'auto',     // 'auto' = 装了本地模型就用语义检索；'off' = 只用词面检索
  semanticMinScore: 0.5, // 语义召回的余弦门槛（0.3–0.95，独立于词面 minScore）

  // ── 自动提取（三层漏斗）───────────────────────────────
  // off  = 不自动提取，只有宿主模型主动调 memo_remember 才写（默认，跟以前一样）
  // host = 走宿主模型：靠注入提示让对话里的模型自己判断（零成本，依赖宿主配合）
  // api  = 独立调大模型：填了 key 就能用，不依赖宿主，但会花 token
  extract: 'off',
  extractEvery: 3,        // 至少隔几轮才提取一次（省 token）
  extractMinChars: 20,    // 用户这句太短就不值得提取
  extractApi: {
    baseURL: 'https://api.deepseek.com/v1',
    apiKey: '',
    model: 'deepseek-chat',
  },

  // 来源标签名单：tags 里带这些的算「对话流水」（event 池），其余算工程口径（fact 池）。
  // 代码里只放平台名当默认；各人自己的来源（某个人的昵称、某个群名）写进本机
  // config.json，不进仓库——这样源码拿去发布也不带任何私人称呼。
  eventSources: ['微信'],
}

// 枚举型配置：只接受白名单里的值，其他一律回落默认
const ENUMS = {
  semantic: ['auto', 'off'],
  extract: ['off', 'host', 'api'],
}

const BOUNDS = {
  extractEvery: [1, 50],
  extractMinChars: [4, 500],
  recallLimit: [1, 10],
  injectBudget: [120, 2000],
  // minScore 原来写成一个裸数字 1，clampNumber 里 `const [lo, hi] = BOUNDS[key]`
  // 会解构失败抛 TypeError；而且 loadConfig 里它又被硬编码成 1，
  // 于是「注入门槛」这个设置项从头到尾没生效过（面板能改、存不进文件、读出来还是 1）。
  minScore: [0, 20],
  minQueryChars: [1, 50],
  expireDays: [0, 3650],
  archiveEvery: [0, 100],
  semanticMinScore: [0.3, 0.95],
}

function clampNumber(key, value, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  const [lo, hi] = BOUNDS[key]
  return Math.min(hi, Math.max(lo, Math.floor(n)))
}

function clampDecimal(key, value, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  const [lo, hi] = BOUNDS[key]
  return Math.min(hi, Math.max(lo, Math.round(n * 100) / 100))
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
    minScore: clampNumber('minScore', merged.minScore, DEFAULTS.minScore),
    minQueryChars: clampNumber('minQueryChars', merged.minQueryChars, DEFAULTS.minQueryChars),
    expireDays: clampNumber('expireDays', merged.expireDays, DEFAULTS.expireDays),
    archiveEvery: clampNumber('archiveEvery', merged.archiveEvery, DEFAULTS.archiveEvery),
    // 语义检索开关。关掉只省运行时内存，不省磁盘（onnxruntime 该装还是装了）。
    // 真要省 63MB 得卸 pip 包，那是安装层面的事，配置管不到。
    semantic: ENUMS.semantic.includes(merged.semantic) ? merged.semantic : DEFAULTS.semantic,
    semanticMinScore: clampDecimal('semanticMinScore', merged.semanticMinScore, DEFAULTS.semanticMinScore),
    extract: ENUMS.extract.includes(merged.extract) ? merged.extract : DEFAULTS.extract,
    extractEvery: clampNumber('extractEvery', merged.extractEvery, DEFAULTS.extractEvery),
    extractMinChars: clampNumber('extractMinChars', merged.extractMinChars, DEFAULTS.extractMinChars),
    // extractApi 整个对象透传（不做 clamp：里面是字符串，格式由用户填）
    extractApi: { ...DEFAULTS.extractApi, ...(merged.extractApi || {}) },
    // 来源标签名单：数组，逐项去空。给空就用默认的平台名。
    eventSources: Array.isArray(merged.eventSources) && merged.eventSources.length
      ? merged.eventSources.map((x) => String(x || '').trim()).filter(Boolean)
      : [...DEFAULTS.eventSources],
  }
}

export function saveConfigFile(patch, env) {
  const dir = memoRoot(env)
  fs.mkdirSync(dir, { recursive: true })
  const lockPath = path.join(dir, 'config.json.lock')
  return withFileLock(lockPath, () => {
    const current = readConfigFile(env)
    const next = { ...current }
    if ('enabled' in patch) next.enabled = patch.enabled !== false
    if ('autoInject' in patch) next.autoInject = patch.autoInject !== false
    for (const key of ['recallLimit', 'injectBudget', 'minScore', 'minQueryChars', 'expireDays', 'extractEvery', 'extractMinChars', 'archiveEvery']) {
      if (key in patch) next[key] = clampNumber(key, patch[key], DEFAULTS[key])
    }
    if ('semanticMinScore' in patch) next.semanticMinScore = clampDecimal('semanticMinScore', patch.semanticMinScore, DEFAULTS.semanticMinScore)
    // 枚举字段：只接受白名单
    if ('semantic' in patch && ENUMS.semantic.includes(patch.semantic)) next.semantic = patch.semantic
    if ('extract' in patch && ENUMS.extract.includes(patch.extract)) next.extract = patch.extract
    // extractApi 是对象：逐字段合并，没给的保持原样（这样「只改模型」不会把 key 清掉）
    if (patch.extractApi && typeof patch.extractApi === 'object') {
      const cur = next.extractApi || {}
      const mergedApi = { ...cur }
      for (const k of ['baseURL', 'apiKey', 'model']) {
        if (typeof patch.extractApi[k] === 'string' && patch.extractApi[k].trim() !== '') {
          mergedApi[k] = patch.extractApi[k].trim()
        }
      }
      next.extractApi = mergedApi
    }
    // 显式清除 key（面板上「清空 Key」按钮用）
    if (patch.clearApiKey === true) {
      next.extractApi = { ...(next.extractApi || {}), apiKey: '' }
    }
    // 来源标签名单：整组替换（给了空数组就等回落默认的平台名）
    if (Array.isArray(patch.eventSources)) {
      next.eventSources = patch.eventSources.map((x) => String(x || '').trim()).filter(Boolean)
    }
    // 原子写：先写同目录临时文件，再 rename。配置文件里有 API key，不把它写进备份。
    const target = memoFile('config.json', env)
    const tmp = `${target}.tmp.${process.pid}`
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    try {
      fs.renameSync(tmp, target)
    } catch (e) {
      try { fs.unlinkSync(tmp) } catch {}
      throw e
    }
    return loadConfig({}, env)
  })
}
