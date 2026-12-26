/**
 * dsh-mcloud — Host half（宿主端）
 *
 * 把「中国移动云盘 / 139」接进 DeepSeek Harness：
 *   · 工具（ctx.tools.register）：容量、列目录、搜索、下载直链、新建/改名/移动/删除
 *   · HTTP 路由（/api/dsh-mcloud/*）：给会话页那个「移动云盘」标签面板用
 *   · 凭据：Windows 走当前用户 DPAPI 加密，存在 ~/.dsh-mcloud/
 *
 * 协议说明：官方没有公开 MCP，这里按社区逆向出来的 personal_new（新的个人盘）接口实现，
 * 主要参考 OpenList 的 drivers/139（AGPL-3.0）与 cloud_driver_sdk 的 Yun139。
 * 关键点：
 *   · 请求要带 Mcloud-Sign：对「实际发出的 JSON 字符串」做 encodeURIComponent → 逐字符排序 →
 *     base64 → md5(b64) + md5(ts:rand) → 再 md5 取大写。签名和 body 必须来自同一个字符串。
 *   · Authorization: Basic <base64("pc:账号:authToken|...|到期毫秒")>
 *   · 业务 host 要先问 /user/route/qryRoutePolicy 拿，失败再回落到 personal-kd-njs。
 *
 * 写入类操作全部默认要过 Harness 审批。
 */

import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
  existsSync,
  readdirSync,
  createWriteStream,
  realpathSync,
} from 'node:fs'
import { readdir } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve, relative, basename, dirname, isAbsolute } from 'node:path'
import {
  randomUUID,
  randomBytes,
  createHash,
  createCipheriv,
  createDecipheriv,
  timingSafeEqual,
} from 'node:crypto'
import { spawnSync, spawn } from 'node:child_process'
import { pipeline } from 'node:stream/promises'
import {
  PART_BATCH,
  UPLOAD_CONTENT_TYPE,
  buildPartInfos,
  partSizeFor,
  putParts,
  sha256File,
  streamToFile,
  verifyPartCoverage,
} from './transfer.js'
import { loginWithPassword } from './login.js'
import { createQrSession, QR_POLL_INTERVAL_MS } from './qr-login.js'
import { requestRejection } from './request-guard.js'
import { createLocalCipher, tightenPermissions } from './local-secrets.js'

export const name = 'dsh-mcloud'
export const inject = ['tools']

// ------------------------------------------------------------------ 常量

const USER_HOST = 'https://user-njs.yun.139.com'
const FALLBACK_PERSONAL_HOST = 'https://personal-kd-njs.yun.139.com/hcy'
const REFRESH_URL = 'https://aas.caiyun.feixin.10086.cn:443/tellin/authTokenRefresh.do'
/** 分享专用 host（和文件操作不是同一个域） */
const SHARE_HOST = 'https://share-kd-njs.yun.139.com'
/**
 * 「我的分享」列表 / 取消分享走的是另一套（0.6.5 问题 8）。
 *
 * 网页端「我的分享」页面的两个请求：
 *   POST {web}/orchestration/personalCloud-rebuild/outlink/v1.0/getOutLinkList
 *   POST {web}/orchestration/personalCloud-rebuild/outlink/v1.0/delOutLink
 * 和 `/file/*` 一样是**明文 JSON + mcloud-sign**（不是 share 域的 AES 信封），
 * 所以这里复用 call()，只是 URL 直接给绝对地址。
 */
const SHARE_WEB_HOST = 'https://yun.139.com'
const SHARE_LIST_PATH = '/orchestration/personalCloud-rebuild/outlink/v1.0/getOutLinkList'
const SHARE_DELETE_PATH = '/orchestration/personalCloud-rebuild/outlink/v1.0/delOutLink'
/**
 * 分享接口的对称密钥（网页端常量，不是用户凭据）。
 *
 * ⚠️ 16 字节 → **AES-128**-CBC，不是 256。写错长度会直接抛
 * `Invalid key length`（我踩过：照着 OpenList 的注释以为它是 32 字节）。
 */
const SHARE_KEY = Buffer.from('PVGDwmcvfs1uV3d1', 'utf8')
const WRITE_HEADER = 'x-dsh-mcloud'
/**
 * 每条请求都要带的令牌头（0.6.5 问题 1）。
 *
 * 以前的边界只有「环回 + Host/Origin + Sec-Fetch-Site」，防得住跨站网页，
 * 但**本机任意程序**伪造几个头就能调用 `/api/dsh-mcloud/*`，读写网盘和本机文件。
 * 现在宿主启动时生成一个随机令牌，只经 DSH 的启动注入（`webserver/index-inject`
 * 的 global 行 / 网页版 `tapIndex`）下发给自己页面里的前端；
 * `globalThis.__DSH_MCLOUD_HTTP_TOKEN__` 之外的地方不落盘、不进 URL、不进日志。
 */
const HTTP_TOKEN_HEADER = 'x-dsh-mcloud-token'
/** 前端从 index.html 里读到的全局名；必须和 client.js 里的常量一致。 */
const HTTP_TOKEN_GLOBAL = '__DSH_MCLOUD_HTTP_TOKEN__'
/** 最近一次 apply() 发出的令牌，只给测试用（生产代码不读它）。 */
let lastIssuedHttpToken = ''

/** 定长比较：别用 === 给令牌留时序侧信道。 */
export function tokenMatches(expected, received) {
  if (typeof expected !== 'string' || !expected) return false
  const got = typeof received === 'string' ? received.trim() : ''
  if (!got) return false
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(got, 'utf8')
  if (a.length !== b.length) return false
  try {
    return timingSafeEqual(a, b)
  } catch {
    return false
  }
}
const REQUEST_TIMEOUT_MS = 25_000

/** 瞬时网络故障的重试策略（移动云盘偶发 ECONNRESET / 超时 / 5xx） */
const MCLOUD_RETRY_ATTEMPTS = 3
const MCLOUD_RETRY_DELAY_MS = 400

/**
 * 目录分页大小。
 *
 * ⚠️ 这里的数据修正过一次。早期测出来的结论是「pageSize 越大越慢，几乎二次方恶化」
 * （10 → 1.3s，100 → 25s），于是定成了 10。但后来在真实的大目录
 * （手机图片，几百上千张）上重测，结果完全不同：
 *
 *   pageSize= 10 →  218 ms   每 100 项约 2180 ms
 *   pageSize= 30 →  248 ms   每 100 项约  827 ms
 *   pageSize= 50 →  296 ms   每 100 项约  592 ms
 *   pageSize=100 →  451 ms   每 100 项约  451 ms
 *
 * 也就是说：**瓶颈是每次请求的固定开销，不是条目数**。
 * 一次多拿几十条几乎不要钱，但每页只拿 10 条就要多跑好几倍的往返。
 *
 * 取 50：相比 10 把「单位成本」降到 1/3.7，同时给单次响应留了余量
 * （某些目录条目体积大时，100 档的尾部延迟会更明显）。
 */
const LIST_PAGE_SIZE = 50

/**
 * 目录列表缓存。点文件夹「慢」的很大一部分原因是每次进出都重新拉一遍，
 * 而移动云盘对同一目录的重复请求还会限流。缓存 60 秒，任何写操作都会清掉。
 */
const LIST_CACHE_TTL_MS = 60_000
const LIST_CACHE_MAX = 200
/**
 * `/upload-body`（拖拽 / 文件选择上传）请求体的默认上限：10 GB（0.6.5 问题 2）。
 *
 * 以前这个路由**没有上限**：本机程序可以往临时目录里灌任意大的文件把磁盘写满。
 * 10 GB 覆盖正常单文件上传；要更大可以在插件 config 里写
 * `maxUploadBodyBytes: <字节数>`（或环境变量 DSH_MCLOUD_MAX_UPLOAD_BYTES）。
 */
const DEFAULT_MAX_UPLOAD_BODY_BYTES = 10 * 1024 * 1024 * 1024

const ROOT_ID = '/'
const MB = 1024 * 1024
/**
 * KB / GB 也定义出来：容量接口返回的是 KB（见 getQuota 的注释），
 * 而别处（比如 429 提示、日志）要按 GB 说话。写死数字迟早会错一位。
 */
const KB = 1024
const GB = 1024 * MB

const DEFAULT_CREDENTIAL_DIR = process.env.DSH_MCLOUD_CREDENTIAL_DIR
  ? resolve(process.env.DSH_MCLOUD_CREDENTIAL_DIR)
  : join(homedir(), '.dsh-mcloud')

/**
 * 老版本（插件还叫 dsh-mobile-cloud 时）把凭据存在这里。
 * 新目录没有凭据时回落到它，免得升级后用户还得重新授权一次。
 */
const LEGACY_CREDENTIAL_DIRS = [
  process.env.DSH_MOBILE_CLOUD_CREDENTIAL_DIR
    ? resolve(process.env.DSH_MOBILE_CLOUD_CREDENTIAL_DIR)
    : join(homedir(), '.dsh-mobile-cloud'),
]

/**
 * 「下载到本地」不填路径时的默认落地目录。
 *
 * 0.6.5：允许用 `DSH_MCLOUD_DOWNLOAD_DIR` 覆盖（测试、或想把下载集中到别的盘的用户）。
 * ⚠️ 这个值同时是「删除残留」的**授权边界**：只有它里面的 `.part-xxxx` 和空目录才允许删。
 */
const DEFAULT_DOWNLOAD_DIR = (() => {
  const override = typeof process.env.DSH_MCLOUD_DOWNLOAD_DIR === 'string'
    ? process.env.DSH_MCLOUD_DOWNLOAD_DIR.trim()
    : ''
  return override ? resolve(override) : join(homedir(), 'Downloads', 'dsh-mcloud')
})()

/**
 * 传输记录持久化文件（0.4.0）。
 *
 * 用户要求「传输记录永不删除」，所以记录必须落盘，不能只活在内存里 ——
 * 否则 DSH 一重启、插件一重载，历史就全没了。
 *
 * 跟凭据同目录（~/.dsh-mcloud/），那里本来就只有本机当前用户能读，
 * 而且已经排除在发布产物之外（见 .gitignore）。
 *
 * ⚠️ 这个文件里**有本机绝对路径**（下载落点，用来「在资源管理器里定位」）。
 * 它只在宿主侧读写，绝不经过 HTTP 返回给浏览器 —— 接口只回布尔 canRevealLocal。
 */
const TRANSFERS_FILE_NAME = 'transfers.json'
/** 记录格式版本：以后字段变了可以据此迁移，不用猜。 */
/**
 * 0.6.5 起是 2：`localPath` / `partialPaths` / `currentFile` 在盘上不再以明文出现。
 * 仍然能读 version 1 的旧文件（读进来后在内存里恢复明文，下次写盘自动变 2）。
 */
const TRANSFERS_VERSION = 2
/** version 2 里「这几个字段是信封」的标记；没有这个标记就按旧版明文读。 */
const TRANSFERS_ENCRYPTED_FIELDS = new Set(['localPath', 'partialPaths', 'currentFile'])
/** 单条记录保留的字段（写盘时用这个白名单，别把 AbortController 之类抄进去）。 */
const TRANSFER_PERSIST_FIELDS = [
  'id',
  'kind',
  'label',
  'phase',
  'done',
  'total',
  'state',
  'error',
  'startedAt',
  'finishedAt',
  'currentFile',
  'fileCount',
  'dedup',
  // 定位线索
  'localPath',
  'parentFileId',
  'parentPath',
  'fileId',
  'name',
  /**
   * 0.6.3：写到一半的残留清单也必须落盘。
   *
   * 不落盘的后果：DSH 重启（或用户重开面板）之后，磁盘上那个 `.part-xxxx`
   * 还在，但宿主已经不知道它的存在了 —— 进度卡上的「删除」永远不亮，
   * 半成品就永久留在硬盘上，用户完全找不到入口。
   *
   * 这里存的都是本机绝对路径，和 localPath 同一级别，同样**不出 HTTP 接口**。
   */
  'partialPaths',
  'partialRemoteIds',
]

const TOOL_PREFIX = 'mcloud_'
const WRITE_TOOL_NAMES = new Set([
  TOOL_PREFIX + 'mkdir',
  TOOL_PREFIX + 'rename',
  TOOL_PREFIX + 'move',
  TOOL_PREFIX + 'remove',
  // 上传会改网盘内容；下载会往本机磁盘写文件（路径是模型给的），都值得确认一下
  TOOL_PREFIX + 'upload',
  TOOL_PREFIX + 'upload_folder',
  TOOL_PREFIX + 'download',
  TOOL_PREFIX + 'download_folder',
])

const windows = process.platform === 'win32'

function resolveMaxUploadBodyBytes(config) {
  const candidates = [
    config?.maxUploadBodyBytes,
    process.env.DSH_MCLOUD_MAX_UPLOAD_BYTES,
  ]
  for (const raw of candidates) {
    const value = typeof raw === 'string' ? Number(raw) : raw
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return Math.trunc(value)
    }
  }
  return DEFAULT_MAX_UPLOAD_BODY_BYTES
}

class UploadBodyTooLargeError extends Error {
  constructor(limit) {
    super(`上传数据超过上限（${humanSize(limit)}）`)
    this.name = 'UploadBodyTooLargeError'
    this.limit = limit
  }
}

/**
 * 把请求体流式写进 destPath，边写边计数；超过 maxBytes 立刻停写、销毁文件流、抛错。
 *
 * 为什么不用 `pipeline(req, limiter, createWriteStream())`：pipeline 出错时会把
 * **所有**流都 destroy 掉，包括 IncomingMessage —— 那会把 socket 直接掐断，
 * 客户端拿到的是 ECONNRESET 而不是 413 + 明确文案。这里自己管背压，超限时只停
 * 文件流、暂停请求，让路由层有机会先把错误回出去。
 */
function receiveLimitedBody(req, destPath, maxBytes) {
  return new Promise((resolve, reject) => {
    const out = createWriteStream(destPath)
    let seen = 0
    let settled = false
    let pauseOnDrain = false

    const cleanup = () => {
      req.removeListener('data', onData)
      req.removeListener('end', onEnd)
      req.removeListener('error', onError)
      req.removeListener('aborted', onAborted)
      out.removeListener('drain', onDrain)
      out.removeListener('error', onOutError)
      out.removeListener('finish', onFinish)
    }
    const fail = (error) => {
      if (settled) return
      settled = true
      cleanup()
      try {
        out.destroy()
      } catch {
        /* 已经关了 */
      }
      try {
        req.pause()
      } catch {
        /* 已经断了 */
      }
      reject(error)
    }
    const onDrain = () => {
      pauseOnDrain = false
      if (!settled) req.resume()
    }
    const onData = (chunk) => {
      if (settled) return
      seen += chunk.length
      if (seen > maxBytes) {
        fail(new UploadBodyTooLargeError(maxBytes))
        return
      }
      if (!out.write(chunk)) {
        pauseOnDrain = true
        req.pause()
      }
    }
    const onEnd = () => {
      if (settled) return
      out.end()
    }
    const onFinish = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve(seen)
    }
    const onError = (error) => fail(error)
    const onAborted = () => fail(new Error('客户端在上传途中断开了连接'))
    const onOutError = (error) => fail(error)

    out.on('error', onOutError)
    out.on('drain', onDrain)
    out.on('finish', onFinish)
    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('aborted', onAborted)
    void pauseOnDrain
  })
}

// ------------------------------------------------------------------ 小工具

function unwrapConfig(raw) {
  if (!raw || typeof raw !== 'object') return {}
  if (raw.config && typeof raw.config === 'object') return raw.config
  return raw
}

function md5(input) {
  return createHash('md5').update(input, 'utf8').digest('hex')
}

function randomString(length) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
  const bytes = randomBytes(length)
  let out = ''
  for (let i = 0; i < length; i += 1) out += alphabet[bytes[i] % alphabet.length]
  return out
}

/** 对应 Go 的 time.Now().Format("2006-01-02 15:04:05")，本地时间 */
function formatTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  )
}

/**
 * Mcloud-Sign 算法。
 * 注意 encodeURIComponent 与 OpenList 那个辅助函数等价（Go 侧是把 QueryEscape 的
 * + %21 %27 %28 %29 %2A 再改回原字符），所以这里直接用 encodeURIComponent。
 */
function calcSign(bodyString, timestamp, randStr) {
  const encoded = encodeURIComponent(bodyString)
  const sorted = encoded.split('').sort().join('')
  const b64 = Buffer.from(sorted, 'utf8').toString('base64')
  const mixed = md5(b64) + md5(`${timestamp}:${randStr}`)
  return md5(mixed).toUpperCase()
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function clampPageSize(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return LIST_PAGE_SIZE
  return Math.min(Math.max(Math.trunc(n), 1), 100)
}

/**
 * 清洗「上传目标目录的展示路径」。
 *
 * 只用来给「传输记录 → 定位」时的面包屑提供一级名字，所以：
 *   · 去掉控制字符和 Windows 非法字符；
 *   · 统一成 `/a/b` 的形状；
 *   · 太长就截断（防止有人塞一整个字符串进来撑爆界面）。
 * 绝不当成真实路径使用 —— 网盘一切按 fileId 定位。
 */
function cleanParentPath(value) {
  if (typeof value !== 'string') return null
  const text = value
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\\/g, '/')
    .trim()
  if (!text) return null
  const normalized = ('/' + text.replace(/^\/+/, '')).replace(/\/{2,}/g, '/').slice(0, 300)
  return normalized === '/' ? null : normalized
}

/**
 * 路径穿越防护（0.5.2）。
 *
 * 云端返回的文件名是**外部数据**，`String(item.name ?? '')` 原样用进
 * `join(prefix, name)` 之后，`../../evil.txt`、`..\\..\\evil.txt`、
 * `/tmp/evil.txt`、`C:\\Windows\\evil.txt`、`\\\\server\\share\\evil.txt`
 * 都能把「文件夹下载 → 逐个文件回落」写到目标目录之外。
 *
 * 服务端大概率会拦斜杠，但代码层不能依赖它 —— 所以这里做两道：
 *
 *   isInside(baseDir, target)  纯判断：resolve 之后必须仍在 baseDir 里
 *   safeJoin(baseDir, relative) 拼路径 + 校验，越界返回 null（调用方记为失败）
 *
 * 细节：
 *   · `path.resolve` 会把 `..`、`.`、重复分隔符、末尾斜杠全归一；
 *   · 判断用 `resolved.startsWith(root + sep)`，**必须是 root + 分隔符**前缀，
 *     否则 `/a/bc` 会被误判成 `/a/b` 里面；
 *   · Windows 上盘符 / UNC 也是 resolve 的一部分，`C:\Windows\x` 在
 *     `D:\dl` 里 resolve 出来直接就是 `C:\Windows\x`，前缀对不上；
 *   · 大小写：Windows 文件系统不区分大小写，比较前统一转小写。
 */
function isInside(baseDir, target) {
  const root = resolve(String(baseDir))
  const full = resolve(String(target))
  const sep = process.platform === 'win32' ? '\\' : '/'
  const a = process.platform === 'win32' ? root.toLowerCase() : root
  const b = process.platform === 'win32' ? full.toLowerCase() : full
  if (a === b) return true
  return b.startsWith(a.endsWith(sep) ? a : a + sep)
}

/**
 * 把「相对路径」安全地拼到 baseDir 下。
 *
 * 越界（含 `..`、绝对路径、盘符、UNC、或者名字里有分隔符爬到上级）一律返回 null，
 * 由调用方记成一条失败并继续下别的文件 —— **绝不静默改名**，也绝不写到外面。
 */
function safeJoin(baseDir, relative) {
  const base = String(baseDir ?? '')
  if (!base) return null
  // 空相对路径 = baseDir 自己
  const rel = relative === undefined || relative === null ? '' : String(relative)
  if (rel === '') return resolve(base)
  // 先粗略挡掉明显越界的形态（resolve 也能挡，但这里能给出更早的判断）
  // 分隔符归一后再看有没有 `..` 段；绝对路径 / 盘符 / UNC 交给 isInside 兜底。
  const normalized = rel.replace(/\\/g, '/')
  if (normalized.startsWith('/')) return null
  if (/^[A-Za-z]:/.test(normalized)) return null
  const segments = normalized.split('/')
  for (const segment of segments) {
    if (segment === '..') return null
  }
  // 0.6.8 问题 4：resolve 用**归一化后**的路径（反斜杠已转 /），
  // 否则 Linux 上 `a\b\c.txt` 会被当成一个普通文件名，与 Windows 行为不一致。
  const full = resolve(base, normalized)
  if (!isInside(base, full)) return null
  return full
}

/**
 * 把云端给的名字摘成**纯文件名**（0.5.2）。
 *
 * 只去掉路径成分，不做「越界判定」—— 那是 safeJoin 的活。这里处理：
 *   · 任何目录分隔符之后的部分（`a/b`、`a\\b` → `b`）
 *   · 前导的点（`..`、`.hidden` 里的 `..` 段）
 *   · Windows 盘符 / UNC 前缀
 *   · 控制字符与 Windows 非法字符 `<>:"|?*`
 * 结果为空就用 fallback。
 */
function safeFileName(value, fallback = 'download') {
  let text = String(value ?? '')
  // eslint-disable-next-line no-control-regex
  text = text.replace(/[\u0000-\u001f\u007f]/g, '')
  text = text.replace(/[<>:"|?*]/g, '_')
  text = text.replace(/\\/g, '/')
  const parts = text.split('/')
  text = parts[parts.length - 1] || ''
  // 去掉纯点名的残留（`.` / `..`）
  if (/^\.+$/.test(text)) text = ''
  text = text.trim()
  return text || fallback
}

/**
 * 「相对路径」的越界过滤（0.5.2）。
 *
 * 用来处理云端目录项的**名字**：名字里带路径分隔符、绝对路径、盘符、UNC，
 * 或者拼起来爬到上级（`..`）的，一律返回 null —— 调用方记成失败并跳过。
 *
 * 做法是拿一个假根把拼好的相对路径 resolve 一遍，再切回相对形式：
 * 这样不用手写「几段 ..」的判断，交给 path.resolve 归一更可靠。
 */
const COLLECT_ROOT = process.platform === 'win32' ? 'C:\\__mcloud_collect_root__' : '/__mcloud_collect_root__'

function safeRelativeName(parentRelative, rawName) {
  const name = typeof rawName === 'string' ? rawName : String(rawName ?? '')
  if (name === '') return null
  const normalizedName = name.replace(/\\/g, '/')
  // 绝对路径 / 盘符 / UNC 一律不接受
  if (normalizedName.startsWith('/') || /^[A-Za-z]:/.test(normalizedName)) return null
  const parent = typeof parentRelative === 'string' ? parentRelative.replace(/\\/g, '/') : ''
  const next = parent ? parent + '/' + normalizedName : normalizedName
  const joined = safeJoin(COLLECT_ROOT, next)
  if (joined === null) return null
  const rootResolved = resolve(COLLECT_ROOT)
  const sep = process.platform === 'win32' ? '\\' : '/'
  if (joined === rootResolved) return ''
  const prefix = rootResolved.endsWith(sep) ? rootResolved : rootResolved + sep
  if (!joined.startsWith(prefix)) return null
  return joined.slice(prefix.length).replace(/\\/g, '/')
}

// ------------------------------------------------------------------ 真实路径（realpath）安全（0.6.8）

const WIN32 = process.platform === 'win32'

/**
 * 归一化一个**已经是真实路径**的字符串，便于比较。
 *
 * 0.6.8 问题 3：Windows 的 `realpath` 可能返回 `\\?\` 长路径前缀；盘符映射、UNC、
 * 大小写也可能和用户输入不一致。比较前统一：
 *   · 去掉 verbatim / 设备前缀（`\\?\`、`\\?\UNC\` → `\\`）
 *   · `/` 归一成 `\`
 *   · 折叠重复分隔符（保留 UNC 前导两个），去掉末尾分隔符
 *   · Windows 下转小写（文件系统不区分大小写）
 * Linux 上只去掉末尾 `/`，不做大小写折叠。
 */
function normalizeRealPath(value) {
  let text = String(value ?? '')
  if (!text) return ''
  if (WIN32) {
    text = text.replace(/^\\\\\?\\UNC\\/i, '\\\\')
    text = text.replace(/^\\\\\?\\/i, '')
    text = text.replace(/\//g, '\\')
    text = text.replace(/\\{2,}/g, (match, offset) => (offset === 0 ? '\\\\' : '\\'))
    text = text.replace(/\\+$/, '')
    return text.toLowerCase()
  }
  return text.replace(/\/+$/, '')
}

/** 真实路径 root 是否包含 target（两者都应是 normalize 前的原始真实路径）。 */
function realPathInside(root, target) {
  const r = normalizeRealPath(root)
  const t = normalizeRealPath(target)
  if (!r || !t) return false
  if (r === t) return true
  const sep = WIN32 ? '\\' : '/'
  return t.startsWith(r.endsWith(sep) ? r : r + sep)
}

function safeRealpath(value) {
  try {
    return realpathSync(value)
  } catch {
    return null
  }
}

/**
 * 逐级把 targetPath 建出来，并在**每一级**用 realpath 核实真实路径仍在 rootReal 内。
 *
 * 0.6.8 问题 3：`safeJoin` / `isInside` 全是**词法**判断，不解析符号链接 / junction。
 * 如果下载目录里预先放了指向外部的链接，云端恰好有同名子路径，`mkdirSync(..., recursive)`
 * 会顺着链接在目标目录之外建目录、写文件，任务却还显示完成。
 *
 * 这里的关键点：
 *   · root 和目标都先 realpath 再比（下载目录本身可能就是用户故意设的 junction）；
 *   · 每一级都先核实真实路径再往下建，绝不 recursive 一把梭；
 *   · 越界返回 false，调用方记 failure 跳过，不整批中断。
 *
 * @returns {boolean} true = 目录已在 root 内建好；false = 越界 / 建不出来
 */
function ensureDirInsideReal(rootResolved, rootReal, targetPath) {
  const root = resolve(String(rootResolved))
  const target = resolve(String(targetPath))
  const rootRealPath = safeRealpath(root)
  if (!rootRealPath) return false
  // 词法兜底：target 必须在 root 里（safeJoin 已保证，这里再核一次）
  if (!isInside(root, target)) return false
  if (!realPathInside(rootReal, rootRealPath)) return false
  const rel = relative(root, target)
  if (!rel || rel === '') return true
  if (rel.startsWith('..') || isAbsolute(rel)) return false
  const segments = rel.split(/[\\/]+/).filter(Boolean)
  let current = root
  for (const segment of segments) {
    current = join(current, segment)
    if (existsSync(current)) {
      const real = safeRealpath(current)
      if (!real || !realPathInside(rootReal, real)) return false
      continue
    }
    try {
      mkdirSync(current)
    } catch (error) {
      if (error?.code !== 'EEXIST') return false
    }
    const real = safeRealpath(current)
    if (!real || !realPathInside(rootReal, real)) return false
  }
  return true
}

/**
 * explorer.exe 定位参数的**边界校验**（0.5.2）。
 *
 * 0.4.4 为了处理带空格的路径，改成了 `windowsVerbatimArguments: true` +
 * 自己加双引号。verbatim 模式下 Node **完全不做转义**，引号就是唯一的边界 ——
 * 所以路径里一旦出现 `"`，就能闭合引号、往 explorer 的命令行里多塞参数。
 *
 * Windows 文件名本身禁止 `"`，真实路径不可能带它；这里不做「转义 / 双写""
 * 这种绕法，**直接拒绝**是最稳的。顺带也拒掉换行和控制字符 ——
 * 它们在命令行里同样是边界破坏者。
 */
function assertLocatablePath(value) {
  const text = String(value ?? '')
  if (text === '') throw new Error('没有可定位的本机路径')
  if (text.includes('"')) {
    throw new Error('路径里含有双引号，无法安全地交给资源管理器')
  }
  if (/[\u0000-\u001f\u007f]/.test(text)) {
    throw new Error('路径里含有换行或控制字符，无法安全地交给资源管理器')
  }
  return text
}

/** 极简 LRU：Map 的插入顺序就是访问顺序，超量就删最旧的。 */
function createCache(ttlMs, maxEntries) {
  const map = new Map()
  return {
    get(key) {
      const hit = map.get(key)
      if (!hit) return null
      if (Date.now() - hit.at > ttlMs) {
        map.delete(key)
        return null
      }
      // 命中就挪到末尾（最近使用）
      map.delete(key)
      map.set(key, hit)
      return hit.value
    },
    set(key, value) {
      map.set(key, { at: Date.now(), value })
      while (map.size > maxEntries) {
        const oldest = map.keys().next().value
        map.delete(oldest)
      }
    },
    clear() {
      map.clear()
    },
    get size() {
      return map.size
    },
  }
}

/**
 * undici 的 fetch 失败只会说 "fetch failed"，真正的原因（ECONNRESET / ENOTFOUND /
 * ETIMEDOUT…）藏在 error.cause 里。把它挖出来，用户才看得懂到底怎么了。
 */
function describeFetchError(error) {
  if (!error) return '未知网络错误'
  const cause = error.cause
  if (cause) {
    const code = cause.code || cause.errno
    const detail = cause.message || ''
    if (code && detail) return `${code}：${detail}`
    if (code) return String(code)
    if (detail) return detail
  }
  return errorMessage(error)
}

/**
 * 判断「重试也没用」的错误，别白等：
 * 授权过期、参数不合法、文件不存在这类都得用户动手，重试纯浪费时间。
 */
function isPermanentError(error) {
  if (!error) return true
  if (error.permanent === true) return true
  if (error.name === 'AbortError') return true
  if (typeof error.code === 'string' && /^(1010010014|1010010015|200000401)$/.test(error.code)) return true
  const message = errorMessage(error)
  // 认证/授权类错误：重试一百次也没用，必须让用户重新登录
  if (/认证失败|鉴权失效|签名校验失败|账号信息不能为空|暂无权限|授权已过期|还没有登录|还没有授权|不是合法|结构不对|参数不合法|不存在|没有权限|已取消|登录失败/.test(message)) {
    return true
  }
  return false
}

/**
 * 账号脱敏。移动云盘这边没有能查昵称的接口（试过 /user/info 等，全是「资源不存在」），
 * 而 Authorization 里带的账号就是一个手机号，所以面板默认只显示脱敏串。
 *
 * 0.5.2：按用户要求改成**只保留后四位**（`********1234`）。
 * 以前是「前 3 后 2」（形如 `138******00`），但前 3 位能定位到号段，
 * 用户明确要求「手机号只显示后四位」，这里就只留后四位。
 * ⚠️ 脱敏必须做在**服务端返回的这一层**，界面隐藏不算数（F12 就能看到）。
 */
function maskAccount(value) {
  if (!value) return null
  const text = String(value)
  // 手机号：只露后 4 位，前面全部隐藏
  if (/^\d{11}$/.test(text)) {
    return `${'*'.repeat(text.length - 4)}${text.slice(-4)}`
  }
  if (text.includes('@')) {
    const at = text.indexOf('@')
    const name = text.slice(0, at)
    const domain = text.slice(at)
    const head = name.slice(0, Math.min(2, name.length))
    return `${head}${'*'.repeat(Math.max(1, name.length - head.length))}${domain}`
  }
  if (text.length <= 5) return '*'.repeat(text.length)
  return `${'*'.repeat(text.length - 4)}${text.slice(-4)}`
}

// ------------------------------------------------------------------ 凭据

function dpapi(input, decrypt = false) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Security',
    '$bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())',
    '$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser',
    `$result = [Security.Cryptography.ProtectedData]::${decrypt ? 'Unprotect' : 'Protect'}($bytes, $null, $scope)`,
    '[Console]::Out.Write([Convert]::ToBase64String($result))',
  ].join('; ')
  const executable = join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  )
  const result = spawnSync(executable, ['-NoProfile', '-NonInteractive', '-Command', script], {
    input: input.toString('base64'),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20_000,
  })
  if (result.status !== 0 || !result.stdout?.trim()) {
    throw new Error('Windows 无法访问凭据存储（DPAPI 调用失败）')
  }
  return Buffer.from(result.stdout.trim(), 'base64')
}

/**
 * 凭据存储（0.6.5 重做，问题 4 / 5）。
 *
 * 0.6.2 的现状：
 *   · Windows 走 DPAPI，macOS / Linux 直接明文 JSON（`authorization.json`）；
 *   · 「记住密码」时邮箱密码和登录令牌写在同一个文件里。
 *
 * 0.6.5 起：
 *   · **令牌**和**账号密码**分两个文件存：`authorization.*` 和 `saved-login.*`；
 *     删令牌 / 清授权不会把密码一起带走（反过来也一样）。
 *   · 非 Windows 不再有明文 JSON：`authorization.json` 只作为**旧格式迁移来源**被读一次，
 *     读出来立刻用本机密钥加密写到 `authorization.enc`，再删掉旧文件。
 *   · 首次在非 Windows 上保存凭据时，`status.credentialStorage` 会回报
 *     `{ encrypted:true, backend:'local-key', warning:'当前系统凭据为...' }`，
 *     界面据此在登录页提示「明文存放（本机密钥加密）」的现状。系统凭据库
 *     （Keychain / libsecret / KWallet）在纯 Node 侧没有零依赖的跨平台入口，
 *     所以这里选的是「本机绑定密钥 + scrypt + AES-256-GCM」这一档，并如实告知。
 */
function createCredentialStore(directory, legacyDirectories = []) {
  const windows = process.platform === 'win32'
  const fileName = windows ? 'authorization.dpapi' : 'authorization.enc'
  const legacyPlainName = 'authorization.json'
  const passwordFileName = windows ? 'saved-login.dpapi' : 'saved-login.enc'
  const file = join(directory, fileName)
  const passwordFile = join(directory, passwordFileName)

  const cipher = createLocalCipher({
    directory,
    label: 'credential',
    platform: process.platform,
    wrap: windows ? (value) => dpapi(value) : undefined,
    unwrap: windows ? (value) => dpapi(value, true) : undefined,
  })

  /** 把某个文件解成凭据对象；解不开 / 不存在就返回 null。 */
  function readTokenFrom(target) {
    let bytes
    try {
      bytes = readFileSync(target)
    } catch (error) {
      if (error.code === 'ENOENT') return null
      throw error
    }
    try {
      let text
      if (windows && target.endsWith('.dpapi')) {
        text = dpapi(bytes, true).toString('utf8')
      } else if (target.endsWith('.enc')) {
        text = cipher.decrypt(bytes).toString('utf8')
      } else {
        // 旧版非 Windows 明文 JSON：只读这一次，调用方负责迁移
        text = bytes.toString('utf8')
      }
      const parsed = JSON.parse(text)
      if (!parsed || typeof parsed.authorization !== 'string' || !parsed.authorization) return null
      return {
        authorization: parsed.authorization,
        userDomainId: typeof parsed.userDomainId === 'string' ? parsed.userDomainId : '',
        // 旧文件里可能还带着密码（0.6.1 及以前）：读出来交给调用方，但不再写回去
        legacySavedAccount: typeof parsed.savedAccount === 'string' ? parsed.savedAccount : '',
        legacySavedPassword: typeof parsed.savedPassword === 'string' ? parsed.savedPassword : '',
      }
    } catch {
      // 存储坏了就当没授权，别把整个插件拖死
      return null
    }
  }

  function readPasswordFrom(target) {
    let bytes
    try {
      bytes = readFileSync(target)
    } catch (error) {
      if (error.code === 'ENOENT') return null
      throw error
    }
    try {
      const text = windows ? dpapi(bytes, true).toString('utf8') : cipher.decrypt(bytes).toString('utf8')
      const parsed = JSON.parse(text)
      if (!parsed || typeof parsed.savedAccount !== 'string' || !parsed.savedAccount) return null
      return {
        savedAccount: parsed.savedAccount,
        savedPassword: typeof parsed.savedPassword === 'string' ? parsed.savedPassword : '',
      }
    } catch {
      return null
    }
  }

  function writeEncrypted(target, value) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const payload = Buffer.from(JSON.stringify(value), 'utf8')
    const stored = windows ? dpapi(payload) : cipher.encrypt(payload)
    const temporary = join(directory, randomUUID())
    try {
      writeFileSync(temporary, stored, { mode: 0o600, flag: 'wx' })
      renameSync(temporary, target)
    } finally {
      rmSync(temporary, { force: true })
    }
    tightenPermissions(directory, [target])
  }

  function writeToken(value) {
    const row = {
      authorization: value.authorization,
      userDomainId: typeof value.userDomainId === 'string' ? value.userDomainId : '',
    }
    writeEncrypted(file, row)
  }

  function writePassword(value) {
    if (!value || !value.savedAccount) {
      rmSync(passwordFile, { force: true })
      return
    }
    writeEncrypted(passwordFile, {
      savedAccount: value.savedAccount,
      savedPassword: typeof value.savedPassword === 'string' ? value.savedPassword : '',
    })
  }

  return {
    file,
    passwordFile,
    /** 给 status() 回报用：界面要如实告诉用户凭据是怎么存的。 */
    storageInfo() {
      return {
        encrypted: true,
        backend: windows ? 'dpapi' : 'local-key',
        // 非 Windows：没有系统凭据库那么多保护，仅本机绑定密钥加密
        warning: windows ? '' : '当前系统没有可用的系统凭据库，凭据由本机密钥加密存放（并非系统钥匙串）。',
      }
    },
    read() {
      // ① 新格式（Windows .dpapi / 非 Windows .enc）
      let current = readTokenFrom(file)
      let legacyPlain = null
      if (!current && !windows) {
        // ② 旧版非 Windows 明文 JSON：读出来、立刻加密迁移、删旧文件
        const legacy = join(directory, legacyPlainName)
        current = readTokenFrom(legacy)
        if (current) {
          legacyPlain = legacy
          try {
            writeToken(current)
            rmSync(legacy, { force: true })
          } catch {
            /* 迁移失败下次再试，不影响本次读出 */
          }
        }
      }
      if (!current) {
        // ③ 旧位置（插件改名前叫 dsh-mobile-cloud）
        for (const legacyDir of legacyDirectories) {
          current = readTokenFrom(join(legacyDir, fileName))
          if (current) break
        }
      }
      if (!current) return null

      const stored = readPasswordFrom(passwordFile)
      let savedAccount = stored?.savedAccount ?? ''
      let savedPassword = stored?.savedPassword ?? ''
      if (!stored && current.legacySavedAccount) {
        // 旧文件里密码和令牌同处一处：拆出来单独加密写一份，旧 token 文件下次写时就不带密码了
        savedAccount = current.legacySavedAccount
        savedPassword = current.legacySavedPassword
        try {
          writePassword({ savedAccount, savedPassword })
          writeToken(current)
        } catch {
          /* 写失败也先让本次登录用上 */
        }
      }
      void legacyPlain
      return {
        authorization: current.authorization,
        userDomainId: current.userDomainId,
        savedAccount,
        savedPassword,
      }
    },
    write(value) {
      writeToken(value)
      // 密码只在有账号时落盘；与令牌分文件
      writePassword(value)
    },
    writePasswordOnly(value) {
      writePassword(value)
    },
    clear() {
      rmSync(file, { force: true })
      rmSync(passwordFile, { force: true })
      if (!windows) rmSync(join(directory, legacyPlainName), { force: true })
      // 老位置也一起清掉，否则「清除授权」看起来没生效
      for (const legacyDir of legacyDirectories) {
        rmSync(join(legacyDir, fileName), { force: true })
        rmSync(join(legacyDir, passwordFileName), { force: true })
        if (!windows) rmSync(join(legacyDir, legacyPlainName), { force: true })
      }
    },
    dispose() {
      cipher.dispose()
    },
  }
}

// ------------------------------------------------------------------ Authorization 解析 / 刷新

function decodeAuthorization(authorization) {
  let decoded
  try {
    decoded = Buffer.from(authorization, 'base64').toString('utf8')
  } catch {
    throw new Error('Authorization 不是合法的 base64')
  }
  const firstColon = decoded.indexOf(':')
  const secondColon = firstColon < 0 ? -1 : decoded.indexOf(':', firstColon + 1)
  if (firstColon < 0 || secondColon < 0) {
    throw new Error('Authorization 结构不对，应该是 base64 的 pc:账号:令牌')
  }
  const account = decoded.slice(firstColon + 1, secondColon)
  const tokenPart = decoded.slice(secondColon + 1)
  const fields = tokenPart.split('|')
  const expiration = fields.length >= 4 ? Number(fields[3]) : Number.NaN
  return { account, tokenPart, expiration: Number.isFinite(expiration) ? expiration : null }
}

function readXmlField(xml, tag) {
  const matched = new RegExp(`<${tag}>\\s*([\\s\\S]*?)\\s*</${tag}>`, 'i').exec(xml)
  return matched ? matched[1] : ''
}

/**
 * 解析 139 的时间字段（0.6.6）。
 *
 * `getOutLinkList` 的 `expireTime` / `ctTime` 是**字符串**，而且有两种形态：
 *   · `"20261217192552"` —— 14 位本地时间 `YYYYMMDDHHmmss`；
 *   · `""` —— 没有到期时间（长期有效）。
 * 以前直接 `Number(item.expireTime)` → `NaN` → `0`，所有有时限的分享都被显示成「长期有效」。
 * 这里同时兼容 10 位秒 / 13 位毫秒时间戳和 ISO 字符串，解析不了就回 null（绝不当成 0）。
 */
function parseShareTime(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null
    return value < 1e12 ? Math.trunc(value * 1000) : Math.trunc(value)
  }
  const text = String(value).trim()
  if (!text) return null
  if (/^\d{14}$/.test(text)) {
    const year = Number(text.slice(0, 4))
    const month = Number(text.slice(4, 6)) - 1
    const day = Number(text.slice(6, 8))
    const hour = Number(text.slice(8, 10))
    const minute = Number(text.slice(10, 12))
    const second = Number(text.slice(12, 14))
    const date = new Date(year, month, day, hour, minute, second)
    if (
      date.getFullYear() !== year ||
      date.getMonth() !== month ||
      date.getDate() !== day ||
      date.getHours() !== hour ||
      date.getMinutes() !== minute ||
      date.getSeconds() !== second
    ) {
      return null
    }
    return date.getTime()
  }
  if (/^\d{13}$/.test(text)) return Number(text)
  if (/^\d{10}$/.test(text)) return Number(text) * 1000
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(text)) {
    const ms = new Date(text.replace(' ', 'T')).getTime()
    return Number.isFinite(ms) ? ms : null
  }
  const numeric = Number(text)
  if (Number.isFinite(numeric) && numeric > 0) {
    return numeric < 1e12 ? Math.trunc(numeric * 1000) : Math.trunc(numeric)
  }
  return null
}

/** 把 `getOutLinkList` 的一条记录整理成面板用的行（0.6.6）。 */
function shapeShareRow(item, now = Date.now()) {
  const source = item && typeof item === 'object' ? item : {}
  const expireAtMs = parseShareTime(source.expireTime ?? source.expireAt)
  const createdAtMs = parseShareTime(source.ctTime ?? source.createTime)
  const invalid = Number(source.isOutLinkInvalid) === 1 || source.isOutLinkInvalid === true
  const expired = expireAtMs !== null && expireAtMs < now
  const objType = Number(source.objType)
  return {
    linkId: String(source.linkID ?? source.linkId ?? ''),
    name: String(source.lkName ?? source.name ?? ''),
    url: String(source.url ?? source.linkUrl ?? ''),
    shortUrl: String(source.linkUrlMin ?? ''),
    code: String(source.passwd ?? ''),
    withPassword: Number(source.encrypt) === 1,
    // 0 / null = 长期有效；expireAt 是秒，expireAtMs 是毫秒（界面只用后者）
    expireAt: expireAtMs === null ? null : Math.floor(expireAtMs / 1000),
    expireAtMs,
    expired,
    invalid,
    active: !invalid && !expired,
    // objType：2 = 文件夹，3 = 多文件（批量），其它按文件算
    type: objType === 2 ? 'folder' : 'file',
    fileCount: Number(source.fnum ?? source.count) || 0,
    createdAt: createdAtMs,
    createdAtMs,
    // ⚠️ 刻意不透出 owner / creator：服务端给的是**明文手机号**（自己或分享者），
    // 面板不需要它，绝不能顺手带进 HTTP 响应。
  }
}

// ------------------------------------------------------------------ 分享链接解析（0.6.8 新功能）

/**
 * 从一段「分享链接 + 可能的提取码」里解析出 linkID / 提取码 / 原始 URL。
 *
 * 用户粘贴的形态五花八门，这里尽量兜：
 *   · 完整链接带命名参数：`...?linkID=xxxx&needPassword=true`（网页端就是这么带 linkID 的）
 *   · 路径形态：`/w/i/<id>`、`/m/i/<id>`、`#/w/i/<id>`
 *   · 短链：`/m/i?<token>` —— token 本身当 linkID 兜底（真正解析留给 resolveShareLinkId）
 *   · 纯 linkID / 纯 token
 *   · 提取码：`提取码：abcd`、`提取码 abcd`、`pwd=abcd`、`code: abcd`（4 位字母数字）
 *
 * 纯函数，不联网（短链重定向由 resolveShareLinkId 负责）。
 */
function extractLinkIdFromUrl(url) {
  const text = String(url ?? '')
  if (!text) return ''
  try {
    const parsed = new URL(text)
    const named =
      parsed.searchParams.get('linkID') ||
      parsed.searchParams.get('linkId') ||
      parsed.searchParams.get('linkid')
    if (named) return named
    const pathMatch =
      parsed.pathname.match(/\/(?:w|m|g)\/i\/([A-Za-z0-9_-]{4,})/) ||
      parsed.pathname.match(/\/i\/([A-Za-z0-9_-]{4,})/)
    if (pathMatch) return pathMatch[1]
    if (parsed.hash) {
      const hashMatch =
        parsed.hash.match(/\/(?:w|m)\/i\/([A-Za-z0-9_-]{4,})/) ||
        parsed.hash.match(/[?&](?:linkID|linkId)=([A-Za-z0-9_-]{4,})/)
      if (hashMatch) return hashMatch[1]
    }
    // `/m/i?<token>`：token 是没命名的查询串，当作 linkID 兜底
    if (/\/m\/i\/?$/.test(parsed.pathname) && parsed.search) {
      const token = parsed.search.replace(/^\?/, '').split('&')[0].split('=')[0]
      if (/^[A-Za-z0-9_-]{6,}$/.test(token)) return token
    }
  } catch {
    /* 不是合法 URL，交给下面的兜底 */
  }
  return ''
}

function parseShareLink(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return { linkId: '', passwd: '', url: '' }

  let passwd = ''
  const codeMatch =
    text.match(/提取码\s*[:：]?\s*([A-Za-z0-9]{4})/) ||
    text.match(/(?:pwd|passwd|pass|code|提取码)\s*[=:：]\s*([A-Za-z0-9]{4})/i)
  if (codeMatch) passwd = codeMatch[1]

  let url = ''
  let linkId = ''
  const urlMatch = text.match(/https?:\/\/[^\s]+/)
  if (urlMatch) {
    url = urlMatch[0]
    linkId = extractLinkIdFromUrl(url)
  }
  // 纯 linkID / token（整段就是一个不含空白的编号）
  if (!linkId) {
    const bare = text.replace(/\s+/g, '')
    if (/^[A-Za-z0-9_-]{6,64}$/.test(bare) && !/^https?:/i.test(text)) {
      linkId = bare
    }
  }
  // 万一它藏在别的查询参数文本里（不是标准 URL，或 linkID 在开头）
  if (!linkId) {
    const qm = text.match(/(?:^|[?&\s])(?:linkID|linkId|linkid)=([A-Za-z0-9_-]{4,})/)
    if (qm) linkId = qm[1]
  }
  return { linkId, passwd, url }
}

/**
 * 把「分享者账号」归一成可用的手机号：去掉 +86 前缀和非数字；
 * 脱敏号（含 `*`）不能用，返回空串，交给调用方回退。
 */
function normalizeOwnerAccount(value) {
  let text = String(value ?? '').trim()
  if (!text || text.includes('*')) return ''
  text = text.replace(/^\+?86/, '').replace(/[^\d]/g, '')
  return /^\d{6,}$/.test(text) ? text : ''
}

/** 从「转存任务创建/查询」的响应里抠任务号（不同版本字段位置不一样，尽量兜）。 */
function extractBatchTaskId(json) {
  const data = json?.data ?? {}
  const candidates = [
    data.taskId,
    data.taskID,
    data.createBatchOprTaskRes?.taskID,
    data.createOuterLinkBatchOprTaskRes?.taskID,
    data.createBatchOprTaskRes?.taskId,
    json?.taskId,
  ]
  for (const value of candidates) {
    const text = String(value ?? '').trim()
    if (text) return text
  }
  return ''
}

/** 从转存任务查询响应里取状态（归一成 Succeed / Failed / 其它原样）。 */
function extractBatchTaskStatus(json) {
  const data = json?.data ?? {}
  const info =
    data.batchOprTask ??
    data.queryBatchOprTaskDetailRes?.batchOprTask ??
    data.taskInfo ??
    data.queryOuterLinkBatchOprTaskRes ??
    {}
  const raw = String(
    info.status ?? info.taskStatus ?? info.taskState ?? data.status ?? data.taskStatus ?? '',
  ).trim()
  if (/succe|done|finish|complete/i.test(raw)) return 'Succeed'
  if (/fail|error/i.test(raw)) return 'Failed'
  return raw
}

function extractBatchTaskMessage(json) {
  const data = json?.data ?? {}
  const info =
    data.batchOprTask ??
    data.queryBatchOprTaskDetailRes?.batchOprTask ??
    data.taskInfo ??
    {}
  return String(info.message ?? info.failReason ?? info.errorMsg ?? json?.message ?? json?.desc ?? '').trim()
}

// ------------------------------------------------------------------ 原生文件对话框

const PICKER_TIMEOUT_MS = 5 * 60 * 1000

function powershellPath() {
  return join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  )
}

// 弹系统对话框踩过的坑，一次说清：
//
// 1) **对话框会比浏览器低，用户看不见**。Windows 前台锁定规则不允许后台进程抢焦点，
//    SetForegroundWindow 直接返回 False。做法：对话框一出来就 SetWindowPos(HWND_TOPMOST)
//    顶上去；因为 ShowDialog 是模态的，得靠 WinForms Timer 在模态消息循环里抢。
//    （实测 z 序：修复前「对话框 54 / DSH 45」，修复后「对话框 13 / DSH 57」。）
// 2) **千万别给对话框传一个 1x1 的 helper 窗体当 owner**。WinForms 会把对话框
//    **居中到 owner 上**，owner 在 (0,0) 就导致对话框被挤到屏幕左上角、大半在屏幕外
//    —— 用户看到的就是「左上角一块白色长方形」，而且完全不像正常的文件对话框。
//    所以这里**不加 owner**：ShowDialog() 让系统自己居中。
//    （实测：RECT L=220 T=161 W=664 H=572，1536x864 屏幕上完全可见。）
// 3) **定时器要耐心**。早期版本只找 6 秒，机器一忙对话框还没出来就放弃了，
//    于是「第一次能弹、后面点几次才出来」。现在最多找 60 秒，出现后再顶住约 3 秒。
// 4) **路径不能用管道明文回传**。PowerShell 写管道用控制台代码页（国区 GBK），
//    Node 按 UTF-8 解会乱码 —— 文件名一带中文就废。所以用 base64（纯 ASCII）。
const PICKER_PRELUDE = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms | Out-Null
Add-Type -AssemblyName System.Drawing | Out-Null
Add-Type -Namespace MC -Name Win -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
[DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
[DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr hWnd, System.Text.StringBuilder s, int n);
public delegate bool EnumProc(IntPtr h, IntPtr l);
[DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
'@

$script:me = [uint32][System.Diagnostics.Process]::GetCurrentProcess().Id
$script:TOPMOST = [IntPtr]::new([int64](-1))
$script:FLAGS = 0x0001 -bor 0x0002 -bor 0x0010 -bor 0x0040

function Set-MyTopmost([IntPtr]$h) {
  if ($h -eq [IntPtr]::Zero) { return }
  [void][MC.Win]::SetWindowPos($h, $script:TOPMOST, 0, 0, 0, 0, $script:FLAGS)
  $fg = [MC.Win]::GetForegroundWindow()
  $fgPid = 0
  $fgTid = [MC.Win]::GetWindowThreadProcessId($fg, [ref]$fgPid)
  $curTid = [MC.Win]::GetCurrentThreadId()
  $attached = $false
  if ($fgTid -ne 0 -and $fgTid -ne $curTid) {
    $attached = [MC.Win]::AttachThreadInput($curTid, $fgTid, $true)
  }
  try {
    [void][MC.Win]::SetForegroundWindow($h)
  } finally {
    if ($attached) { [void][MC.Win]::AttachThreadInput($curTid, $fgTid, $false) }
  }
}

# 本进程当前开着的那个 #32770 对话框（OpenFileDialog / FolderBrowserDialog 都是这个类）
function Get-MyDialog {
  $script:hit = [IntPtr]::Zero
  $cb = [MC.Win+EnumProc]{
    param([IntPtr]$h, [IntPtr]$l)
    $p = 0
    [void][MC.Win]::GetWindowThreadProcessId($h, [ref]$p)
    if ($p -eq $script:me) {
      $sb = New-Object System.Text.StringBuilder 64
      [void][MC.Win]::GetClassNameW($h, $sb, 64)
      if ($sb.ToString() -eq '#32770') { $script:hit = $h; return $false }
    }
    return $true
  }
  [void][MC.Win]::EnumWindows($cb, [IntPtr]::Zero)
  return $script:hit
}

$script:ticks = 0
$script:pushed = 0
$script:timer = New-Object System.Windows.Forms.Timer
$script:timer.Interval = 150
$script:timer.Add_Tick({
  $script:ticks = $script:ticks + 1
  $h = Get-MyDialog
  if ($h -ne [IntPtr]::Zero) {
    Set-MyTopmost $h
    $script:pushed = $script:pushed + 1
    if ($script:pushed -ge 20) { $script:timer.Stop() }
  } elseif ($script:ticks -ge 400) {
    $script:timer.Stop()
  }
})
$script:timer.Start()

$emit = { param($p) [Console]::Out.WriteLine([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($p))) }
`

const PICKER_FILES = `${PICKER_PRELUDE}
$d = New-Object System.Windows.Forms.OpenFileDialog
$d.AutoUpgradeEnabled = $true
$d.Title = '选择要上传到移动云盘的文件（可多选）'
$d.Multiselect = $true
$d.CheckFileExists = $true
$r = $d.ShowDialog()
$script:timer.Stop()
if ($r -eq [System.Windows.Forms.DialogResult]::OK) {
  foreach ($f in $d.FileNames) { & $emit $f }
}
`

const PICKER_FOLDER = `${PICKER_PRELUDE}
$d = New-Object System.Windows.Forms.FolderBrowserDialog
$d.Description = '选择要上传到移动云盘的文件夹'
$d.ShowNewFolderButton = $false
$r = $d.ShowDialog()
$script:timer.Stop()
if ($r -eq [System.Windows.Forms.DialogResult]::OK) { & $emit $d.SelectedPath }
`

/**
 * 选「下载目录」专用的对话框。
 *
 * 和上传那个分开：文案不同，而且这里允许「新建文件夹」——
 * 用户选下载目录时往往是想就地建一个，不给这个按钮反而别扭。
 */
const PICKER_DOWNLOAD_DIR = `${PICKER_PRELUDE}
$d = New-Object System.Windows.Forms.FolderBrowserDialog
$d.Description = '选择文件下载到本地的目录'
$d.ShowNewFolderButton = $true
$r = $d.ShowDialog()
$script:timer.Stop()
if ($r -eq [System.Windows.Forms.DialogResult]::OK) { & $emit $d.SelectedPath }
`

/**
 * 弹系统原生的「打开文件 / 选择文件夹」对话框，返回选中的真实路径。
 * 走的是宿主端进程，所以拿到的是磁盘真实路径 —— 上传时直接从磁盘流式读，
 * 不用把文件内容先搬到浏览器再搬回来。
 */
function pickLocalPaths(mode) {
  if (!windows) {
    return Promise.reject(new Error('原生文件对话框目前只支持 Windows，请直接手填路径'))
  }
  const script =
    mode === 'download-dir' ? PICKER_DOWNLOAD_DIR : mode === 'folder' ? PICKER_FOLDER : PICKER_FILES
  return new Promise((resolvePick, rejectPick) => {
    const child = spawn(powershellPath(), ['-NoProfile', '-STA', '-Command', script], {
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* 已经退了 */
      }
      rejectPick(new Error('等待选择超时（5 分钟）'))
    }, PICKER_TIMEOUT_MS)

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      rejectPick(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0 && !stdout.trim()) {
        rejectPick(new Error(`对话框异常退出（code=${code}）：${stderr.trim().slice(0, 300) || '无输出'}`))
        return
      }
      const paths = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          try {
            return Buffer.from(line, 'base64').toString('utf8')
          } catch {
            return line // 万一不是 base64，原样返回也好过直接丢掉
          }
        })
        .filter(Boolean)
      resolvePick(paths)
    })
  })
}

/** 递归列出本地目录，用来做「上传整个文件夹」 */
async function walkLocal(dir, prefix, tree, depth = 0) {
  if (depth > 32) throw new Error('本地目录层级过深，已中止')
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(dir, entry.name)
    const relative = prefix ? join(prefix, entry.name) : entry.name
    if (entry.isDirectory()) {
      tree.dirs.push(relative)
      await walkLocal(full, relative, tree, depth + 1)
    } else if (entry.isFile()) {
      let size = 0
      try {
        size = statSync(full).size
      } catch {
        continue // 读不到就跳过，别让一个坏文件毁掉整次上传
      }
      tree.files.push({ local: full, relative, size })
    }
  }
}

// ------------------------------------------------------------------ 本机定位

/**
 * 在系统文件管理器里定位一个本机路径（「传输记录 → 定位」用）。
 *
 * 🔴 0.4.4 修的就是这里 —— 用户报「下载定位无效 / 点定位打不开文件资源管理器」。
 *
 * 老写法是 `spawn('explorer.exe', ['/select,' + p])`，**默认 quoted 模式**。
 * Node 在 Windows 上拼命令行时会把「含空格」的每个参数再包一层引号，
 * 于是 `/select,C:\a b\x.txt` 变成 `"/select,C:\a b\x.txt"` ——
 * explorer 看到的是「一个带引号的斜杠命令」，认不出来，就退化成打开「文档」。
 * 也就是说：**只要路径里有一个空格，定位就失效**，而下载目录名/文件名太常见了。
 *
 * 实测（真实 explorer.exe，用窗口标题判断落在哪个目录）：
 *
 *   | 写法                                              | 带空格的路径 |
 *   | ---                                               | ---          |
 *   | `[ '/select,' + p ]`（默认 quoting，老代码）        | ❌ 打开「文档」 |
 *   | `[ '/select,', p ]`（两个参数，默认 quoting）        | ✅          |
 *   | `[ '/select,' + p ]` + windowsVerbatimArguments    | ✅          |
 *   | `[ '/select,"' + p + '"' ]` + windowsVerbatimArguments | ✅ 最稳 |
 *
 * 现在统一用**verbatim + 自己加引号**：命令行长什么样完全由我们决定，
 * 不依赖 Node 的 quoting 规则，空格 / 逗号 / 中文 / `&` 都验证过。
 *
 * 🔴 0.5.2：verbatim 模式下 Node **不做任何转义**，引号就是唯一边界，
 * 所以 `value` 里出现 `"` 就能闭合引号往命令行里塞参数。这里在拼之前
 * 调 assertLocatablePath() 直接拒绝（Windows 文件名禁 `"`，不需要绕）。
 *
 * 目录（下载文件夹任务）就只打开目录本身，不做 /select。
 * 路径不存在时当作失败抛出去，让界面报「文件可能已被移动」。
 */
function explorerLocateArgs(value, isDirectory) {
  // 双引号 / 控制字符会破坏 verbatim 命令行边界 —— 直接拒绝，不做转义。
  const safe = assertLocatablePath(value)
  const quoted = `"${safe}"`
  return {
    args: isDirectory ? [quoted] : [`/select,${quoted}`],
    options: { windowsVerbatimArguments: true },
  }
}

function revealLocalPath(target) {
  const value = typeof target === 'string' ? target.trim() : ''
  if (!value) throw new Error('没有可定位的本机路径')
  // ⚠️ 先校验命令行边界，再碰文件系统：含 " 或控制字符的路径直接拒绝，
  // 绝不走到 spawn（explorerLocateArgs 里还有一道，两处都兜着）。
  assertLocatablePath(value)
  if (!existsSync(value)) throw new Error(`本机上找不到这个路径：${value}`)

  let isDirectory = false
  try {
    isDirectory = statSync(value).isDirectory()
  } catch (error) {
    throw new Error(`读取路径失败：${errorMessage(error)}`)
  }

  if (!windows) {
    throw new Error('本地文件定位目前只支持 Windows')
  }

  // 用 spawn 而不是 spawnSync：explorer 自己会立刻返回，不用等它寿终正寝。
  const { args, options } = explorerLocateArgs(value, isDirectory)
  try {
    const child = spawn('explorer.exe', args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
      ...options,
    })
    child.on('error', () => {
      /* 界面拿不到这个回调，错误记录在下面 try 之外也不影响主流程 */
    })
    child.unref()
  } catch (error) {
    throw new Error(`打开资源管理器失败：${errorMessage(error)}`)
  }
  return { path: value, isDirectory }
}

// ------------------------------------------------------------------ 网盘路径反查

/**
 * 按 fileId 反查它在网盘里的**完整路径**（0.4.5 第 1 条）。
 *
 * 为什么需要它：上传记录只记了 `parentFileId`，而 `parentPath` 在很多记录里是 null
 * （老记录 / 拖拽上传 / 服务端没回名字）。界面拿不到层级名就只能退回根目录 ——
 * 照片明明在 `/Windows/实验/.../第一周实验结果` 里，点「定位」却跳回 `/`，
 * 用户看到的就是「传输记录里定位不到上传的图片」。
 *
 * 网盘**没有**「按 id 反查路径」的接口（试过 `/file/getPath`、`/file/path`，
 * 全是「资源不存在」），所以只能自己从根往下找：
 *
 *   · BFS 逐层展开，一层的目录并发地问（默认 8 个一批）；
 *   · 每一层都检查「目标 id 是不是当前目录的子项」，是就立刻返回整条 trail；
 *   · 限制深度（默认 6 层）和目录数，网络抖动时也只是「查不到」，不会卡死。
 *
 * 🔴 trail **包含目标这一级**。调用方传的是 `parentFileId`（文件所在的目录），
 * 它要的路径末级就是那个目录本身。早先漏掉自己那一级，界面就会少铺一层、
 * 又掉回上一级 —— 那正是「定位不到」的症状。
 *
 * 返回 `{ path: '/Windows/实验/第一周实验结果', trail: [{ id, name }, ...] }` 或 `null`。
 * 提取成顶层纯函数是为了能单测（不用造一套凭据去测 BFS）。
 */
async function resolveRemotePathBfs(targetFileId, options = {}) {
  const wanted = String(targetFileId ?? '').trim()
  if (!wanted || wanted === ROOT_ID) return null
  const lister = typeof options.listFiles === 'function' ? options.listFiles : null
  if (!lister) return null

  const pageSize = Math.max(1, Math.min(200, Number(options.pageSize) || LIST_PAGE_SIZE))
  const maxDepth = Math.max(1, Math.min(12, Number(options.maxDepth) || 6))
  const concurrency = Math.max(1, Math.min(16, Number(options.concurrency) || 8))

  /** 列出某个目录下的全部子项（自动翻页，最多 6 页防打转）。 */
  async function childrenOf(parentId) {
    const out = []
    let cursor = ''
    let pages = 0
    do {
      const page = await lister(parentId, cursor, pageSize, { force: true })
      const items = page && Array.isArray(page.items) ? page.items : []
      for (const item of items) out.push(item)
      cursor = (page && page.nextCursor) || ''
      pages += 1
    } while (cursor && pages < 6)
    return out
  }

  let frontier = [{ id: ROOT_ID, trail: [] }]
  for (let depth = 0; depth < maxDepth; depth += 1) {
    const next = []
    for (let start = 0; start < frontier.length; start += concurrency) {
      const slice = frontier.slice(start, start + concurrency)
      const results = await Promise.all(slice.map(async (node) => {
        try {
          return { node, kids: await childrenOf(node.id) }
        } catch {
          return { node, kids: [] }
        }
      }))
      for (const { node, kids } of results) {
        for (const kid of kids) {
          const trail = node.trail.concat([{ id: kid.id, name: kid.name }])
          if (kid.id === wanted) {
            return { path: '/' + trail.map((entry) => entry.name).join('/'), trail }
          }
          if (kid.type === 'folder') next.push({ id: kid.id, trail })
        }
      }
    }
    if (!next.length) break
    frontier = next
  }
  return null
}

// 给测试用：只导出纯函数，不导出任何凭据/客户端。
export const __test = {
  cleanParentPath,
  explorerLocateArgs,
  resolveRemotePathBfs,
  // 0.5.2 安全加固：路径穿越 + 命令行边界
  safeJoin,
  isInside,
  safeFileName,
  safeRelativeName,
  // 0.6.8：真实路径（realpath）越界校验，文件夹下载用
  ensureDirInsideReal,
  realPathInside,
  normalizeRealPath,
  assertLocatablePath,
  COLLECT_ROOT,
  maskAccount,
  // 0.6.5：凭据/传输记录的本机加密 + per-request 令牌定长比较
  createCredentialStore,
  tokenMatches,
  // 0.6.6：分享列表时间解析 / 行整形（纯函数）
  parseShareTime,
  shapeShareRow,
  // 0.6.8：分享链接解析（纯函数）
  parseShareLink,
  extractLinkIdFromUrl,
  normalizeOwnerAccount,
}

// ------------------------------------------------------------------ 客户

function createClient(store, logger, config) {
  let credential = store.read()
  let host = null
  /** host 解析的 in-flight 去重：/status 与 /list 同时进来时只问一次 route policy。 */
  let hostPromise = null
  let quirkNoUserDomainId = false
  /**
   * 0.6.7：刚创建出来的文件夹 id 短期记住（2 分钟）。
   *
   * 139 的列表有索引滞后：`/file/create` 成功之后紧接着列父目录，可能还看不到新文件夹。
   * 以前 `ensureFolder` 每次都信列表，于是同一批上传里 `/mkdir-path` 建「A」之后再建「A/B」，
   * 第二次又把「A」识别成不存在并 `force_rename` 再建一个「A」—— 根目录出现两个同名文件夹，
   * 内层内容跑进复制出来的那个里。
   * 现在新创建的目录先登记在这里，同一批后续请求直接复用；用户显式改名/移动/删除/新建时清空。
   */
  const recentFolders = createCache(2 * 60 * 1000, 200)
  const ensureFolderInflight = new Map()
  /** /status 的容量短缓存：页面刷新 / 多次进状态页时不必每次都打容量接口。写操作后清空。 */
  const statusQuotaCache = createCache(30 * 1000, 4)
  let statusQuotaKey = ''
  /**
   * 这一实例的「默认下载目录」（0.6.5）。
   * config.downloadDir 可覆盖（下载集中到别的盘 / 测试隔离用）；否则用 DEFAULT_DOWNLOAD_DIR。
   */
  const defaultDownloadDir = typeof config?.downloadDir === 'string' && config.downloadDir.trim()
    ? resolve(config.downloadDir.trim())
    : DEFAULT_DOWNLOAD_DIR

  /**
   * 0.6.7：把 putRange 的两个逃生门接到 config，默认都关。
   *
   * 以前 transfer.js 里写好了 options.allowAnyUploadHost / options.allowInsecureUploads，
   * 但 index.js 从没把 config 传下去 —— 用户在 cordis.patch.yml 里配了也绕不过白名单。
   * 现在照原样透传（只在显式 true 时生效，字符串 "true" 不算，避免配置写错悄悄放开）。
   *   · allowAnyUploadHost：放行 139 之外的 https 分片 host（只建议排障时短暂打开）；
   *   · allowInsecureUploads：放行 http 分片（明文上传，联调才用）。
   * 两者是独立的闸：只开一个不会同时绕过另一道。
   */
  const uploadOptions = {
    allowAnyUploadHost: config?.allowAnyUploadHost === true,
    allowInsecureUploads: config?.allowInsecureUploads === true,
    // 0.6.8 问题 2：分片 PUT 的空闲超时（默认 120s）与单分片重试次数。
    // 传 0 / 负数 = 关闭超时（逃生门，仅排障用）。
    idleTimeoutMs:
      config?.uploadIdleTimeoutMs === undefined
        ? undefined
        : Number(config.uploadIdleTimeoutMs),
    partRetry:
      config?.uploadPartRetry === undefined ? undefined : Number(config.uploadPartRetry),
  }
  /** 0.6.8 问题 2：下载侧的空闲超时（默认 120s，传 0/负数关闭）。 */
  const downloadIdleOption =
    config?.downloadIdleTimeoutMs === undefined ? undefined : Number(config.downloadIdleTimeoutMs)

  function current() {
    return credential
  }

  /**
   * 写凭据（0.6.5：令牌与密码分开落盘）。
   *
   * 🔴 这里必须**保住已保存的账号密码**：令牌自动续期（ensureFresh）和扫码登录
   * 都会调 update({authorization,...})，如果直接整条覆盖，用户勾过的「记住密码」
   * 会在 15 天后自动续期那一刻被静默清掉 —— 界面还显示「已保存」，登录页却没了。
   * 所以 next 里没写 saved* 字段时，沿用内存里已有值；显式传 null 才是清除。
   */
  function update(next) {
    const before = credential || {}
    const merged = { ...(next ?? {}) }
    const keep = (field) => {
      if (Object.prototype.hasOwnProperty.call(merged, field)) return
      if (credential && typeof credential[field] === 'string') merged[field] = credential[field]
    }
    keep('savedAccount')
    keep('savedPassword')
    credential = merged
    store.write(merged)
    quirkNoUserDomainId = false
    if (
      String(before.authorization || '') !== String(merged.authorization || '') ||
      String(before.userDomainId || '') !== String(merged.userDomainId || '')
    ) {
      recentFolders.clear()
      statusQuotaCache.clear()
      statusQuotaKey = ''
      host = null
      hostPromise = null
    }
  }

  function forget() {
    credential = null
    store.clear()
    host = null
    hostPromise = null
    recentFolders.clear()
    ensureFolderInflight.clear()
    statusQuotaCache.clear()
    statusQuotaKey = ''
  }

  /** 只改「记住密码」那一半（删掉密码但保留令牌时用）。 */
  function forgetSavedPassword() {
    if (credential) {
      credential = { ...credential, savedAccount: '', savedPassword: '' }
    }
    store.writePasswordOnly(null)
  }

  function assertAuthorized() {
    if (!credential?.authorization) {
      throw new Error('还没有登录。请打开「移动云盘」面板，用扫码或账号密码登录。')
    }
    return credential
  }

  /** 令牌快到期（<15 天）就换新的，跟 OpenList 一个判断 */
  async function ensureFresh() {
    const value = assertAuthorized()
    const info = decodeAuthorization(value.authorization)
    if (info.expiration !== null) {
      const remaining = info.expiration - Date.now()
      if (remaining < 0) throw new Error('登录已过期，请重新登录')
      if (remaining > 15 * 24 * 60 * 60 * 1000) return value
    }
    const body =
      `<root><token>${info.tokenPart}</token><account>${info.account}</account><clienttype>656</clienttype></root>`
    const response = await fetch(REFRESH_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/xml' },
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    const xml = await response.text()
    if (readXmlField(xml, 'return') !== '0') {
      throw new Error(`刷新授权失败：${readXmlField(xml, 'desc') || xml.slice(0, 200)}`)
    }
    const token = readXmlField(xml, 'token')
    if (!token) throw new Error('刷新授权失败：返回里没有 token')
    const next = {
      authorization: Buffer.from(`pc:${info.account}:${token}`, 'utf8').toString('base64'),
      userDomainId: value.userDomainId,
    }
    update(next)
    logger?.info?.('mobile-cloud: 授权已自动续期')
    return next
  }

  function buildHeaders(bodyString, personal) {
    const timestamp = formatTimestamp()
    const randStr = randomString(16)
    const sign = calcSign(bodyString, timestamp, randStr)
    const base = {
      accept: 'application/json, text/plain, */*',
      'content-type': 'application/json;charset=UTF-8',
      authorization: `Basic ${assertAuthorized().authorization}`,
      'mcloud-channel': '1000101',
      'mcloud-client': '10701',
      'mcloud-sign': `${timestamp},${randStr},${sign}`,
      'mcloud-version': '7.14.0',
      'x-deviceinfo': '||9|7.14.0|chrome|120.0.0.0|||windows 10||zh-CN|||',
      'x-huawei-channelsrc': '10000034',
      'x-inner-ntwk': '2',
      'x-m4c-caller': 'PC',
      'x-m4c-src': '10002',
      'x-svctype': '1',
    }
    if (!personal) {
      return {
        ...base,
        'cms-device': 'default',
        origin: 'https://yun.139.com',
        referer: 'https://yun.139.com/w/',
        'inner-hcy-router-https': '1',
      }
    }
    return {
      ...base,
      caller: 'web',
      'cms-device': 'default',
      'mcloud-route': '001',
      'x-yun-api-version': 'v1',
      'x-yun-app-channel': '10000034',
      'x-yun-channel-source': '10000034',
      'x-yun-client-info':
        '||9|7.14.0|chrome|120.0.0.0|||windows 10||zh-CN|||dW5kZWZpbmVk||',
      'x-yun-module-type': '100',
      'x-yun-svc-type': '1',
    }
  }

  /**
   * 发一个带签名的请求。
   * 签名和 body 一定来自同一个字符串 —— 这是这个接口唯一容易踩的坑。
   *
   * 网络层带重试：移动云盘偶发 ECONNRESET / 超时 / 5xx，以前一抖就把
   * 「fetch failed」原样抛给界面（目录加载不出来、删除失败都是它）。
   * 只对**瞬时错误**重试；业务错误（success:false）立即抛出，不浪费用户时间。
   */
  async function call(url, payload, { personal = true, signal } = {}) {
    const bodyString = JSON.stringify(payload ?? {})

    let lastError = null
    for (let attempt = 1; attempt <= MCLOUD_RETRY_ATTEMPTS; attempt += 1) {
      try {
        /**
         * 🔴 每次尝试都要重新生成 `mcloud-sign`（0.6.6）。
         *
         * 139 会拒绝复用同一个签名的第二次请求（重放校验）：同一份 headers 再发一次，
         * 服务端必回「签名校验失败」。以前 headers 建在循环外，所以：
         *   · 任何一次真实重试（5xx / 429 / 网络抖动）第二次都会变成「签名校验失败」；
         *   · 业务鉴权失败又没被 isPermanentError 认出来，重试一次后原始原因
         *     「鉴权失效」就被盖成了「签名校验失败」。
         * 现在时间戳 + rand + sign 每次现算，body 仍是同一个字符串。
         */
        const headers = buildHeaders(bodyString, personal)
        const response = await fetch(url, {
          method: 'POST',
          headers,
          body: bodyString,
          signal: signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        })

        // 5xx / 429 属于「待会儿再试可能就好」，值得重试
        if ((response.status >= 500 || response.status === 429) && attempt < MCLOUD_RETRY_ATTEMPTS) {
          lastError = new Error(`移动云盘暂时不可用（HTTP ${response.status}）`)
          await sleep(MCLOUD_RETRY_DELAY_MS * attempt)
          continue
        }

        const text = await response.text()
        let json = null
        try {
          json = JSON.parse(text)
        } catch {
          throw new Error(`移动云盘返回了非 JSON 内容（HTTP ${response.status}）：${text.slice(0, 200)}`)
        }
        if (json && json.success === false) {
          // 业务错误：重试没用，直接抛。
          const detail = String(json?.data?.result?.resultDesc ?? '').trim()
          const base = String(json.message || json.code || '移动云盘拒绝了这次请求')
          const error = new Error(detail && !base.includes(detail) ? `${base}：${detail}` : base)
          error.code = String(json.code ?? '')
          error.permanent = true
          throw error
        }
        return json
      } catch (error) {
        lastError = error
        if (isPermanentError(error) || attempt >= MCLOUD_RETRY_ATTEMPTS) {
          // 三次都失败：把真正的原因翻出来，别只给一句 "fetch failed"。
          if (/fetch failed/i.test(errorMessage(error))) {
            throw new Error(`连不上移动云盘（已重试 ${attempt} 次）：${describeFetchError(error)}`)
          }
          throw error
        }
        logger?.warn?.(`mobile-cloud: 第 ${attempt} 次请求失败，准备重试（${describeFetchError(error)}）`)
        await sleep(MCLOUD_RETRY_DELAY_MS * attempt)
      }
    }
    throw lastError ?? new Error('移动云盘请求失败')
  }

  function personalUrl(pathname) {
    if (!host) throw new Error('移动云盘 host 还没解析出来')
    return host + pathname
  }

  async function resolveHost() {
    const value = assertAuthorized()
    const account = decodeAuthorization(value.authorization).account
    try {
      const json = await call(
        `${USER_HOST}/user/route/qryRoutePolicy`,
        {
          userInfo: { userType: 1, accountType: 1, accountName: account },
          modAddrType: 1,
        },
        { personal: false },
      )
      const list = json?.data?.routePolicyList
      if (Array.isArray(list)) {
        for (const item of list) {
          if (item?.modName === 'personal' && typeof item.httpsUrl === 'string' && item.httpsUrl) {
            host = item.httpsUrl.replace(/\/+$/, '')
            logger?.info?.(`mobile-cloud: 个人云 host = ${host}`)
            return host
          }
        }
      }
    } catch (error) {
      logger?.warn?.(`mobile-cloud: 路由查询失败，回落到默认 host（${errorMessage(error)}）`)
    }
    host = FALLBACK_PERSONAL_HOST
    return host
  }

  async function ensureHost() {
    if (host) return host
    if (!hostPromise) {
      const pending = resolveHost()
        .then((resolved) => {
          if (hostPromise === pending) hostPromise = null
          return resolved
        })
        .catch((error) => {
          if (hostPromise === pending) hostPromise = null
          throw error
        })
      hostPromise = pending
    }
    await hostPromise
    return host
  }

  async function withHostRetry(operation) {
    await ensureHost()
    try {
      return await operation()
    } catch (error) {
      // host 可能是过期的路由，重解析一次再试
      const message = errorMessage(error)
      if (/host|404|not found|权限|无效/i.test(message)) {
        host = null
        await ensureHost()
        return await operation()
      }
      throw error
    }
  }

  // ---------------------------------------------------------- 具体接口

  const listCache = createCache(LIST_CACHE_TTL_MS, LIST_CACHE_MAX)
  /** 同一目录同一时刻只打一次上游（左侧树和右侧列表首屏常常同时要根目录）。 */
  const listInflight = new Map()
  let listCacheEpoch = 0

  async function listFiles(parentFileId, cursor = '', pageSize = LIST_PAGE_SIZE, { force = false } = {}) {
    const key = `${parentFileId || ROOT_ID}|${cursor || ''}|${clampPageSize(pageSize)}`
    if (!force) {
      const cached = listCache.get(key)
      if (cached) return cached
    }
    if (listInflight.has(key)) return listInflight.get(key)
    const epochAtStart = listCacheEpoch
    const pending = withHostRetry(async () => {
        // ⚠️ 不要带 imageThumbnailStyleList！
        // 实测：100 张图的目录带上它，服务端 3 秒直接 ECONNRESET；不带它虽然也要 6 秒但能成功。
        // 而且本插件的界面根本不显示缩略图 —— 纯纯的无谓负担。
        const json = await call(personalUrl('/file/list'), {
          orderBy: 'updated_at',
          orderDirection: 'DESC',
          pageInfo: { pageCursor: cursor || '', pageSize: clampPageSize(pageSize) },
          parentFileId: parentFileId || ROOT_ID,
        })
        const items = Array.isArray(json?.data?.items) ? json.data.items : []
        return {
          items: items.map((item) => ({
            id: String(item.fileId ?? ''),
            name: String(item.name ?? ''),
            size: Number(item.size ?? 0),
            type: String(item.type ?? '').toLowerCase() === 'folder' ? 'folder' : 'file',
            updatedAt: String(item.updatedAt ?? ''),
            thumbnail: null,
          })),
          nextCursor: json?.data?.nextPageCursor ? String(json.data.nextPageCursor) : null,
        }
      })
      .then((result) => {
        // 请求在飞期间发生过写操作（invalidateListings）就不要把旧结果写回缓存
        if (epochAtStart === listCacheEpoch) listCache.set(key, result)
        return result
      })
      .finally(() => {
        if (listInflight.get(key) === pending) listInflight.delete(key)
      })
    listInflight.set(key, pending)
    return pending
  }

  /** 任何会改动网盘内容的操作之后，缓存一律作废（宁可多拉一次，也不能给旧数据）。 */
  function invalidateListings() {
    listCacheEpoch += 1
    listCache.clear()
    // 写操作之前已经在飞的列表请求拿的是旧数据，别再让写操作之后的新请求并进去
    listInflight.clear()
    // 容量也会跟着变（上传占空间等），别让 /status 30 秒缓存回旧数字
    statusQuotaCache.clear()
    statusQuotaKey = ''
  }

  async function getDownloadUrl(fileId) {
    return withHostRetry(async () => {
      const json = await call(personalUrl('/file/getDownloadUrl'), { fileId })
      const data = json?.data ?? {}
      if (data.cdnSwitch && data.cdnUrl) return String(data.cdnUrl)
      if (data.url) return String(data.url)
      if (data.cdnUrl) return String(data.cdnUrl)
      throw new Error('移动云盘没有返回下载直链')
    })
  }

  async function makeDir(parentFileId, dirName) {
    recentFolders.clear()
    try {
      return await withHostRetry(() =>
        call(personalUrl('/file/create'), {
          parentFileId: parentFileId || ROOT_ID,
          name: dirName,
          description: '',
          type: 'folder',
          fileRenameMode: 'force_rename',
        }),
      )
    } finally {
      invalidateListings()
    }
  }

  async function renameNode(fileId, nextName) {
    recentFolders.clear()
    try {
      return await withHostRetry(() =>
        call(personalUrl('/file/update'), { fileId, name: nextName, description: '' }),
      )
    } finally {
      invalidateListings()
    }
  }

  async function moveNodes(fileIds, toParentFileId) {
    recentFolders.clear()
    try {
      return await withHostRetry(() =>
        call(personalUrl('/file/batchMove'), {
          fileIds: fileIds.map(String),
          toParentFileId: toParentFileId || ROOT_ID,
        }),
      )
    } finally {
      invalidateListings()
    }
  }

  async function removeNodes(fileIds) {
    recentFolders.clear()
    try {
      return await withHostRetry(() =>
        call(personalUrl('/recyclebin/batchTrash'), { fileIds: fileIds.map(String) }),
      )
    } finally {
      invalidateListings()
    }
  }

  /**
   * 复制（0.6.0）—— 命令栏的「复制 → 粘贴」用它。
   *
   * 实测（真实账号）：
   *   · `/file/batchCopy` 是**异步任务**，回 `{ taskId }`，文件不是立刻出现；
   *   · 之后要轮询 `/task/get` 到 `data.taskInfo.status === 'Succeed'`；
   *   · `toParentFileId` 是目标目录 id（根目录就是 `/`）。
   *
   * 所以这里「等任务到终态」再返回：界面上的「粘贴」必须等它真落地，
   * 否则用户粘完立刻刷新会看不到副本（139 本来就有索引滞后）。
   * 轮询上限 30 秒 —— 超过就当作后台还在跑，别把界面卡死。
   */
  async function copyNodes(fileIds, toParentFileId) {
    recentFolders.clear()
    const ids = (Array.isArray(fileIds) ? fileIds : []).map(String).filter(Boolean)
    if (!ids.length) throw new Error('fileIds 不能为空')
    const target = String(toParentFileId || ROOT_ID)
    let taskId = ''
    try {
      const json = await withHostRetry(() =>
        call(personalUrl('/file/batchCopy'), { fileIds: ids, toParentFileId: target }),
      )
      const data = json?.data
      taskId = Array.isArray(data) ? String(data[0] || '') : String(data?.taskId ?? '')
    } finally {
      invalidateListings()
    }
    if (!taskId) return { taskId: '', settled: true }
    for (let attempt = 0; attempt < 15; attempt += 1) {
      await sleep(1000)
      try {
        const json = await withHostRetry(() => call(personalUrl('/task/get'), { taskId }))
        const status = String(json?.data?.taskInfo?.status ?? json?.data?.status ?? '')
        if (status === 'Succeed') {
          invalidateListings()
          return { taskId, settled: true, status }
        }
        if (status === 'Failed') {
          invalidateListings()
          throw new Error(json?.data?.taskInfo?.message || '复制失败（服务端任务未完成）')
        }
      } catch (error) {
        // 轮询失败不代表复制失败：网络抖一下就继续问
        if (/复制失败/.test(errorMessage(error))) throw error
      }
    }
    /**
     * ⚠️ 这里返回的 `settled: false` 必须被界面认真对待（0.6.1 问题 2）：
     * 大文件夹复制会超过这 15 秒，任务只是**还在跑**，不是完成。
     * 所以把 taskId 交回去，让前端接着用 /copy/status 轮询到终态。
     */
    invalidateListings()
    return { taskId, settled: false }
  }

  /**
   * 查一次复制任务的状态（0.6.1 问题 2）。
   *
   * 0.6.0 的 copyNodes() 只等 15 秒就返回 `settled:false`，而界面把它当成功，
   * 大目录复制超时后会显示「已粘贴」——之后服务端失败也不再提示。
   * 现在前端拿到 taskId 后接着轮询这条路由，只有 Succeed 才算成功、Failed 明确报错。
   */
  async function copyTaskStatus(taskId) {
    const id = String(taskId || '').trim()
    if (!id) throw new Error('taskId 不能为空')
    const json = await withHostRetry(() => call(personalUrl('/task/get'), { taskId: id }))
    const info = json?.data?.taskInfo ?? {}
    const status = String(info.status ?? json?.data?.status ?? '')
    const message = String(info.message ?? info.failReason ?? info.errorMsg ?? '')
    const settled = status === 'Succeed' || status === 'Failed'
    if (settled) invalidateListings()
    return { taskId: id, status, message, settled }
  }

  /**
   * 创建云盘分享链接（0.6.0）。
   *
   * 这是**另一套接口**，和 /file/* 完全不同：
   *   · host 是 `share-kd-njs.yun.139.com`，路径前缀 `/yun-share/...`；
   *   · 请求体不是明文 JSON，而是 `base64(IV || AES-128-CBC(JSON, SHARE_KEY))`；
   *   · 响应也是同一个信封（有时是明文 JSON，两种都兜着）；
   *   · **不需要 mcloud-sign**（实测量过，签了反而可能对不上）。
   *
   * body 形状（按网页端 share 组件逐字段对出来的）：
   *   {
   *     getOutLinkReq: {
   *       linkType: 0, subLinkType: 0,
   *       encrypt: 1,                 // 1 = 需要提取码，0 = 公开
   *       caIDLst: { item: [folderId] },   // 文件夹
   *       coIDLst: { item: [fileId] },     // 文件
   *       pubType: 1, dedicatedName: '显示名',
   *       period: 1 | 7, periodUnit: 1,     // 1 天 / 7 天；不传 = 长期
   *       viewerLst: {}, userDomainId,
   *       extInfo: { isWatermark: 0, shareChannel: '3001' },
   *     },
   *     commonAccountInfo: { account, accountType: 1 },   // 🔴 漏了它 → 200000401
   *   }
   *
   * 返回里的 `data.getOutLinkResSet[0]` 有 linkUrl / passwd / linkID / objID。
   */
  async function createShare(node, options = {}) {
    const value = assertAuthorized()
    const account = decodeAuthorization(value.authorization).account
    const isFolder = String(node?.type ?? '') === 'folder'
    const id = String(node?.id ?? '').trim()
    if (!id) throw new Error('要分享的文件 id 不能为空')

    const withPassword = options.withPassword !== false
    // 有效期：0 = 长期，1 = 1 天，7 = 7 天（和网页端那三个选项一致）
    const periodDays = Number(options.periodDays)
    const periodOk = [1, 7].includes(periodDays) ? periodDays : null

    const inner = {
      linkType: 0,
      subLinkType: 0,
      encrypt: withPassword ? 1 : 0,
      coIDLst: { item: isFolder ? [] : [id] },
      caIDLst: { item: isFolder ? [id] : [] },
      pubType: 1,
      dedicatedName: String(options.name || node?.name || '分享').slice(0, 60),
      periodUnit: 1,
      viewerLst: {},
      userDomainId: value.userDomainId || '',
      extInfo: { isWatermark: 0, shareChannel: '3001' },
    }
    if (periodOk) inner.period = periodOk

    const payload = {
      getOutLinkReq: inner,
      commonAccountInfo: { account, accountType: 1 },
    }

    const json = await shareCall('/yun-share/richlifeApp/devapp/IOutLink/getOutLink', payload)
    const set = json?.data?.getOutLinkResSet
    const first = Array.isArray(set) ? set[0] : null
    if (!first || !first.linkUrl) {
      const code = String(json?.code ?? json?.mcsCode ?? '')
      const reasons = {
        '9470': '分享失败：名称里含敏感词',
        '200000768': '分享失败：名称里含敏感词',
        '200000767': '分享失败：名称里含敏感词',
        '200000400': '分享失败：文件（夹）不存在',
        '200000403': '分享失败：分享账号存在异常',
        '200000401': '分享失败：账号鉴权失败，试试重新登录',
      }
      throw new Error(reasons[code] || json?.desc || json?.message || '移动云盘没有返回分享链接')
    }
    return {
      url: String(first.linkUrl || ''),
      shortUrl: String(first.linkUrlMin || ''),
      code: String(first.passwd || ''),
      linkId: String(first.linkID || ''),
      objectId: String(first.objID || ''),
      autoFillUrl: String(first.autoFillPasswdLink || ''),
      fileName: String(first.firstFileName || ''),
      fileCount: Number(first.fileCount) || 0,
      withPassword: Boolean(first.passwd),
      periodDays: periodOk,
    }
  }

  /**
   * 发一个 share 域请求：AES-128-CBC 信封 + 解信封。
   *
   * 为什么不复用 call()：那套是给 /file/* 用的（签名 + 明文 JSON），
   * 而 share 域**不认 mcloud-sign**、body 必须是加密串。混在一起只会更难查。
   */
  async function shareCall(pathname, payload) {
    const value = assertAuthorized()
    const iv = randomBytes(16)
    const plain = Buffer.from(JSON.stringify(payload ?? {}), 'utf8')
    const cipher = createCipheriv('aes-128-cbc', SHARE_KEY, iv)
    const body = Buffer.concat([iv, cipher.update(plain), cipher.final()]).toString('base64')

    const headers = {
      accept: 'application/json, text/plain, */*',
      'content-type': 'application/json;charset=UTF-8',
      authorization: `Basic ${value.authorization}`,
      'x-deviceinfo': '||9|12.27.0|firefox|140.0||||linux unknow|1920X526|zh-CN|||',
      'hcy-cool-flag': '1',
      'cms-device': 'default',
      'x-m4c-caller': 'PC',
      'x-yun-api-version': 'v1',
      'x-yun-userDomainId': 'enabled',
      origin: 'https://yun.139.com',
      referer: 'https://yun.139.com/',
      'user-agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    }
    const response = await fetch(SHARE_HOST + pathname, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    const text = await response.text()
    if (!text.trim()) throw new Error(`分享接口返回空响应（HTTP ${response.status}）`)

    let decoded = text.trim()
    if (!decoded.startsWith('{')) {
      try {
        const raw = Buffer.from(decoded, 'base64')
        const decipher = createDecipheriv('aes-128-cbc', SHARE_KEY, raw.subarray(0, 16))
        decoded = Buffer.concat([decipher.update(raw.subarray(16)), decipher.final()]).toString('utf8')
      } catch {
        /* 解不开就当它本来就是明文 */
      }
    }
    let json = null
    try {
      json = JSON.parse(decoded)
    } catch {
      throw new Error(`分享接口返回了无法解析的内容：${decoded.slice(0, 160)}`)
    }
    return json
  }

  /**
   * 列「我的分享」（0.6.5 问题 8）。
   *
   * 走的是**个人云业务 host + /orchestration/...** 这套（和 /file/* 同一个 host、
   * 同一套 mcloud-sign），不是 share 域的 AES 信封。
   * 请求体（网页端「我的分享」页逐字段对出来的）：
   *   { getOutLinkLstReq: { needSetAccount: true, srt: 1, srtDr: 0, bNum, eNum, qryType,
   *                         commonAccountInfo: { account, accountType: 1 } } }
   * qryType：1 = 我分享出去的，2 = 别人分享给我的。
   * 返回 `data.getOutLinkLstRes.outLinks[]`，每条有 linkID / url / passwd / encrypt /
   * expireTime（"YYYYMMDDHHmmss" 字符串或 ""）/ isOutLinkInvalid / lkName / objType 等。
   */
  async function listShares(options = {}) {
    const qryType = Number(options.qryType) === 2 ? 2 : 1
    const start = Number(options.offset)
    const bNum = Number.isFinite(start) && start > 0 ? Math.trunc(start) + 1 : 1
    const limitRaw = Number(options.limit)
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.trunc(limitRaw), 100) : 50
    const eNum = bNum + limit - 1
    const value = assertAuthorized()
    const account = decodeAuthorization(value.authorization).account
    const json = await withHostRetry(() =>
      /**
       * 这条走的是 `/orchestration/...` + 明文 JSON + mcloud-sign，不是 share 域的
       * AES 信封，所以用 `call()`。服务端实测（0.6.6 真号验证 103 条）：
       *   · `commonAccountInfo` 必须在 `getOutLinkLstReq` **里面**；
       *     放到顶层（0.6.5 的写法）→ 「鉴权失效 / IP鉴权失败、用户账号鉴权失败」；
       *   · 放在里面、账号/令牌不对 → 同样鉴权失败（预期）；
       *   · 成功的请求 100 条一页，count 是总数。
       * 路径前缀按网页端原样（`/orchestration/personalCloud-rebuild/outlink/v1.0/...`），
       * 不要套 personalUrl() 的 `/hcy` —— 那条是 `/file/*` 用的业务 host 前缀。
       */
      call(SHARE_WEB_HOST + SHARE_LIST_PATH, {
        getOutLinkLstReq: {
          needSetAccount: true,
          srt: 1,
          srtDr: 0,
          bNum,
          eNum,
          qryType,
          commonAccountInfo: { account, accountType: 1 },
        },
      }, { personal: true }),
    )
    if (json?.success === false) {
      throw new Error(json?.message || json?.desc || '读取分享列表失败')
    }
    const res = json?.data?.getOutLinkLstRes
    const list = Array.isArray(res?.outLinks) ? res.outLinks : []
    const rows = list.map((item) => shapeShareRow(item))
    const total = Number(res?.count)
    return {
      shares: rows,
      total: Number.isFinite(total) && total >= rows.length ? total : rows.length,
      offset: bNum - 1,
      limit,
      qryType,
    }
  }

  /**
   * 取消分享（0.6.5 问题 8）。`linkIDs` 一次最多 50 个（网页端也这么限）。
   *
   * 返回 `{ removed }`；服务端 `success:false` 时抛错，绝不假装成功。
   */
  async function cancelShares(linkIds) {
    const ids = (Array.isArray(linkIds) ? linkIds : [])
      .map((value) => String(value ?? '').trim())
      .filter(Boolean)
    if (!ids.length) throw new Error('linkId 不能为空')
    if (ids.length > 50) throw new Error('一次最多取消 50 条分享')
    const value = assertAuthorized()
    const account = decodeAuthorization(value.authorization).account
    const json = await withHostRetry(() =>
      call(SHARE_WEB_HOST + SHARE_DELETE_PATH, {
        delOutLinkReq: {
          linkIDs: ids,
          // 实测：delOutLink 的账号信息必须挂在 delOutLinkReq 里面，
          // 放顶层会回「账号信息不能为空」（commonAccountInfo 顶层会被它忽略）。
          commonAccountInfo: { account, accountType: 1 },
        },
      }, { personal: true }),
    )
    if (json?.success === false) {
      throw new Error(json?.message || json?.desc || '取消分享失败')
    }
    return { removed: ids.length }
  }

  /**
   * 解析分享编号。纯解析失败（比如只有一条 `/m/i?<token>` 短链）时才联网跟随重定向。
   */
  async function resolveShareLinkId(parsed) {
    if (parsed?.linkId) return parsed.linkId
    const url = String(parsed?.url || '')
    if (!url) return ''
    try {
      const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(15000) })
      const fromUrl = extractLinkIdFromUrl(String(res.url || ''))
      if (fromUrl) return fromUrl
      const body = await res.text()
      const match =
        body.match(/"linkID"\s*:\s*"([A-Za-z0-9_-]{4,})"/i) ||
        body.match(/[?&]linkID=([A-Za-z0-9_-]{4,})/i) ||
        body.match(/\/(?:w|m)\/i\/([A-Za-z0-9_-]{4,})/)
      if (match) return match[1]
    } catch {
      /* 短链解析失败 → 交给上层报错 */
    }
    return ''
  }

  /**
   * 查看分享内容（0.6.8 新功能）。
   *
   * 走 share 域的 AES 信封接口 `getOutLinkInfoV6`（和 Go 驱动、网页端一致）：
   *   body: { getOutLinkInfoReq: { account, linkID, passwd, pCaID } }
   *   → data.caLst[]（文件夹：caID/caName/udTime）、data.coLst[]（文件：coID/coName/coSize/coType/udTime）
   * pCaID = 'root' 是顶层；进子文件夹时传上一层的 caID。
   */
  async function getShareInfo(rawLink, options = {}) {
    const value = assertAuthorized()
    const account = decodeAuthorization(value.authorization).account
    const parsed = parseShareLink(rawLink)
    const linkId = await resolveShareLinkId(parsed)
    if (!linkId) {
      throw new Error('没能从链接里识别出分享编号（linkID）。请粘贴「我的分享 / 分享给我的」里复制的完整链接，或直接填分享编号。')
    }
    const passwd = String(options.passwd ?? parsed.passwd ?? '').trim()
    const pCaID = String(options.pCaID || 'root').trim() || 'root'
    const json = await shareCall('/yun-share/richlifeApp/devapp/IOutLink/getOutLinkInfoV6', {
      getOutLinkInfoReq: { account, linkID: linkId, passwd, pCaID },
    })
    const data = json?.data ?? {}
    const caLst = Array.isArray(data.caLst) ? data.caLst : []
    const coLst = Array.isArray(data.coLst) ? data.coLst : []
    /**
     * 转存时需要「分享者账号」(ownerAccount)：网页端把它作为 outlinkOwner 传给批量任务。
     * getOutLinkInfoV6 的字段名各版本不完全一致，这里尽量多兜几个；
     * 拿不到（或拿到的是脱敏号 `138****0000`）就留空，由 saveShare 回退。
     */
    const ownerAccount = normalizeOwnerAccount(
      data.ownerAccount ?? data.owner ?? data.ownerPhone ?? data.msisdn ?? data.mobileNo ?? data.linkOwner,
    )
    const needPassword =
      data.needPassword === true ||
      data.needPassword === 1 ||
      Number(data.encrypt) === 1 ||
      Boolean(passwd)
    const entries = []
    for (const ca of caLst) {
      entries.push({
        id: String(ca.caID ?? ''),
        name: String(ca.caName ?? ''),
        type: 'folder',
        size: 0,
        updatedAt: String(ca.udTime ?? ''),
      })
    }
    for (const co of coLst) {
      entries.push({
        id: String(co.coID ?? ''),
        name: String(co.coName ?? ''),
        type: 'file',
        size: Number(co.coSize) || 0,
        updatedAt: String(co.udTime ?? ''),
      })
    }
    if (!entries.length && json?.success === false) {
      throw new Error(json?.message || json?.desc || '读取分享内容失败（分享可能已失效，或提取码不对）')
    }
    return {
      linkId,
      passwd,
      pCaID,
      ownerAccount,
      needPassword,
      parentId: String(data.pCaID ?? ''),
      name: String(data.linkName ?? data.lkName ?? data.shareName ?? ''),
      entries,
      folders: entries.filter((entry) => entry.type === 'folder'),
      files: entries.filter((entry) => entry.type === 'file'),
    }
  }

  /**
   * 把分享里的文件 / 文件夹转存到我的某个目录（0.6.8 新功能）。
   *
   * 走 share 域的批量操作接口（和网页端「保存到我的云盘」同一套）：
   *   POST /yun-share/richlifeApp/devapp/IBatchOprTask/createOuterLinkBatchOprTask
   *   body: { createOuterLinkBatchOprTaskReq: {
   *     msisdn, ownerAccount:'', taskType:1, actionType:310,
   *     taskInfo: { contentInfoList:[coID...], catalogInfoList:[caID...], newCatalogID: 目标目录id },
   *     linkID, needPassword } }
   * 然后轮询：
   *   POST /yun-share/richlifeApp/devapp/IBatchOprTask/queryBatchOprTaskDetail
   *   body: { queryBatchOprTaskDetailReq: { taskID, msisdn } }
   * 直到 status ∈ {Succeed, Failed}。超时未决就回 settled:false，**绝不谎报成功**。
   */
  async function saveShare(rawLink, options = {}) {
    const value = assertAuthorized()
    const account = decodeAuthorization(value.authorization).account
    const parsed = parseShareLink(rawLink)
    const linkId = await resolveShareLinkId(parsed)
    if (!linkId) {
      throw new Error('没能从链接里识别出分享编号（linkID），无法转存。')
    }
    const passwd = String(options.passwd ?? parsed.passwd ?? '').trim()
    /**
     * 分享者账号（ownerAccount）。网页端 = outlinkOwner。
     * 拿不到时回退成「自己的账号」——自己分享自己的文件时两者是同一个账号；
     * 别人分享给你的、又拿不到 owner 的情况会由服务端返回鉴权失败并提示。
     */
    const ownerAccount = normalizeOwnerAccount(options.ownerAccount) || account
    const needPassword = options.needPassword === undefined ? Boolean(passwd) : options.needPassword === true
    const newCatalogName = String(options.newCatalogName || options.name || '全部').slice(0, 120) || '全部'
    const toParent = String(options.toParentFileId || ROOT_ID).trim() || ROOT_ID
    const contentIds = (Array.isArray(options.contentIds) ? options.contentIds : [])
      .map((id) => String(id ?? '').trim())
      .filter(Boolean)
    const catalogIds = (Array.isArray(options.catalogIds) ? options.catalogIds : [])
      .map((id) => String(id ?? '').trim())
      .filter(Boolean)
    if (!contentIds.length && !catalogIds.length) {
      throw new Error('没有选中要转存的文件或文件夹')
    }
    const created = await shareCall(
      '/yun-share/richlifeApp/devapp/IBatchOprTask/createOuterLinkBatchOprTask',
      {
        createOuterLinkBatchOprTaskReq: {
          msisdn: account,
          ownerAccount,
          taskType: 1,
          actionType: 310,
          taskInfo: {
            linkID: linkId,
            contentInfoList: contentIds,
            catalogInfoList: catalogIds,
            newCatalogID: toParent,
            newCatalogName,
            needPassword,
          },
          linkID: linkId,
          needPassword,
        },
      },
    )
    const taskId = extractBatchTaskId(created)
    if (!taskId) {
      const code = String(created?.code ?? created?.resultCode ?? '')
      const rawMessage = created?.message || created?.desc || ''
      if (/鉴权/.test(rawMessage)) {
        throw new Error(
          `${rawMessage}（转存需要分享者账号一致；请确认这条分享仍然有效，且当前登录的是同一个云盘账号）`,
        )
      }
      throw new Error(
        rawMessage || `转存失败：服务端没有返回任务号${code ? `（code=${code}）` : ''}`,
      )
    }

    const deadline = Date.now() + 30 * 1000
    while (Date.now() < deadline) {
      const detail = await shareCall(
        '/yun-share/richlifeApp/devapp/IBatchOprTask/queryBatchOprTaskDetail',
        {
          queryBatchOprTaskDetailReq: {
            taskID: taskId,
            msisdn: account,
            // 网页端这一条也会被全局包一层 commonAccountInfo
            commonAccountInfo: { account, accountType: 1 },
          },
        },
      )
      const status = extractBatchTaskStatus(detail)
      if (status === 'Failed') {
        throw new Error('转存失败：' + (extractBatchTaskMessage(detail) || '服务端任务失败'))
      }
      if (status === 'Succeed') {
        invalidateListings()
        return { taskId, status, settled: true, toParentFileId: toParent, saved: contentIds.length + catalogIds.length }
      }
      await sleep(1000)
    }
    return {
      taskId,
      status: 'pending',
      settled: false,
      toParentFileId: toParent,
      saved: contentIds.length + catalogIds.length,
    }
  }

  /**
   * 确保父目录下有个叫 name 的文件夹，返回它的 id。已存在就复用，不重复创建。
   *
   * 0.6.7：三条防线，防止 139 索引滞后 / 宿主 60 秒缓存造成**同名重复创建**
   * （用户看到的现象是：上传文件夹后，内层子文件夹跑到外面，或者出现「xxx_日期」副本）：
   *   ① 刚创建过的 `parent|name -> id` 记在 recentFolders（2 分钟），后续同批请求直接命中；
   *   ② 同一 parent|name 的并发 ensureFolder 共用同一个 in-flight promise；
   *   ③ 列表检索失败（空结果）时若存在同名最近创建记录就用它，绝不盲目再建。
   */
  async function ensureFolder(parentFileId, name) {
    const parent = parentFileId || ROOT_ID
    const cleanName = String(name ?? '').trim()
    if (!cleanName) throw new Error('文件夹名不能为空')
    const memoKey = `${parent}|${cleanName}`
    const remembered = recentFolders.get(memoKey)
    if (remembered) return String(remembered)
    if (ensureFolderInflight.has(memoKey)) return ensureFolderInflight.get(memoKey)

    const run = (async () => {
    const findExisting = async () => {
      let cursor = ''
      do {
        // 必须绕过 60 秒列表缓存：刚建完的文件夹可能只在缓存外面
        const page = await listFiles(parent, cursor, LIST_PAGE_SIZE, { force: true })
        const hit = page.items.find((item) => item.type === 'folder' && item.name === cleanName)
        if (hit) return hit.id
        cursor = page.nextCursor || ''
      } while (cursor)
      return null
    }

    const existing = await findExisting()
    if (existing) {
      recentFolders.set(memoKey, String(existing))
      return String(existing)
    }

    const created = await withHostRetry(() =>
      call(personalUrl('/file/create'), {
        parentFileId: parent,
        name: cleanName,
        description: '',
        type: 'folder',
        fileRenameMode: 'force_rename',
      }),
    )
    const id = created?.data?.fileId
    if (id) {
      listCache.clear()
      recentFolders.set(memoKey, String(id))
      return String(id)
    }

    // 有些响应不回 id，再列一次兜底
    const after = await findExisting()
    if (after) {
      listCache.clear()
      recentFolders.set(memoKey, String(after))
      return String(after)
    }
    throw new Error(`建好文件夹「${cleanName}」之后没能拿到它的 ID`)
    })()
    ensureFolderInflight.set(memoKey, run)
    try {
      return await run
    } finally {
      if (ensureFolderInflight.get(memoKey) === run) ensureFolderInflight.delete(memoKey)
    }
  }

  // ---------------------------------------------------------- 传输（上传 / 下载）

  /**
   * 传输任务表（内存）。
   *
   * 0.4.0 起它不再只是「最近半小时的临时状态」：
   *   · 记录**永不自动删除**（用户明确要求）；
   *   · 每次状态变化都落盘到 ~/.dsh-mcloud/transfers.json，
   *     DSH 重启后历史还在；
   *   · 「清空记录」路由已经去掉 —— 界面上只留「打开记录所在目录」。
   */
  const jobs = new Map()

  /** 落盘用的文件路径。凭据目录可配置，所以这里跟着 store.file 走。 */
  const transfersFile = typeof store?.file === 'string' && store.file
    ? join(dirname(store.file), TRANSFERS_FILE_NAME)
    : join(DEFAULT_CREDENTIAL_DIR, TRANSFERS_FILE_NAME)
  /**
   * 0.6.5 问题 6：传输记录的落盘加密器。
   *
   * 以前 `transfers.json` 是明文 JSON，`localPath: "C:\\Users\\<名字>\\Downloads\\..."`、
   * `partialPaths` 里同一批路径全在盘上躺着，备份盘 / 同步盘一带走就是用户名 + 目录结构 + 文件名。
   * 现在这几个字段写成 `dsh-mcloud-secret:v1:...` 信封（AES-256-GCM，密钥在本机密钥文件里，
   * 非 Windows 还用机器+用户指纹包了一层）。**只加密含本机路径的字段**，其余元数据保持
   * 可读，方便排障；整个文件仍然是 0600。
   */
  let transfersCipher = null
  try {
    transfersCipher = createLocalCipher({
      directory: dirname(transfersFile),
      label: 'transfers',
      platform: process.platform,
      wrap: windows ? (value) => dpapi(value) : undefined,
      unwrap: windows ? (value) => dpapi(value, true) : undefined,
    })
  } catch (error) {
    logger?.warn?.(`mobile-cloud: 传输记录加密器不可用，将不落盘本机路径（${errorMessage(error)}）`)
    transfersCipher = null
  }

  function sealTransferField(field, value) {
    if (value === null || value === undefined) return value
    if (!transfersCipher) return null
    try {
      if (Array.isArray(value)) {
        const list = value.filter((item) => typeof item === 'string' && item)
        if (!list.length) return []
        return transfersCipher.encryptText(JSON.stringify(list), `transfers:${field}`)
      }
      if (typeof value === 'string' && value) {
        return transfersCipher.encryptText(value, `transfers:${field}`)
      }
      return value
    } catch (error) {
      logger?.warn?.(`mobile-cloud: 传输记录字段加密失败（${field}：${errorMessage(error)}）`)
      return null // 宁可丢这个字段也不写明文
    }
  }

  function openTransferField(field, value) {
    if (value === null || value === undefined) return value
    if (!transfersCipher || typeof value !== 'string' || !transfersCipher.isEnvelope(value)) {
      // 非信封：旧版明文（version 1），原样返回
      return value
    }
    try {
      const plain = transfersCipher.decryptText(value, `transfers:${field}`)
      if (field === 'partialPaths') {
        const parsed = JSON.parse(plain)
        return Array.isArray(parsed) ? parsed.filter((p) => typeof p === 'string' && p) : []
      }
      return plain
    } catch (error) {
      logger?.warn?.(`mobile-cloud: 传输记录字段解密失败（${field}：${errorMessage(error)}）`)
      return null
    }
  }

  /** 节流：任务跑的时候进度回调很密，不能每个字节都写一次盘。 */
  let persistTimer = null
  let persistAt = 0
  const PERSIST_MIN_INTERVAL_MS = 1500

  function persistSnapshotOf(job) {
    const row = {}
    for (const field of TRANSFER_PERSIST_FIELDS) {
      const value = job[field]
      if (TRANSFERS_ENCRYPTED_FIELDS.has(field)) {
        row[field] = sealTransferField(field, value === undefined ? null : value)
      } else {
        row[field] = value === undefined ? null : value
      }
    }
    return row
  }

  /** 真正写盘：先写临时文件再改名，中途崩了也不会留下半个 JSON。 */
  function writeTransfersFile() {
    try {
      const rows = [...jobs.values()]
        .sort((left, right) => (right.startedAt ?? 0) - (left.startedAt ?? 0))
        .map(persistSnapshotOf)
      const payload = {
        version: TRANSFERS_VERSION,
        savedAt: Date.now(),
        encryptedFields: [...TRANSFERS_ENCRYPTED_FIELDS],
        transfers: rows,
      }
      const text = JSON.stringify(payload)
      const temporary = `${transfersFile}.tmp-${randomUUID().slice(0, 8)}`
      writeFileSync(temporary, text, { encoding: 'utf8', mode: 0o600 })
      renameSync(temporary, transfersFile)
      tightenPermissions(dirname(transfersFile), [transfersFile])
    } catch (error) {
      // 落盘失败不该影响传输本身：记录还在内存里，用户这次仍看得见。
      logger?.warn?.(`mobile-cloud: 传输记录写盘失败（${errorMessage(error)}）`)
    }
  }

  /**
   * 请求落盘。
   *
   * 任务结束时立刻写（final=true），跑的过程中最多每 1.5 秒写一次 ——
   * 大文件传输时进度回调一秒几十次，不节流会把磁盘写爆。
   */
  function schedulePersist(final = false) {
    if (final) {
      if (persistTimer) {
        clearTimeout(persistTimer)
        persistTimer = null
      }
      persistAt = Date.now()
      writeTransfersFile()
      return
    }
    const now = Date.now()
    const wait = Math.max(0, PERSIST_MIN_INTERVAL_MS - (now - persistAt))
    if (persistTimer) return
    persistTimer = setTimeout(() => {
      persistTimer = null
      persistAt = Date.now()
      writeTransfersFile()
    }, wait)
  }

  /**
   * 启动时把历史记录读回来。
   *
   * ⚠️ 读回来的记录里可能有 `state: 'running'` —— 那是上次 DSH 退出时正在传的任务，
   * 现在它肯定已经死了。必须把它们标成 error（「上次退出时中断」），
   * 否则界面上会永远挂着一条「传输中」的假记录，还会让轮询空转。
   */
  function loadPersistedTransfers() {
    let raw
    try {
      raw = readFileSync(transfersFile, 'utf8')
    } catch {
      return // 第一次跑，没有文件，正常
    }
    let doc
    try {
      doc = JSON.parse(raw)
    } catch (error) {
      logger?.warn?.(`mobile-cloud: 传输记录文件损坏，已忽略（${errorMessage(error)}）`)
      return
    }
    const rows = Array.isArray(doc?.transfers) ? doc.transfers : Array.isArray(doc) ? doc : []
    let recovered = 0
    for (const row of rows) {
      if (!row || typeof row !== 'object' || !row.id) continue
      const job = {
        id: String(row.id),
        kind: String(row.kind ?? 'download'),
        label: String(row.label ?? ''),
        phase: String(row.phase ?? 'complete'),
        done: Number(row.done) || 0,
        total: Number(row.total) || 0,
        state: String(row.state ?? 'done'),
        error: row.error ?? null,
        result: null,
        startedAt: Number(row.startedAt) || Date.now(),
        finishedAt: Number(row.finishedAt) || Number(row.startedAt) || Date.now(),
        currentFile: (() => {
          const raw = openTransferField('currentFile', row.currentFile)
          return typeof raw === 'string' && raw ? raw : null
        })(),
        fileCount: row.fileCount ?? null,
        dedup: row.dedup === true,
        // 0.6.5：盘上可能是信封（v2）也可能是旧明文（v1），统一经 openTransferField 还原
        localPath: (() => {
          const raw = openTransferField('localPath', row.localPath)
          return typeof raw === 'string' && raw ? raw : null
        })(),
        parentFileId:
          row.parentFileId === undefined || row.parentFileId === null || row.parentFileId === ''
            ? null
            : String(row.parentFileId),
        parentPath: typeof row.parentPath === 'string' && row.parentPath ? row.parentPath : null,
        fileId: typeof row.fileId === 'string' && row.fileId ? row.fileId : null,
        name: typeof row.name === 'string' && row.name ? row.name : null,
        // 0.6.3：残留清单跟着记录一起恢复，否则重启后半成品就再也删不掉了
        partialPaths: (() => {
          const raw = openTransferField('partialPaths', row.partialPaths)
          return Array.isArray(raw) ? raw.filter((p) => typeof p === 'string' && p) : []
        })(),
        partialRemoteIds: Array.isArray(row.partialRemoteIds)
          ? row.partialRemoteIds.map(String).filter(Boolean)
          : [],
        controller: null,
        signal: null,
      }
      if (job.state === 'running') {
        job.state = 'error'
        job.error = '上次退出 DSH 时这个任务还没跑完，已经被中断。'
        recovered += 1
      }
      jobs.set(job.id, job)
    }
    if (recovered > 0) schedulePersist(true)
    if (jobs.size) logger?.info?.(`mobile-cloud: 已恢复 ${jobs.size} 条传输记录`)
  }

  loadPersistedTransfers()

  function accountOf() {
    return decodeAuthorization(assertAuthorized().authorization).account
  }

  function snapshot(job) {
    return {
      id: job.id,
      kind: job.kind,
      label: job.label,
      phase: job.phase,
      done: job.done,
      total: job.total,
      state: job.state,
      error: job.error,
      result: job.result,
      currentFile: job.currentFile ?? null,
      fileCount: job.fileCount ?? null,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      // 0.3.5 「传输记录 → 定位」要用：
      //   · 下载任务记本机落点，好在资源管理器里选中它；
      //   · 上传任务记远端父目录 id + 展示用路径，好让面板跳过去。
      //
      // ⚠️ **localPath 不出这个接口**。它是本机绝对路径，带 Windows 用户名
      // （C:\Users\<名字>\Downloads\...），没有理由发给浏览器 —— 界面点「定位」时
      // 只发 jobId，由宿主自己去任务表里取真实路径。
      //
      // 0.4.0：这个布尔现在**真是查了一遍文件在不在**（用户要求「文件移动了位置
      // 就显示无法定位」）。以前只看「有没有记下 localPath」，于是文件早被移走/删掉，
      // 界面上那个「定位」按钮照样亮着，点了才报错。existsSync 很快（同步 stat），
      // 每条记录一次，分页 30 条也就 30 次 stat，可以接受。
      canRevealLocal: Boolean(job.localPath) && existsSync(job.localPath),
      /**
       * 「这条记录当初有没有记下本机落点」—— 只回布尔，不回路径。
       *
       * 有了它，界面才能把两种情况分开：
       *   · hasLocalPath=false        → 老记录，压根没位置，**不显示**「定位」按钮；
       *   · hasLocalPath=true 但
       *     canRevealLocal=false      → 记过位置、但文件已经被移走/删掉 →
       *                                 **仍然显示**按钮，点它明确告诉用户「无法定位」。
       *
       * 用户原话：「如果用户下载和上传的文件移动了位置那就显示无法定位」——
       * 要的是**看得见这个结论**，而不是按钮凭空消失让人以为坏了。
       */
      hasLocalPath: Boolean(job.localPath),
      parentFileId: job.parentFileId ?? null,
      parentPath: job.parentPath ?? null,
      // 0.4.0：上传记录的「定位」要知道它到底传成了哪个文件，
      // 才能在网盘里复核「这个文件还在不在原来的位置」。
      fileId: job.fileId ?? null,
      name: job.name ?? null,
      dedup: job.dedup === true,
      /**
       * 0.6.3「中止 / 删除」用：
       *   · canCancel   —— 还在跑，能中止；
       *   · canCleanup  —— 已经不在跑、且这次传输留下了本地残留，能删；
       *   · partialCount —— 残留文件条数（界面据此决定按钮要不要亮）。
       *
       * ⚠️ 这里只回**数量和布尔**，绝不回路径 —— 和 localPath 一样，
       * 本机绝对路径没有理由发给浏览器。
       */
      canCancel: job.state === 'running',
      canCleanup: job.state !== 'running' && hasLocalPartials(job),
      partialCount: Array.isArray(job.partialPaths) ? job.partialPaths.length : 0,
    }
  }

  /**
   * 这条任务手上还有没有「能删的残留」。
   *
   * 两个来源，任一有就为真：
   *   · 本地：写到一半的 `.part-xxxx` 临时文件；
   *   · 远端：上传中止时留在网盘里的半截文件（partialRemoteIds）。
   *
   * 判据必须和 cleanupJobPartials 完全一致，否则界面会亮一个点了却什么都删不掉的按钮。
   */
  function hasLocalPartials(job) {
    if (!job) return false
    if (Array.isArray(job.partialRemoteIds) && job.partialRemoteIds.length) return true
    if (!Array.isArray(job.partialPaths) || !job.partialPaths.length) return false
    for (const raw of job.partialPaths) {
      const target = typeof raw === 'string' ? raw.trim() : ''
      if (!target) continue
      if (!/\.part-[0-9a-f]+$/i.test(target)) continue
      try {
        if (existsSync(target)) return true
      } catch {
        /* stat 失败就当没有 */
      }
    }
    return false
  }

  /**
   * 起一个后台传输任务。job.promise 给工具用（可以 await 到结束）。
   *
   * meta 是「这条记录以后怎么被定位到」的线索：
   *   { localPath }    下载落点（本机路径）
   *   { parentFileId } 上传目标目录（网盘 fileId）
   */
  function startJob(kind, label, runner, meta) {
    const extra = meta && typeof meta === 'object' ? meta : {}
    const job = {
      id: randomUUID().slice(0, 8),
      kind,
      label,
      phase: 'prepare',
      done: 0,
      total: 0,
      state: 'running',
      error: null,
      result: null,
      startedAt: Date.now(),
      finishedAt: null,
      controller: new AbortController(),
      localPath: typeof extra.localPath === 'string' && extra.localPath ? extra.localPath : null,
      parentFileId:
        extra.parentFileId === undefined || extra.parentFileId === null || extra.parentFileId === ''
          ? null
          : String(extra.parentFileId),
      // 展示用的目录路径（例如 /windows/实验），只用来给面包屑当一级名字。
      parentPath: typeof extra.parentPath === 'string' && extra.parentPath ? extra.parentPath : null,
      /**
       * 这次传输**写到一半的本地文件**（0.6.3「删除残留」用）。
       *
       * 只装临时文件（`xxx.part-xxxx`）和「本次新建、但还没写完的成品路径」，
       * 绝不装用户本来就有的文件 —— 删除时只按这个名单删，多一个都不碰。
       */
      partialPaths: [],
      /** 这次传输在网盘上建出来的 fileId（上传成功一半就中止时用来清理）。 */
      partialRemoteIds: [],
    }
    job.signal = job.controller.signal
    jobs.set(job.id, job)
    schedulePersist(true)

    job.promise = (async () => {
      try {
        const result = await runner(job)
        job.state = 'done'
        job.result = result
        // 把「这条记录以后怎么被定位」的结论也留下来：
        //   · 上传：远端 fileId / 最终文件名（用来判断它还在不在原地）
        //   · 下载：本机落点已经在 localPath 里
        if (result && typeof result === 'object') {
          if (typeof result.fileId === 'string' && result.fileId) job.fileId = result.fileId
          if (typeof result.name === 'string' && result.name) job.name = result.name
          if (result.dedup === true) job.dedup = true
          // 文件夹下载：把顶层落点记成目录（定位时直接打开它）
          if (typeof result.rootId === 'string' && result.rootId) job.fileId = result.rootId
          if (typeof result.localDir === 'string' && result.localDir) job.localPath = result.localDir
        }
        return result
      } catch (error) {
        job.state = 'error'
        /**
         * 0.6.3：用户点「中止」和「真失败」必须能分开。
         *
         * `AbortController.abort()` 会让 fetch / pipeline 抛 `AbortError`，
         * 但不同实现抛的东西不一样（DOMException、`Error('已取消')`、
         * 甚至 Node 的 `ABORT_ERR`）。所以这里统一判一次：
         * 只要 signal 已 aborted，就记成 `cancelled`，别在界面上写「失败」——
         * 用户自己点的取消不是失败。
         */
        if (job.signal.aborted) {
          job.state = 'cancelled'
          job.error = errorMessage(error) || '已中止'
        } else {
          job.error = errorMessage(error)
        }
        throw error
      } finally {
        job.finishedAt = Date.now()
        job.currentFile = null
        schedulePersist(true)
      }
    })()
    // 面板只轮询不用 await，这里兜一下避免 unhandled rejection
    job.promise.catch(() => {})
    return job
  }

  function getJob(id) {
    const job = jobs.get(id)
    return job ? snapshot(job) : null
  }

  /**
   * 取一条任务记下的本机落点（**只在宿主内部用**，绝不经过 HTTP）。
   *
   * 🔴 0.4.4 修的就是这里 —— 用户报「下载定位无效」的**主因**。
   *
   * `/reveal` 原来是这么写的：
   *
   *     const found = client.getJob(id)          // ← getJob 返回 snapshot()
   *     target = String(found.localPath ?? '')   // ← snapshot 里**故意没有** localPath
   *     if (!target) throw new Error('这条记录没有记下本机位置')
   *
   * 而 snapshot 为了不把本机绝对路径发给浏览器，是**不含 localPath** 的
   * （见 snapshot 里那段注释）。于是 target 永远是空串，
   * 每一次「定位」都必抛「这条记录没有记下本机位置」——
   * 看起来就像「定位完全没反应 / 无效」，而且跟文件在不在、路径有没有空格都无关。
   *
   * 所以这里单独开一个宿主内部用的取值函数：路径不出接口，只在这个函数和
   * revealLocalPath 之间传递。`/transfers` 返回的仍然是不含路径的 snapshot。
   */
  function getJobLocalTarget(id) {
    const job = jobs.get(String(id ?? ''))
    if (!job) return null
    const value = typeof job.localPath === 'string' ? job.localPath.trim() : ''
    if (!value) return null
    return { localPath: value, kind: jobFamily(job.kind) }
  }

  /** 任务表按 kind 分类：'upload' 家族 / 'download' 家族。 */
  function jobFamily(kind) {
    const value = String(kind ?? '')
    if (value.startsWith('upload')) return 'upload'
    if (value.startsWith('download')) return 'download'
    return 'other'
  }

  /**
   * 列传输记录（0.4.0：永不删除 + 支持按上传/下载分页）。
   *
   * params:
   *   family  'upload' | 'download' | ''（全部）
   *   offset  跳过多少条（按 startedAt 倒序后）
   *   limit   取多少条，默认 50，上限 200
   *
   * 返回里带 total，界面据此显示「共 N 条」并能翻页。
   */
  function listJobs(params = {}) {
    const family = params.family === 'upload' || params.family === 'download' ? params.family : ''
    const limitRaw = Number(params.limit)
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.trunc(limitRaw), 200) : 50
    const offsetRaw = Number(params.offset)
    const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? Math.trunc(offsetRaw) : 0

    let rows = [...jobs.values()].sort((left, right) => (right.startedAt ?? 0) - (left.startedAt ?? 0))
    if (family) rows = rows.filter((job) => jobFamily(job.kind) === family)
    const total = rows.length
    const page = rows.slice(offset, offset + limit)
    return { jobs: page.map(snapshot), total, offset, limit, family }
  }

  /** 运行中的任务条数（界面上的小红点 / 顶部摘要用）。 */
  function runningJobCount() {
    let count = 0
    for (const job of jobs.values()) {
      if (job.state === 'running') count += 1
    }
    return count
  }

  /**
   * 中止一个正在跑的任务（0.6.3 起进度卡上有「中止」按钮）。
   *
   * 只 abort，不删任何东西 —— 残留文件由 `/transfer/cleanup` 单独处理，
   * 因为用户可能只想停、不想删（比如换个时间接着下）。
   *
   * 返回 `{ cancelled, reason }`：`cancelled:false` 时 reason 说清为什么
   * （没有这个任务 / 它已经结束了），界面据此给准确提示，别假装成功。
   */
  function cancelJob(id) {
    const key = String(id ?? '')
    const job = jobs.get(key)
    if (!job) return { cancelled: false, reason: 'no-job' }
    if (job.state !== 'running') return { cancelled: false, reason: 'not-running' }
    try {
      job.controller?.abort()
    } catch (error) {
      logger?.warn?.(`mobile-cloud: 中止任务失败（${errorMessage(error)}）`)
      return { cancelled: false, reason: 'abort-failed' }
    }
    return { cancelled: true, reason: '' }
  }

  /**
   * 删掉一条任务**写到一半的残留**（0.6.3「删除」按钮）。
   *
   * 两个方向都要清：
   *   · 本地：`.part-xxxx` 临时文件（下载写了一半的字节）；
   *   · 远端：上传中止后留在网盘里的半截文件（`partialRemoteIds`）。
   *
   * 🔴 这条函数最危险的地方是「别删到不该删的东西」，所以：
   *   · 本地只认 `job.partialPaths` 名单里、且形如 `.part-xxxx` 的文件 ——
   *     用户本来就有的文件、已经下好的成品，一个都不碰；
   *   · 远端只认 `job.partialRemoteIds` 名单 —— 那是这次上传建出来、
   *     而且**没有 complete 成功**的 fileId；传成功的会当场从名单里摘掉；
   *   · 空目录只在真的空的时候删。
   *
   * 任务还在跑时不允许删：先中止，等它真的停下来再删，
   * 否则宿主会一边写一边被删，Windows 上还会报 EBUSY。
   */
  function cleanupJobPartials(id) {
    const key = String(id ?? '')
    const job = jobs.get(key)
    if (!job) return { removed: 0, skipped: 0, reason: 'no-job' }
    if (job.state === 'running') return { removed: 0, skipped: 0, reason: 'running' }

    const list = Array.isArray(job.partialPaths) ? job.partialPaths.slice() : []
    let removed = 0
    let skipped = 0
    const kept = []
  /**
   * 0.6.5 问题 10：**路径必须在下载目录里**。
     *
     * 以前只校验「以 `.part-xxxx` 结尾」就删，名单（`transfers.json`）一旦被
     * 篡改就能删掉任意位置的 `.part-xxxx` 文件，甚至删掉一个恰好为空的用户目录。
     * 现在先把「哪些目录算数」列出来：默认下载目录 + 这条任务自己的落点目录
     * （下载到用户自选目录时就在它下面），`path.resolve` 后必须落在其中一个里面。
     */
    const allowedRoots = []
    const pushRoot = (value) => {
      const text = typeof value === 'string' ? value.trim() : ''
      if (!text) return
      try {
        const full = resolve(text)
        if (!allowedRoots.includes(full)) allowedRoots.push(full)
      } catch {
        /* 畸形路径忽略 */
      }
    }
    /**
     * 授权根**只有下载目录**（默认值或 config.downloadDir 覆盖值）。
     *
     * 🔴 为什么不把 `job.localPath` 自己/它的父目录也当根：那两个值同样来自
     * `transfers.json`，被篡改之后就成了「随便指哪删哪」——等于没有校验。
     * 代价是「用户自选到别的盘」的下载，半成品不会被这里的「删除」按钮清掉
     * （会计入 skipped，不会误删）。这是刻意选的安全侧。
     */
    pushRoot(defaultDownloadDir)
    if (defaultDownloadDir !== DEFAULT_DOWNLOAD_DIR) pushRoot(DEFAULT_DOWNLOAD_DIR)
    // 名单里那些残留文件所在的目录，只有在「已经在允许根里」时才作为根
    const insideAnyRoot = (target) => allowedRoots.some((root) => isInside(root, target))

    for (const raw of list) {
      const target = typeof raw === 'string' ? raw.trim() : ''
      if (!target) continue
      /**
       * 只允许删「这次传输自己造出来的东西」：`.part-xxxx` 临时文件。
       * 别的路径（哪怕在 partialPaths 里）一律不删 —— 名单本身也可能被污染，
       * 这是最后一道闸。
       */
      const isTemp = /\.part-[0-9a-f]+$/i.test(target)
      if (!isTemp) {
        skipped += 1
        kept.push(target)
        continue
      }
      if (!insideAnyRoot(target)) {
        skipped += 1
        kept.push(target)
        logger?.warn?.(`mobile-cloud: 残留清单里的路径不在下载目录内，已跳过：${target.slice(0, 160)}`)
        continue
      }
      try {
        if (!existsSync(target)) {
          removed += 1
          continue
        }
        rmSync(target, { force: true })
        removed += 1
      } catch (error) {
        skipped += 1
        kept.push(target)
        logger?.warn?.(`mobile-cloud: 删除残留文件失败（${errorMessage(error)}）`)
      }
    }
    // 目录：只在空的时候删（文件夹下载会先 mkdir 一串空目录出来）
    const dir = typeof job.localPath === 'string' ? job.localPath.trim() : ''
    let removedDir = false
    if (dir && insideAnyRoot(dir) && existsSync(dir)) {
      try {
        if (statSync(dir).isDirectory()) {
          const kids = readdirSync(dir)
          if (kids.length === 0) {
            rmSync(dir, { recursive: true, force: true })
            removedDir = true
          }
        }
      } catch (error) {
        logger?.warn?.(`mobile-cloud: 清理空目录失败（${errorMessage(error)}）`)
      }
    }
    /**
     * 0.6.7：把「被跳过、留在原地」的残留目录名如实回给前端。
     *
     * 用户现象：下载到自选目录（不在下载目录内）中止后，点「删除」清不掉，
     * 界面却什么都不说 —— `skipped` 计数回给了前端但前端没看。
     * 现在在这里提取**仅目录名**（不含父路径、不含盘符、不含用户名），
     * 前端据此告诉用户「有 N 个没删，因为它们不在下载目录内，大概在某个目录」。
     *
     * 为什么不回完整路径：本机绝对路径不出 HTTP 接口（和 /status 不回
     * defaultDownloadDir 同一个原则）。目标目录（job.localPath 的目录名）
     * 是用户自己选的位置，看起来像完整路径时只取最后一段目录名。
     */
    const skippedDirs = []
    const pushDirName = (rawPath) => {
      const text = typeof rawPath === 'string' ? rawPath.trim() : ''
      if (!text) return
      // 文件直接取所在目录；目录取它自己
      const target = /\.part-[0-9a-f]+$/i.test(text) ? dirname(text) : text
      const name = basename(target)
      // 至少像一个目录名（不是盘符 / 根 / 空串），且不含路径分隔符
      if (!name || name === '.' || name === '..' || /^[A-Za-z]:$/.test(name) || /[\\/]/.test(name)) return
      if (!skippedDirs.includes(name)) skippedDirs.push(name)
    }
    if (skipped > 0) {
      /**
       * 任务自己的落点目录（自选下载目录）优先展示。
       *
       * ⚠️ 单文件下载的 `job.localPath` 是**文件路径**（`<自选目录>/a.zip`），
       * 目录下载才是目录路径（`<自选目录>/文件夹`）。所以要按 kind 分开：
       * 文件取它的父目录名，目录取它自己 —— 不然会把文件名当目录名告诉用户。
       */
      const jobLocal = typeof job.localPath === 'string' ? job.localPath.trim() : ''
      if (jobLocal) {
        const isFolderJob = String(job.kind || '').indexOf('download-folder') === 0
        pushDirName(isFolderJob ? jobLocal : dirname(jobLocal))
      }
      for (const item of kept) pushDirName(item)
    }
    job.partialPaths = kept
    return { removed, skipped, removedDir, skippedDirs: skippedDirs.slice(0, 5), skippedDirCount: skippedDirs.length, reason: '' }
  }

  /**
   * 清掉上传留下的**远端半截文件**（0.6.3）。
   *
   * 单独一条路由（`/transfer/cleanup-remote`），因为它动的是网盘内容 ——
   * 用户点「删除」时如果残留只在远端，必须明确知道这一下删的是云端的文件。
   *
   * 只删 `partialRemoteIds` 里的：那是这次上传 create 出来、但没 complete 的
   * 占位文件。传成功的当场就摘掉了，所以这里不会误删成品。
   */
  async function cleanupJobRemotePartials(id) {
    const key = String(id ?? '')
    const job = jobs.get(key)
    if (!job) return { removed: 0, reason: 'no-job' }
    if (job.state === 'running') return { removed: 0, reason: 'running' }
    const ids = Array.isArray(job.partialRemoteIds) ? job.partialRemoteIds.map(String).filter(Boolean) : []
    if (!ids.length) return { removed: 0, reason: '' }
    try {
      await removeNodes(ids)
    } catch (error) {
      logger?.warn?.(`mobile-cloud: 清理远端残留失败（${errorMessage(error)}）`)
      throw new Error(`清理网盘上的未完成文件失败：${errorMessage(error)}`)
    }
    job.partialRemoteIds = []
    schedulePersist(true)
    return { removed: ids.length, reason: '' }
  }

  /**
   * 删掉**一条传输记录**（0.4.7）。
   *
   * 🔴 用户说得很明确：「注意删除的不是文件，而是记录」。
   *
   * 所以这里只从内存任务表里摘掉那一条、然后重写 transfers.json，
   * **绝不碰**网盘上的文件、也不碰本机下载下来的文件。
   * 这两件事在这份代码里从来没有交集（jobs 只是记录），但注释写清楚，
   * 免得以后有人「顺手」加个 removeNodes 进来。
   *
   * 正在跑的任务不删：用户可能是误点，而且删了之后进度就没人跟了。
   */
  function removeJobRecord(id) {
    const key = String(id ?? '')
    const job = jobs.get(key)
    if (!job) return { removed: false, reason: 'no-job' }
    if (job.state === 'running') return { removed: false, reason: 'running' }
    jobs.delete(key)
    schedulePersist(true)
    return { removed: true, reason: '' }
  }

  /**
   * 一次删掉**一批传输记录**（0.4.7，界面上的「一键删除」）。
   *
   * family: 'upload' | 'download' | ''（空 = 全部）
   * 同样只删记录，不动任何文件。正在跑的任务会被跳过并如实回报数量。
   */
  function removeJobRecords(params = {}) {
    const family = params.family === 'upload' || params.family === 'download' ? params.family : ''
    let removed = 0
    let skipped = 0
    for (const [key, job] of [...jobs.entries()]) {
      if (family && jobFamily(job.kind) !== family) continue
      if (job.state === 'running') {
        skipped += 1
        continue
      }
      jobs.delete(key)
      removed += 1
    }
    if (removed > 0) schedulePersist(true)
    return { removed, skipped, family }
  }

  /**
   * 传输记录文件夹在哪。
   *
   * 用户要求记录「永不删除」，那就得让他能自己找到、自己备份/清理这个文件 ——
   * 所以界面上不再有「清空记录」，而是「打开记录所在文件夹」。
   */
  function transfersFileInfo() {
    return {
      // ⚠️ 只回文件名，不回绝对路径（那里带 Windows 用户名）。
      fileName: basename(transfersFile),
      // 点「打开」时才由宿主自己 spawn 资源管理器，路径不出接口。
      exists: existsSync(transfersFile),
      count: jobs.size,
    }
  }

  /**
   * 上传本地文件。流程见 transfer.js 顶部的注释。
   * 注意：整个文件只流式读一遍算哈希，分片也是流式 PUT，不把文件读进内存。
   */
  async function uploadFile(localPath, parentFileId, nameOverride, job) {
    // 单文件任务是「这个任务就是这个文件」，所以它负责维护 total / phase；
    // 文件夹任务由 uploadFolder 统一管进度，子文件不要抢。
    const solo = job.kind === 'upload'
    const stats = statSync(localPath)
    if (!stats.isFile()) throw new Error(`不是一个文件：${localPath}`)
    const size = stats.size
    const fileName = String(nameOverride || basename(localPath))
    const partInfos = buildPartInfos(size, partSizeFor(size))

    // 每个文件对进度的贡献恒等于它的字节数 —— 不管是真传了、秒传了，
    // 还是服务端压根没给分片地址。否则 total（按本地文件大小算出来的）
    // 永远对不上 done，进度条就卡在中间到不了 100%。
    const startDone = job.done
    const settle = () => {
      const gained = job.done - startDone
      if (gained < size) job.done += size - gained
    }

    if (solo) {
      job.total = size
      job.phase = 'hash'
    }
    const contentHash = await sha256File(localPath)
    if (job.signal.aborted) throw new Error('已取消')

    if (solo) job.phase = 'create'
    const created = await withHostRetry(() =>
      call(personalUrl('/file/create'), {
        contentHash,
        contentHashAlgorithm: 'SHA256',
        contentType: UPLOAD_CONTENT_TYPE,
        parallelUpload: false,
        partInfos: partInfos.slice(0, PART_BATCH),
        size,
        parentFileId: parentFileId || ROOT_ID,
        name: fileName,
        type: 'file',
        fileRenameMode: 'auto_rename',
      }),
    )

    const task = created?.data ?? {}
    if (task.exist === true || task.rapidUpload === true) {
      settle() // 秒传：字节没走网络，但这个文件确实「传完了」
      return {
        dedup: true,
        fileId: task.fileId ?? null,
        name: task.fileName ?? fileName,
        size,
        message: '网盘里已有完全相同的内容，服务端直接秒传，没有真的传数据。',
      }
    }

    const fileId = task.fileId
    const uploadId = task.uploadId
    if (!fileId || !uploadId) {
      throw new Error('创建上传任务失败：服务端没返回 fileId / uploadId')
    }

    /**
     * 0.6.3：从这一刻起，网盘上已经有一个**没传完的占位文件**了。
     *
     * 用户中途点「中止」，那个文件会留在网盘里（服务端不会自己收回），
     * 表现就是「一个 0 字节 / 半截的文件」。所以把它登记进 partialRemoteIds，
     * 让「删除」按钮能把它一起清掉。
     *
     * 传成功之后立刻从名单里摘掉 —— 那是成品，不是残留。
     */
    if (!Array.isArray(job.partialRemoteIds)) job.partialRemoteIds = []
    job.partialRemoteIds.push(String(fileId))

    if (solo) job.phase = 'upload'
    const account = accountOf()
    /**
     * 跨批次累计「已成功 PUT 的分片号」。
     * 分片地址是分批下发的（前 100 个来自 create，超出走 getUploadUrl），
     * 所以完整性校验必须跨批次累计，绝不能在单次 putParts 里要求全量齐全。
     */
    const completedParts = new Set()
    const partOptions = { ...uploadOptions, completedParts, logger }

    /**
     * 服务端少返回分片 / 条目缺 uploadUrl 时要能查：先打日志记录**真实响应形态**，
     * 再由下面的完整性校验兜底失败（不静默跳过、不谎报完成）。
     */
    const logBatchShape = (returned, expectedBatch) => {
      const list = Array.isArray(returned) ? returned : []
      const expectedCount = Array.isArray(expectedBatch) ? expectedBatch.length : 0
      const withoutUrl = list.filter((item) => item && !item.uploadUrl).length
      if (list.length < expectedCount || withoutUrl > 0) {
        try {
          logger?.warn?.(
            `mobile-cloud: 分片地址响应异常：期望 ${expectedCount} 条，实际 ${list.length} 条，缺 uploadUrl ${withoutUrl} 条；` +
              `原始响应=${JSON.stringify(list).slice(0, 400)}`,
          )
        } catch {
          /* 日志失败不影响上传 */
        }
      }
    }

    logBatchShape(task.partInfos, partInfos.slice(0, PART_BATCH))
    await putParts(partInfos, task.partInfos, localPath, (n) => {
      job.done += n
    }, job.signal, null, partOptions)

    // 超过 100 个分片要分批取上传地址
    for (let index = PART_BATCH; index < partInfos.length; index += PART_BATCH) {
      const batch = partInfos.slice(index, index + PART_BATCH)
      const more = await withHostRetry(() =>
        call(personalUrl('/file/getUploadUrl'), {
          fileId,
          uploadId,
          partInfos: batch,
          commonAccountInfo: { account, accountType: 1 },
        }),
      )
      logBatchShape(more?.data?.partInfos, batch)
      await putParts(partInfos, more?.data?.partInfos, localPath, (n) => {
        job.done += n
      }, job.signal, null, partOptions)
    }

    /**
     * 🔴 0.6.8 问题 1：complete 之前**跨批次**校验分片完整性。
     * 覆盖「服务端少返回分片」和「条目缺 uploadUrl 被跳过」两种静默缺块。
     * 缺失就中止 complete，任务报失败并写明缺第几个分片。
     */
    const coverage = verifyPartCoverage(partInfos, completedParts)
    if (!coverage.ok) {
      throw new Error(
        `分片未传完整，已中止上传（不会调用 complete，避免网盘上留下缺块却显示完成的文件）：` +
          `缺第 ${coverage.missing.join('、')} 个分片（应传 ${coverage.expectedCount} 个，成功 ${coverage.doneCount} 个）`,
      )
    }

    if (solo) job.phase = 'complete'
    await withHostRetry(() =>
      call(personalUrl('/file/complete'), {
        contentHash,
        contentHashAlgorithm: 'SHA256',
        fileId,
        uploadId,
      }),
    )

    settle()
    invalidateListings()
    // 传完了：这个 fileId 是成品，从「残留」名单里摘掉（0.6.3）
    if (Array.isArray(job.partialRemoteIds)) {
      job.partialRemoteIds = job.partialRemoteIds.filter((id) => String(id) !== String(fileId))
    }

    return {
      dedup: false,
      fileId,
      name: task.fileName ?? fileName,
      size,
      parts: partInfos.length,
    }
  }

  /** 上传整个本地文件夹：远端按同样结构建好（同名文件夹直接复用） */
  async function uploadFolder(localPath, parentFileId, job) {
    recentFolders.clear()
    const stats = statSync(localPath)
    if (!stats.isDirectory()) throw new Error(`不是一个文件夹：${localPath}`)

    job.phase = 'scan'
    const tree = { dirs: [], files: [] }
    await walkLocal(localPath, '', tree)
    job.total = tree.files.reduce((sum, file) => sum + file.size, 0)
    job.fileCount = tree.files.length
    if (job.signal.aborted) throw new Error('已取消')

    const rootName = basename(localPath)
    const rootId = await ensureFolder(parentFileId || ROOT_ID, rootName)
    const idMap = new Map([['', rootId]])

    job.phase = 'create'
    for (const dir of tree.dirs) {
      if (job.signal.aborted) throw new Error('已取消')
      job.currentFile = dir
      const parentRel = dirname(dir)
      const parentRemote = idMap.get(parentRel === '.' ? '' : parentRel) ?? rootId
      idMap.set(dir, await ensureFolder(parentRemote, basename(dir)))
    }

    job.phase = 'upload'
    for (const file of tree.files) {
      if (job.signal.aborted) throw new Error('已取消')
      job.currentFile = file.relative
      const parentRel = dirname(file.relative)
      const parentRemote = idMap.get(parentRel === '.' ? '' : parentRel) ?? rootId
      await uploadFile(file.local, parentRemote, basename(file.relative), job)
    }
    job.currentFile = null
    invalidateListings()
    return { rootId, name: rootName, files: tree.files.length, bytes: job.done }
  }

  /**
   * 给「拖拽上传」用：拖进来的文件浏览器只给字节、不给真实路径，
   * 所以先把请求体落到临时文件，走完正常上传流程再删掉。
   */
  async function uploadFromTempPath(tempPath, parentFileId, name, job) {
    try {
      return await uploadFile(tempPath, parentFileId, name, job)
    } finally {
      rmSync(tempPath, { force: true })
    }
  }

  /** 把网盘文件流式下载到本地路径（先写 .part-xxx 再改名，失败不留半个文件） */
  async function downloadFile(fileId, localPath, job) {
    const url = await getDownloadUrl(fileId)
    const response = await fetch(url, { redirect: 'follow', signal: job.signal })
    if (!response.ok) throw new Error(`下载失败 HTTP ${response.status}`)
    const total = Number(response.headers.get('content-length')) || 0
    // 文件夹模式下 total 已经是整棵树的合计，别被单个文件覆盖
    if (total && !job.total) job.total = total

    job.phase = 'download'
    await streamToFile(response.body, localPath, (bytes) => {
      job.done += bytes
    }, job.signal, (tempPath) => {
      // 0.6.3：把写到一半的临时文件登记进任务，供「删除残留」用
      rememberPartial(job, tempPath)
    }, { idleTimeoutMs: downloadIdleOption })
    return { localPath, bytes: job.done }
  }

  /**
   * 登记一条「这次传输造出来的本地残留」（0.6.3）。
   *
   * 只接受 `.part-xxxx` 这种临时文件，别的一律不收 —— 这是「删除残留」唯一的
   * 判断依据，收错一个就会删到用户的文件。
   */
  function rememberPartial(job, filePath) {
    if (!job || typeof filePath !== 'string' || !filePath.trim()) return
    const value = filePath.trim()
    if (!/\.part-[0-9a-f]+$/i.test(value)) return
    if (!Array.isArray(job.partialPaths)) job.partialPaths = []
    if (!job.partialPaths.includes(value)) job.partialPaths.push(value)
  }

  /**
   * 递归列出一棵目录树。
   * 移动云盘没有「打包下载」的公开端点（OpenList 的驱动遇到目录直接 NotFile），
   * 所以文件夹下载只能先把树走一遍，再逐个文件下。
   *
   * 返回里同时带上**空目录**（`dirs`）—— 否则下完之后本地会少掉那些空文件夹，
   * 用户看到的结构和网盘对不上。
   *
   * 🔴 0.5.2：`item.name` 是云端给的**外部数据**，可能是 `../../evil.txt`、
   * `..\\..\\evil.txt`、`/tmp/evil.txt`、`C:\\Windows\\evil.txt`、
   * `\\\\server\\share\\evil.txt`。拼进相对路径之后，落盘那一步就会写到
   * 目标目录之外。所以这里先用 safeRelativeName()（模块级纯函数）过滤，
   * 落盘那一层再用 safeJoin() 兜一道 —— 双保险，任何一层都能单独挡住。
   */
  async function collectFolder(folderId, prefix, out, depth = 0) {
    if (depth > 32) throw new Error('目录层级过深，可能在打转，已中止')
    let cursor = ''
    do {
      const page = await listFiles(folderId, cursor)
      for (const item of page.items) {
        const safeName = safeRelativeName(prefix, item.name)
        if (safeName === null) {
          /**
           * 越界 / 非法名字：收进 `out.skipped`，不递归、不入列。
           * 不静默改名（那会让用户以为下到了别的东西），也不整批失败。
           * 落盘那一层还会再过一道 safeJoin，双保险。
           */
          out.skipped.push({
            name: String(item.name ?? ''),
            parent: prefix || '/',
            reason: '路径越界或名字非法',
          })
          continue
        }
        if (item.type === 'folder') {
          out.dirs.push(safeName)
          await collectFolder(item.id, safeName, out, depth + 1)
        } else {
          out.files.push({ fileId: item.id, relative: safeName, size: item.size })
        }
      }
      cursor = page.nextCursor || ''
    } while (cursor)
  }

  /**
   * 下载整个文件夹（0.4.0 重做：「模仿中国移动云盘网页端的文件夹下载方式」）。
   *
   * 网页端不是逐个遍历 children 下载的。实测（从 yun.139.com 的 JS bundle 里扒出来
   * 并用真实账号验证过）它走的是**服务端打包**：
   *
   *   1. POST {host}/file/archiveFiles  { fileIds:[文件夹id], name:'xxx.zip' }
   *        → { data: { taskId, downloadUrl } }   ← 两者二选一
   *   2. 若只有 taskId：每秒轮询 POST {host}/task/get { taskId }
   *        响应结构是 **data.taskInfo.status**（不是 taskResult.taskInfo.status！）
   *        status ∈ Running / Succeed / Failed
   *        Succeed 时链接在 **data.extraData**（一个 JSON 字符串，要再 parse 一次）
   *        里取 `.url`，那是带签名的 zip 直链（实测有效期 900 秒）。
   *   3. 把那个 zip 直链流式下载到本地。
   *
   * 这样只有一个网络请求 + 一次打包等待，比逐个文件下快得多，目录结构也是服务端
   * 打好的（不会丢空目录、不会因为某个文件失败就整批废掉）。
   *
   * ⚠️ 服务端限制：同一账号**同时只允许一个打包任务**
   * （网页端硬闸：「有下载任务执行中，请等待完成后再试」，
   * 错误码 04010307 = 运行任务数达到系统限制）。所以这里必须串行 ——
   * 用 archiveQueue 把并发压到 1。
   *
   * ⚠️ 打包失败要给退路：超时（04010308）/ 超大（00010306）/ 超量（00010305）
   * 这几类**不能重试**（会白白消耗任务配额），直接回落成逐文件下载。
   */
  let archiveChain = Promise.resolve()

  /** 把「打包下载」串行化：同一个账号同时只能有一个打包任务。 */
  function runExclusive(task) {
    const next = archiveChain.then(task, task)
    // 别让链条因为某一次失败而断掉
    archiveChain = next.then(() => undefined, () => undefined)
    return next
  }

  /** 这几个错误码重试没用（配额 / 超限 / 超时），要直接回落。 */
  const ARCHIVE_FATAL_CODES = new Set(['04010307', '04010308', '00010306', '00010305', '00010012'])

  /**
   * 请求服务端把一批 fileId 打成 zip，返回 zip 直链。
   *
   * job 用来报进度（phase / done / total 由调用方维护，这里只更新 phase）。
   */
  async function requestArchiveUrl(fileIds, zipName, job) {
    const ids = (Array.isArray(fileIds) ? fileIds : []).map(String).filter(Boolean)
    if (!ids.length) throw new Error('没有要打包的文件')

    if (job) job.phase = 'archive'
    const created = await withHostRetry(() =>
      call(personalUrl('/file/archiveFiles'), { fileIds: ids, name: zipName }),
    )
    const data = created?.data ?? {}

    // 分支 A：直接给了链接
    if (typeof data.url === 'string' && data.url) return data.url
    if (typeof data.downloadUrl === 'string' && data.downloadUrl) return data.downloadUrl

    // 分支 B：异步任务，要轮询
    const taskId = data.taskId
    if (!taskId) {
      throw new Error('服务端既没给打包直链、也没给任务号')
    }

    /**
     * 轮询。实测单次打包（不大的目录）1~2 秒就 Succeed，大目录可能几十秒。
     * 上限给 10 分钟：再久基本就是服务端排队卡住，让用户重试更好。
     * 每 1 秒一次，和网页端一致。
     */
    const deadline = Date.now() + 10 * 60 * 1000
    while (Date.now() < deadline) {
      if (job?.signal?.aborted) throw new Error('已取消')
      await sleep(1000)
      const got = await withHostRetry(() => call(personalUrl('/task/get'), { taskId }))
      const info = got?.data?.taskInfo ?? {}
      const status = String(info.status ?? '')
      if (job) {
        // 服务端给的 progress 是百分比，换算成「假装已经走了多少字节」不现实，
        // 所以这里只把 phase 换成 archive，进度条走不确定态（界面已经支持）。
        job.currentFile = `正在打包（${info.progress ?? 0}%）`
      }
      if (status === 'Succeed') {
        const extraRaw = got?.data?.extraData
        let parsed = null
        try {
          parsed = typeof extraRaw === 'string' ? JSON.parse(extraRaw) : extraRaw
        } catch (error) {
          throw new Error(`打包任务完成了，但解不出下载地址（${errorMessage(error)}）`)
        }
        const url = parsed?.url || parsed?.downloadUrl
        if (!url) throw new Error('打包任务完成了，但响应里没有 zip 地址')
        return String(url)
      }
      if (status === 'Failed') {
        const code = String(info.code ?? '')
        const message = String(info.message ?? '打包失败')
        const error = new Error(`打包失败：${message}${code ? `（${code}）` : ''}`)
        error.archiveFatal = ARCHIVE_FATAL_CODES.has(code) || true // Failed 一律不重试
        error.archiveCode = code
        throw error
      }
    }
    throw new Error('打包超时：服务端 10 分钟都没给出 zip 地址，请稍后重试。')
  }

  /**
   * 下载整个文件夹。
   *
   * preferred: 'archive'（默认，服务端打包成一个 zip）| 'files'（逐个下载）
   * 打包失败时**自动回落**成逐个下载，保证「点了就一定能下到东西」。
   */
  async function downloadFolder(folderId, localDir, job, options = {}) {
    const mode = options.mode === 'files' ? 'files' : 'archive'
    const folderName = String(options.folderName || '').trim()

    if (mode === 'archive') {
      try {
        return await runExclusive(() => downloadFolderAsArchive(folderId, localDir, job, folderName))
      } catch (error) {
        if (job.signal.aborted) throw new Error('已取消')
        logger?.warn?.(`mobile-cloud: 打包下载失败，回落成逐个下载（${errorMessage(error)}）`)
        if (job) {
          job.currentFile = `打包下载不可用（${errorMessage(error)}），改成逐个文件下载…`
        }
        return downloadFolderFileByFile(folderId, localDir, job)
      }
    }
    return downloadFolderFileByFile(folderId, localDir, job)
  }

  /** 服务端打包 → 一个 zip 落盘。 */
  async function downloadFolderAsArchive(folderId, localDir, job, folderName) {
    job.phase = 'scan'
    /**
     * 0.5.2：`folderName` 是云端目录名（外部数据），会同时进
     * ① 发给服务端的 zip 名、② 本地落盘路径。这里统一摘成「纯文件名」，
     * 去掉任何目录分隔符 / `..` / 盘符 —— 落盘再走一次 safeJoin 兜底。
     */
    const zipBase = safeFileName(folderName || 'download')
    const url = await requestArchiveUrl([folderId], `${zipBase}.zip`, job)
    if (job.signal.aborted) throw new Error('已取消')

    job.phase = 'download'
    mkdirSync(localDir, { recursive: true })
    const zipPath = safeJoin(localDir, `${zipBase}.zip`)
    if (zipPath === null) throw new Error('目录名里含有非法路径片段，已拒绝写入')
    job.total = 0
    job.currentFile = null

    const response = await fetch(url, { redirect: 'follow', signal: job.signal })
    if (!response.ok) throw new Error(`下载 zip 失败 HTTP ${response.status}`)
    const total = Number(response.headers.get('content-length')) || 0
    if (total) job.total = total
    job.done = 0
    await streamToFile(response.body, zipPath, (bytes) => {
      job.done += bytes
    }, job.signal, (tempPath) => {
      rememberPartial(job, tempPath)
    }, { idleTimeoutMs: downloadIdleOption })

    return {
      localDir,
      zipPath,
      packed: true,
      files: 1,
      bytes: job.done,
      message: '服务端已经把它打成一个 zip 下载下来了。',
    }
  }

  /**
   * 递归列出一棵目录树（逐个下载用）。
   *
   * ⚠️ 0.5.2：这条函数以前是**第二份**定义，和上面那个一模一样 ——
   * 后定义覆盖前定义，于是安全校验被整段顶掉（改上面那份等于没改）。
   * 现在只保留上面那一份（带 safeRelativeName 越界过滤），这里不再重复定义。
   *
   * 返回里同时带上**空目录**（`dirs`）—— 否则下完之后本地会少掉那些空文件夹，
   * 用户看到的结构和网盘对不上。
   */

  /** 逐个文件下载的回落路径（打包不可用时才走）。 */
  async function downloadFolderFileByFile(folderId, localDir, job) {
    job.phase = 'scan'
    /**
     * skipped：collectFolder 阶段就判定为越界 / 非法名字的条目。
     * 它们不会进入 files/dirs，但要在结果里报出来 —— 不能静默消失。
     */
    const tree = { dirs: [], files: [], skipped: [] }
    await collectFolder(folderId, '', tree)
    job.total = tree.files.reduce((sum, file) => sum + (Number(file.size) || 0), 0)
    job.fileCount = tree.files.length
    job.phase = 'download'

    // 失败清单从这里开始收集：collectFolder 阶段跳过的先记进去
    const failures = tree.skipped.map((entry) => ({
      relative: entry.name,
      error: entry.reason,
    }))

    // 目录先建出来（空目录也要有），否则结构和网盘对不上。
    // 🔴 0.5.2：`tree.dirs` 里已经是 collectFolder 归一过的相对路径，
    // 但落盘这一层仍然要再过一次 safeJoin —— 不能只信任上游。
    mkdirSync(localDir, { recursive: true })
    const rootResolved = resolve(localDir)
    /**
     * 0.6.8 问题 3：解析下载目录本身的真实路径。
     * 它可能是用户故意设的 junction（链到别的盘），所以 root 也要 realpath 后再比 ——
     * 只解析目标会把全部下载误拒。
     */
    const rootReal = safeRealpath(localDir)
    if (!rootReal) {
      throw new Error('无法解析下载目录的真实路径（目录不存在或无权访问）')
    }
    for (const dir of tree.dirs) {
      const dirPath = safeJoin(localDir, dir)
      if (dirPath === null) {
        // 越界目录：不建、记为失败、继续下别的
        failures.push({ relative: dir, error: '路径越界，已跳过（不会写到目标目录之外）' })
        logger?.warn?.(`mobile-cloud: 跳过越界的本地目录 ${dir}`)
        continue
      }
      /**
       * 🔴 逐级建目录 + 每级 realpath 核实真实路径仍在 rootReal 内。
       * 绝不能 mkdirSync(recursive) 一把梭 —— 否则遇到预先埋好的符号链接/junction，
       * 建目录那一步就已经在目标目录之外建了空目录。
       */
      if (!ensureDirInsideReal(rootResolved, rootReal, dirPath)) {
        failures.push({ relative: dir, error: '路径越界（经符号链接/junction 解析后落到目标目录之外），已跳过' })
        logger?.warn?.(`mobile-cloud: 跳过经链接越界的本地目录 ${dir}`)
      }
    }

    if (!tree.files.length) {
      return {
        localDir,
        dirs: tree.dirs.length,
        files: 0,
        bytes: 0,
        failed: failures,
        packed: false,
        message: failures.length
          ? `这个文件夹里没有可下载的文件（${failures.length} 个条目因路径非法被跳过）。`
          : '这个文件夹是空的（已经建好对应的空目录）。',
      }
    }

    const concurrency = Math.min(3, Math.max(1, tree.files.length))
    let cursorIndex = 0

    /** 下一个待下载的文件（多个 worker 抢着取，天然去重）。 */
    function nextFile() {
      if (job.signal.aborted) return null
      if (cursorIndex >= tree.files.length) return null
      const file = tree.files[cursorIndex]
      cursorIndex += 1
      return file
    }

    async function worker() {
      let file = nextFile()
      while (file) {
        if (job.signal.aborted) return
        job.currentFile = file.relative
        /**
         * 🔴 0.5.2 的关键一道：写文件前用 safeJoin 解析并校验。
         * 越界就记失败 + 继续下一个，**不静默改名、也不整批中断**。
         */
        const targetPath = safeJoin(localDir, file.relative)
        if (targetPath === null) {
          failures.push({ relative: file.relative, error: '路径越界，已跳过（不会写到目标目录之外）' })
          logger?.warn?.(`mobile-cloud: 跳过越界的下载目标 ${file.relative}`)
          file = nextFile()
          continue
        }
        // 兜底：即便 safeJoin 通过，也再核一次它确实在 localDir 里
        if (!isInside(rootResolved, targetPath)) {
          failures.push({ relative: file.relative, error: '路径越界，已跳过（不会写到目标目录之外）' })
          file = nextFile()
          continue
        }
        /**
         * 0.6.8 问题 3：写文件前再核**真实路径**（父目录可能是指向外部的 link）。
         * 逐级建父目录并 realpath 核实，越界记失败跳过、不整批中断。
         */
        if (!ensureDirInsideReal(rootResolved, rootReal, dirname(targetPath))) {
          failures.push({ relative: file.relative, error: '路径越界（经符号链接/junction 解析后落到目标目录之外），已跳过' })
          logger?.warn?.(`mobile-cloud: 跳过经链接越界的下载目标 ${file.relative}`)
          file = nextFile()
          continue
        }
        let attempt = 0
        let lastError = null
        while (attempt < 3) {
          attempt += 1
          try {
            await downloadOneFile(file.fileId, targetPath, job, file.size)
            lastError = null
            break
          } catch (error) {
            lastError = error
            if (job.signal.aborted) return
            if (attempt < 3) await sleep(600 * attempt)
          }
        }
        if (lastError) {
          failures.push({ relative: file.relative, error: errorMessage(lastError) })
        }
        file = nextFile()
      }
    }

    await Promise.all(Array.from({ length: concurrency }, () => worker()))
    job.currentFile = null

    if (job.signal.aborted) throw new Error('已取消')

    return {
      localDir,
      dirs: tree.dirs.length,
      files: tree.files.length - failures.length,
      bytes: job.done,
      failed: failures,
      packed: false,
      message: failures.length
        ? `有 ${failures.length} 个文件没能下载（其余 ${tree.files.length - failures.length} 个已完成）。`
        : undefined,
    }
  }

  /**
   * 下载单个文件到指定路径，并保证「这一个文件」对进度的贡献恒等于它的大小。
   *
   * 为什么单独包一层：文件夹逐个下载时 total 是整棵树的合计，
   * 而 CDN 返回的 content-length 可能缺、也可能和列表里的 size 不一致，
   * 直接把流字节数累进 job.done 会让进度条永远差一截。
   */
  async function downloadOneFile(fileId, localPath, job, expectedSize) {
    const before = job.done
    await downloadFile(fileId, localPath, job)
    const gained = job.done - before
    const expected = Number(expectedSize) || 0
    if (expected > 0 && gained < expected) job.done += expected - gained
  }

  async function getQuota() {
    const value = assertAuthorized()
    // 注意：OpenList 在没有 userDomainId 时直接拒绝查询，但那是它自己的保守判断，
    // 接口本身未必校验。所以这里照样发出去，让上游自己决定。
    const json = await call(
      `${USER_HOST}/user/disk/quota/detail`,
      { userDomainId: value.userDomainId || '' },
      { personal: false },
    )
    const data = json?.data ?? {}
    /**
     * 单位是 **MB**。
     *
     * 实测原始返回：
     *   { diskSize: 4849664, freeDiskSize: 4209451,
     *     quotaList: [{ driveName: '个人云（我的文件）', usedSize: 640077 }, ...] }
     *
     * 4849664 MB ÷ 1024 = 4736 GB ≈ 4.63 TB —— 这个账号的实际容量就是 4.6T，
     * 由用户本人确认过。
     *
     * ⚠️ 踩过的坑（0.6.4 一度改错）：
     * 光看数字，4849664 既可以是 KB（→4.63 GB）也可以是 MB（→4.63 TB），
     * 无法从量级推断。当时用「625 MB 比 625 GB 更合理」这种**主观感觉**去判断，
     * 就把正确的 MB 改成了 KB，把 4.6T 显示成 4.6G。
     *
     * 「diskSize - freeDiskSize === quotaList 合计」只能证明三个字段**单位相同**，
     * 证明不了单位是哪个 —— 两种解释下这个等式都成立，所以它不能当判据。
     *
     * 真正的判据只有一条：**用户的账号实际是多少容量**。
     * 以后要动这里，先去 139 网页端核对一次真实容量，别靠数字猜。
     */
    const totalBytes = Number(data.diskSize ?? 0) * MB
    const freeBytes = Number(data.freeDiskSize ?? 0) * MB
    if (!totalBytes) {
      throw new Error(
        value.userDomainId
          ? '容量接口没返回 diskSize'
          : '容量接口返回空（大概率确实需要 userDomainId）：请在面板「用户域 ID」里填 Cookie 的 ud_id',
      )
    }
    return {
      totalBytes,
      freeBytes,
      usedBytes: Math.max(0, totalBytes - freeBytes),
    }
  }

  async function status() {
    /**
     * 校验令牌是否临近过期（<15 天才联网续期）时，正常情况根本不发请求；
     * 但为了「刷新页面 / 切回标签不卡在加载中」，这里仍然并发发起 host 解析与容量查询。
     * 容量结果 30 秒内复用（同一账号），host 解析有 in-flight 去重。
     */
    const value = credential
    let account = null
    let expiresAt = null
    let quota = null
    let quotaError = null
    if (value?.authorization) {
      try {
        const info = decodeAuthorization(value.authorization)
        account = info.account
        expiresAt = info.expiration
        await ensureFresh()
      } catch (error) {
        quotaError = errorMessage(error)
      }
      if (!quotaError) {
        /**
         * 0.6.7：host 解析与容量查询**并行**，二者互不依赖。
         *
         * 以前串行：先 ensureFresh → 再 getQuota → 再 ensureHost。
         * 冷启动那一轮 route policy 要 1~3 秒、容量又要几百毫秒，
         * 于是用户点「移动云盘」标签时「加载中…」会挂好几秒。
         * 现在并发跑，并且 host 解析有 in-flight 去重（/list 同时进来不会问两遍）。
         * 容量带 30 秒短缓存（key 绑定账号 + userDomainId，换账号不会串），
         * 刷新 / 写操作 / 清除授权时失效。
         */
        const quotaKey = `${String(value.authorization || '').slice(-24)}|${String(value.userDomainId || '')}`
        const cachedQuota = quotaKey === statusQuotaKey ? statusQuotaCache.get('quota') : null
        if (cachedQuota) quota = cachedQuota
        const tasks = []
        if (!cachedQuota) {
          tasks.push(
            getQuota().then(
              (result) => {
                quota = result
                statusQuotaKey = quotaKey
                statusQuotaCache.set('quota', result)
              },
              (error) => {
                quotaError = errorMessage(error)
              },
            ),
          )
        }
        tasks.push(
          ensureHost().catch(() => {
            /* host 解析失败不影响状态展示 */
          }),
        )
        /**
         * 最多等 1.2 秒：host / 容量任何一项慢到离谱时，先把 authorized 等关键字段
         * 回给页面（列表请求会继续等同一个 hostPromise，不会重复问）。
         */
        let releaseTimer = null
        const all = Promise.all(tasks)
        const quick = new Promise((resolveQuick) => {
          releaseTimer = setTimeout(resolveQuick, 1200)
          if (typeof releaseTimer.unref === 'function') releaseTimer.unref()
        })
        await Promise.race([all, quick])
        if (releaseTimer !== null) clearTimeout(releaseTimer)
      }
    }
    return {
      ok: true,
      authorized: Boolean(value?.authorization),
      // 只给脱敏版：完整账号（手机号）不出这个接口，免得随手 F12 就能看到。
      accountMasked: maskAccount(account),
      expiresAt,
      // 凭据被服务端判定失效（过期/改密/踢下线）→ 界面直接引导重新登录，
      // 而不是把「认证失败(05050006)」这种原始错误码丢给用户。
      needsReauth: Boolean(quotaError && /认证失败|暂无权限|授权已过期|登录失败/.test(quotaError)),
      userDomainId: value?.userDomainId ?? null,
      // 只回文件名：完整路径带 Windows 用户名（C:\Users\<名字>\...），没必要发出去。
      credentialFileName: basename(store.file),
      /**
       * 0.6.5 问题 4：凭据到底是怎么存的，如实告诉界面。
       * `{ encrypted, backend:'dpapi'|'local-key', warning }` —— 非 Windows 上
       * 界面据此提示「没有系统凭据库，是本机密钥加密」。
       */
      credentialStorage: typeof store.storageInfo === 'function' ? store.storageInfo() : null,
      quota,
      quotaError,
      host,
      /**
       * 🔴 0.6.5 问题 9：**不再回完整绝对路径**。
       *
       * 以前这里是 `defaultDownloadDir: C:\Users\<名字>\Downloads\dsh-mcloud`，
       * 虽然只在本机回，但没有理由把用户名和目录结构发进浏览器。
       * 现在只回「有没有默认目录」+「末级目录名」，界面显示「下载到：dsh-mcloud」；
       * 真要用完整路径（下载落点）走 `/download` / `/reveal-download-folder` 这类写接口。
       */
      hasDefaultDownloadDir: Boolean(defaultDownloadDir),
      defaultDownloadDirName: basename(defaultDownloadDir),
      storageType: 'personal_new',
    }
  }

  async function authorize(authorization, userDomainId) {
    const cleaned = String(authorization ?? '').trim().replace(/^Basic\s+/i, '')
    if (!cleaned) throw new Error('Authorization 不能为空')
    const info = decodeAuthorization(cleaned)
    update({ authorization: cleaned, userDomainId: String(userDomainId ?? '').trim() })
    host = null
    await ensureHost()
    let quota = null
    let quotaError = null
    try {
      quota = await getQuota()
    } catch (error) {
      quotaError = errorMessage(error)
    }
    return { accountMasked: maskAccount(info.account), quota, quotaError }
  }

  /**
   * 用账号密码登录，换出 Authorization。
   *
   * rememberPassword = true 时把账号密码也存进凭据文件（DPAPI 加密），
   * 否则**只在内存里用一次，用完即弃**。
   */
  async function login(account, password, rememberPassword) {
    const cleanAccount = String(account ?? '').trim()
    const cleanPassword = String(password ?? '')
    if (!cleanAccount) throw new Error('请填写手机号或邮箱')
    if (!cleanPassword) throw new Error('请填写密码')

    const result = await loginWithPassword(cleanAccount, cleanPassword)
    const next = {
      authorization: result.authorization,
      userDomainId: result.userDomainId || '',
      // 0.6.5 问题 5：没勾「记住密码」时显式清空 —— 否则 update() 会沿用上一条，
      // 用户明明取消了勾选，旧密码还会继续留在盘上。
      savedAccount: '',
      savedPassword: '',
    }
    if (rememberPassword === true) {
      next.savedAccount = cleanAccount
      next.savedPassword = cleanPassword
    }
    update(next)
    host = null
    await ensureHost()

    let quota = null
    let quotaError = null
    try {
      quota = await getQuota()
    } catch (error) {
      quotaError = errorMessage(error)
    }
    return {
      accountMasked: maskAccount(result.account),
      quota,
      quotaError,
      rememberPassword: rememberPassword === true,
    }
  }

  /** 读回已保存的账号（密码不回传，只告诉前端「有没有存」）。 */
  function savedLogin() {
    const value = credential
    if (!value || !value.savedAccount) return { hasSaved: false, account: null }
    // `account` 要能让登录页预填，所以只能是完整值（和以前一致）；
    // 界面上展示用的是 status.accountMasked，不是这个字段。
    return { hasSaved: true, account: value.savedAccount, accountMasked: maskAccount(value.savedAccount) }
  }

  // ---------------------------------------------------------- 扫码登录
  /**
   * 扫码登录（0.6.0 重做）。
   *
   * 🔴 用户要求：「点开始扫码登录就在那个授权页面多一个二维码，不是再弹出浏览器扫码」。
   *
   * 所以不再拉起浏览器，改成宿主自己按网页版协议开一个二维码会话
   * （见 lib/qr-login.js）：公钥 → RSA 加密 skey → 二维码内容是
   * `https://yun.139.com/w/#/qrcLogin?sID=..&dID=..&cType=9` → 每 2 秒轮询 thirdlogin。
   *
   * 安全边界：
   *   · sID / skey / AESKey **只存在宿主内存**，接口只回二维码图片（data URL）；
   *   · 不监听任何本地端口，也就没有可被本机其它进程利用的入口；
   *   · 会话结束（成功 / 过期 / 取消）立刻 dispose，敏感字段随对象一起丢弃。
   */
  let scanSession = null

  /**
   * 停掉旧会话的定时器、把二维码会话清干净。
   *
   * 🔴 0.6.0 只清了定时器 + 调了 qr.dispose()，**session.qr 还挂着** ——
   * 那个对象里装着 skey / AESKey，一直留到下一次扫码才被替换掉。
   * 现在调完 dispose() 立刻把引用置 null：宿主内存里不再有任何指向它的路径。
   */
  function disposeScanSession(session) {
    if (!session) return
    if (session.timer) {
      clearInterval(session.timer)
      session.timer = null
    }
    if (session.qr) {
      try {
        session.qr.dispose?.()
      } catch {
        /* 已经关了 */
      }
      session.qr = null
    }
  }

  function startScan() {
    if (scanSession && scanSession.state === 'waiting') {
      return { ...snapshotScan() }
    }
    disposeScanSession(scanSession)

    const session = {
      id: randomUUID().slice(0, 8),
      state: 'starting',
      message: '正在生成二维码…',
      startedAt: Date.now(),
      error: null,
      timer: null,
      qr: null,
    }
    scanSession = session

    session.promise = (async () => {
      try {
        const qr = await createQrSession()
        session.qr = qr
        session.state = 'waiting'
        session.message = '请用中国移动云盘 App 扫码'
        session.expiresAt = qr.expiresAt

        // 每 2 秒问一次。轮询里的失败都已经被 createQrSession 折成「等待」，
        // 所以这里不需要 try/catch 包住正文，只兜底「会话已经换人」这一种情况。
        session.timer = setInterval(() => {
          if (scanSession !== session) {
            disposeScanSession(session)
            return
          }
          if (session.polling) return
          session.polling = true
          qr.poll()
            .then((result) => {
              session.polling = false
              if (scanSession !== session) return
              session.phase = result.state
              if (result.state === 'done') {
                session.state = 'done'
                session.message = '登录成功'
                session.result = { accountMasked: maskAccount(result.account) }
                disposeScanSession(session)
                // 存凭据（扫码拿到的令牌同样支持自动续期）
                update({
                  authorization: result.authorization,
                  userDomainId: result.userDomainId || '',
                })
                host = null
                ensureHost().catch(() => {})
                return
              }
              if (result.state === 'expired' || result.state === 'cancelled' || result.state === 'error') {
                session.state = result.state === 'error' ? 'error' : result.state
                session.message = result.message || ''
                session.error = result.state === 'error' ? (result.message || '扫码登录失败') : null
                disposeScanSession(session)
                return
              }
              session.message = result.message || session.message
            })
            .catch((failure) => {
              session.polling = false
              // 单轮失败不影响会话：下一轮继续（除非已经过了有效期）
              session.message = '网络不太好，正在重试…'
              if (Date.now() > (session.expiresAt || 0)) {
                session.state = 'expired'
                session.message = '二维码已过期，请重新生成'
                disposeScanSession(session)
              }
              logger?.warn?.(`mobile-cloud: 扫码轮询失败（${errorMessage(failure)}）`)
            })
        }, QR_POLL_INTERVAL_MS)
      } catch (error) {
        session.state = 'error'
        session.message = errorMessage(error)
        session.error = errorMessage(error)
        disposeScanSession(session)
      }
    })()
    session.promise.catch(() => {})
    return { ...snapshotScan() }
  }

  function snapshotScan() {
    if (!scanSession) return { state: 'idle', phase: 'idle', message: '' }
    const session = scanSession
    return {
      id: session.id,
      state: session.state,
      phase: session.phase || session.state,
      message: session.message,
      error: session.error,
      // 二维码只在「还在等扫」时下发；成功 / 过期 / 出错后不再回图片
      qrDataUrl: session.state === 'waiting' && session.qr ? session.qr.qrDataUrl : '',
      expiresAt: session.expiresAt || null,
      result: session.result ?? null,
      elapsedMs: Date.now() - session.startedAt,
    }
  }

  function cancelScan() {
    if (!scanSession) return { cancelled: false }
    const wasLive = scanSession.state === 'waiting' || scanSession.state === 'starting'
    scanSession.state = 'cancelled'
    scanSession.message = '已取消扫码登录'
    disposeScanSession(scanSession)
    return { cancelled: wasLive }
  }

  /**
   * 界面用的搜索：在当前目录及其子目录里按名字找。
   *
   * 和模型工具 `mcloud_search` 的差别：
   *   · 工具版是 BFS 走 10 页，适合「帮我找找」，用户等得起；
   *   · 界面版是人在输入框里打字，必须**尽快出第一批结果**，并且要能中途取消。
   *
   * 所以这里：先只搜当前这一层（最快），够了就停；不够再往下走，
   * 且总量封顶，避免用户搜个常见字把整个网盘翻一遍。
   */
  async function searchFiles(keyword, parentFileId = ROOT_ID, options = {}) {
    const needle = String(keyword ?? '').trim().toLowerCase()
    if (!needle) return { items: [], truncated: false }

    // 只在磁盘上跑：limit 是「返回上限」，pages 是「最多翻多少页」
    const limit = Math.max(1, Math.min(500, Number(options.limit) || 120))
    const maxPages = Math.max(1, Math.min(60, Number(options.maxPages) || 24))
    const depthLimit = Math.max(0, Math.min(8, Number(options.depth) ?? 4))

    const matches = []
    let pages = 0
    let truncated = false

    /** 走一层：返回这一层里的文件夹 id，供下一层继续。 */
    async function scanFolder(folderId, depth, pathLabel) {
      const children = []
      let cursor = ''
      do {
        if (pages >= maxPages || matches.length >= limit) {
          truncated = true
          return children
        }
        const page = await listFiles(folderId, cursor)
        pages += 1
        for (const item of page.items) {
          const hit = String(item.name || '').toLowerCase().includes(needle)
          if (hit) {
            matches.push({
              ...item,
              parent: folderId,
              parentPath: pathLabel,
            })
            if (matches.length >= limit) {
              truncated = true
              return children
            }
          }
          if (item.type === 'folder') children.push(item)
        }
        cursor = page.nextCursor || ''
      } while (cursor)
      return children
    }

    // 第一层（当前目录）：优先、同步完成
    const level1 = await scanFolder(parentFileId, 0, '/')

    if (depthLimit > 0 && matches.length < limit && pages < maxPages) {
      let frontier = level1.map((folder) => ({ id: folder.id, path: '/' + folder.name }))
      for (let depth = 1; depth <= depthLimit && frontier.length && matches.length < limit; depth += 1) {
        const next = []
        for (const folder of frontier) {
          if (pages >= maxPages || matches.length >= limit) {
            truncated = true
            break
          }
          const kids = await scanFolder(folder.id, depth, folder.path)
          for (const kid of kids) next.push({ id: kid.id, path: folder.path + '/' + kid.name })
        }
        frontier = next
      }
    }

    return { items: matches, truncated, pages }
  }

  /**
   * 查一个文件/文件夹是否**还在原来的父目录下**（0.4.0「定位」用）。
   *
   * 用户要求：「如果用户下载和上传的文件移动了位置那就显示无法定位」。
   *
   * 所以定位前必须先复核，而不是拿着记忆里的 fileId 直接跳：
   *   · 文件被移到别处 / 被删 → 不在原目录了 → 报「无法定位」
   *   · 文件夹被改名但还在原地 → 仍然能定位（按 fileId 找）
   *
   * 网盘没有「按 fileId 反查路径」的接口，所以只能列父目录去找。
   * 为了快，第一页 pageSize=50，最多翻 5 页 —— 正常情况下文件就在附近；
   * 翻不到就认定「已经不在原位」。
   */
  async function locateRemoteItem(parentFileId, fileId) {
    const parent = parentFileId || ROOT_ID
    const wanted = String(fileId ?? '')
    if (!wanted) return { found: false, reason: 'no-id' }
    let cursor = ''
    let pages = 0
    do {
      const page = await listFiles(parent, cursor, LIST_PAGE_SIZE, { force: true })
      const hit = page.items.find((item) => item.id === wanted)
      if (hit) return { found: true, item: hit, parentFileId: parent }
      cursor = page.nextCursor || ''
      pages += 1
    } while (cursor && pages < 5)
    return { found: false, reason: 'moved', parentFileId: parent }
  }

  /**
   * 按 fileId 反查它在网盘里的**完整路径**（0.4.5）。
   *
   * 为什么要这个：上传记录只记了 `parentFileId`，而 `parentPath` 在相当多的
   * 记录里是 null（老记录 / 拖拽上传 / 服务端没回名字）。之前「定位」缺了层级名就只能
   * 老实退回根目录 —— 照片明明在 `/Windows/实验/.../第一周实验结果` 里，
   * 点定位却跳回 `/`，用户看到的就是「找不到上传的图片」。
   *
   * 实现见顶层 `resolveRemotePathBfs`（提取成纯函数，便于单测）。
   */
  function resolveRemotePath(targetFileId, options = {}) {
    return resolveRemotePathBfs(targetFileId, {
      listFiles,
      pageSize: LIST_PAGE_SIZE,
      ...options,
    })
  }

  /**
   * 复核一条传输记录还能不能定位（0.4.0，0.4.5 增加路径反查）。
   *
   * 返回 { canReveal, kind:'local'|'remote'|'', reason, path?, trail? }：
   *   · 'local-missing'  本机那个文件/文件夹已经不在了（被移走或删了）
   *   · 'remote-moved'   网盘里那个文件已经不在原来的目录了
   *   · 'no-path'        老记录，压根没留下位置
   *
   * ⚠️ 上传记录会额外带回 `path` / `trail`（网盘目录路径 + 每一级的 id/name）。
   * 那是**网盘**里的路径，不含任何本机信息，给界面重建面包屑用；
   * 本机绝对路径依然一个字都不回（那是 /transfers 的规矩，这里照旧）。
   */
  async function checkJobLocatable(id) {
    const job = jobs.get(String(id ?? ''))
    if (!job) return { canReveal: false, kind: '', reason: 'no-job' }
    const family = jobFamily(job.kind)

    if (family === 'download') {
      const target = typeof job.localPath === 'string' ? job.localPath.trim() : ''
      if (!target) return { canReveal: false, kind: 'local', reason: 'no-path' }
      if (!existsSync(target)) return { canReveal: false, kind: 'local', reason: 'local-missing' }
      return { canReveal: true, kind: 'local', reason: '' }
    }

    if (family === 'upload') {
      const parentId = job.parentFileId
      const remoteId = job.fileId
      if (!parentId && !remoteId) return { canReveal: false, kind: 'remote', reason: 'no-path' }

      /**
       * 🔴 0.4.5 第 1 条的核心：**必须把父目录的完整路径查出来**。
       *
       * 老记录 / 拖拽上传的记录里 `parentPath` 经常是 null，只有 `parentFileId`。
       * 之前界面拿到 null 就只能退回根目录 —— 照片在 `/Windows/实验/.../第一周实验结果`
       * 里，点「定位」却跳回 `/`，用户看到的就是「找不到上传的图片」。
       *
       * 所以这里先试 resolveRemotePath(parentFileId)，拿到带每一级 id 的 trail；
       * 查不到（网络抖动 / 层级太深）再退回记录里的 parentPath 字符串。
       */
      let trail = null
      if (parentId && parentId !== ROOT_ID) {
        try {
          const resolved = await resolveRemotePath(parentId)
          if (resolved) trail = resolved.trail
        } catch (error) {
          logger?.warn?.(`mobile-cloud: 反查目录路径失败（${errorMessage(error)}）`)
        }
      }

      const recordedPath = typeof job.parentPath === 'string' ? job.parentPath.trim() : ''
      const path = trail && trail.length
        ? '/' + trail.map((entry) => entry.name).join('/')
        : recordedPath

      // 老记录只有 parentFileId（没有 fileId）：至少目录还在，就允许跳过去。
      if (!remoteId) {
        return {
          canReveal: true,
          kind: 'remote',
          reason: '',
          path: path || null,
          trail: trail || null,
        }
      }
      try {
        const hit = await locateRemoteItem(parentId, remoteId)
        if (hit.found) {
          return {
            canReveal: true,
            kind: 'remote',
            reason: '',
            path: path || null,
            trail: trail || null,
          }
        }
        return { canReveal: false, kind: 'remote', reason: 'remote-moved' }
      } catch (error) {
        // 网络抖动别把「能定位」变成「不能」：宁可放它去试，让用户看到真实报错。
        logger?.warn?.(`mobile-cloud: 复核上传记录位置失败（${errorMessage(error)}）`)
        return {
          canReveal: true,
          kind: 'remote',
          reason: '',
          path: path || null,
          trail: trail || null,
        }
      }
    }

    return { canReveal: false, kind: '', reason: 'no-path' }
  }

  /**
   * 打开「传输记录文件」所在的文件夹（0.4.0）。
   *
   * 记录永不删除，所以界面不再给「清空」按钮，改成让用户自己找到这个文件
   * 去备份 / 自己清理。文件存在就选中它，不存在就只打开目录。
   */
  function revealTransfersFolder() {
    if (!windows) throw new Error('打开记录文件夹目前只支持 Windows')
    const dir = dirname(transfersFile)
    mkdirSync(dir, { recursive: true })
    const hasFile = existsSync(transfersFile)
    try {
      // 和 revealLocalPath 同一套：verbatim + 自己加引号（路径里带用户名/空格也能定位）。
      const { args, options } = hasFile
        ? explorerLocateArgs(transfersFile, false)
        : explorerLocateArgs(dir, true)
      const child = spawn('explorer.exe', args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
        ...options,
      })
      child.on('error', () => {})
      child.unref()
    } catch (error) {
      throw new Error(`打开记录文件夹失败：${errorMessage(error)}`)
    }
    return { ok: true, fileName: basename(transfersFile) }
  }

  /**
   * 打开「下载目录」（0.6.0 用户第 3 条）。
   *
   * 和「打开记录文件夹」是一回事：宿主自己 spawn explorer，路径不出接口。
   * 目录不存在就先建出来（用户可能还没下载过任何东西，第一次点也要能用）。
   *
   * target 允许传当前界面选中的下载目录（用户可能改过），空就退回默认值。
   */
  function revealDownloadFolder(target) {
    if (!windows) throw new Error('打开下载目录目前只支持 Windows')
    const raw = typeof target === 'string' ? target.trim() : ''
    const dir = raw || defaultDownloadDir
    // 路径来自浏览器（用户自己在面板里填的），一样要过命令行边界校验
    assertLocatablePath(dir)
    try {
      mkdirSync(dir, { recursive: true })
    } catch (error) {
      throw new Error(`创建下载目录失败：${errorMessage(error)}`)
    }
    if (!existsSync(dir)) throw new Error('下载目录不存在，而且没能创建出来')
    try {
      const { args, options } = explorerLocateArgs(dir, true)
      const child = spawn('explorer.exe', args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
        ...options,
      })
      child.on('error', () => {})
      child.unref()
    } catch (error) {
      throw new Error(`打开下载目录失败：${errorMessage(error)}`)
    }
    // 0.6.5：把实际打开的目录带回路由层（路由只在「它是默认下载目录」时才回给前端）
    return { ok: true, path: dir }
  }

  return {
    status,
    authorize,
    login,
    savedLogin,
    forgetSavedPassword,
    startScan,
    snapshotScan,
    cancelScan,
    forget,
    listFiles,
    searchFiles,
    getDownloadUrl,
    makeDir,
    renameNode,
    moveNodes,
    copyNodes,
    copyTaskStatus,
    removeNodes,
    createShare,
    listShares,
    cancelShares,
    getShareInfo,
    saveShare,
    revealDownloadFolder,
    getQuota,
    startJob,
    getJob,
    getJobLocalTarget,
    listJobs,
    runningJobCount,
    cancelJob,
    cleanupJobPartials,
    cleanupJobRemotePartials,
    removeJobRecord,
    removeJobRecords,
    transfersFileInfo,
    revealTransfersFolder,
    defaultDownloadDir: () => defaultDownloadDir,
    transferJobSnapshot: snapshot,
    checkJobLocatable,
    ensureFolder,
    uploadFile,
    uploadFolder,
    uploadFromTempPath,
    downloadFile,
    downloadFolder,
    isAuthorized: () => Boolean(credential?.authorization),
    dispose() {
      if (persistTimer) {
        clearTimeout(persistTimer)
        persistTimer = null
      }
    },
  }
}

// ------------------------------------------------------------------ 工具定义

const outputSpec = {
  schema: {
    type: 'object',
    properties: {
      content: { type: 'array', items: {} },
      structuredContent: {},
    },
    required: ['content'],
    additionalProperties: false,
  },
  render(_args, result) {
    return result.content.map((block) =>
      block.type === 'text' ? block : { type: 'text', text: `[移动云盘返回 ${block.type} 内容]` },
    )
  },
}

function textResult(text) {
  return { content: [{ type: 'text', text }] }
}

function humanSize(bytes) {
  const n = Number(bytes) || 0
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = n
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  return `${index === 0 ? value : value.toFixed(1)} ${units[index]}`
}

function toolDefinitions(client) {
  return [
    {
      name: TOOL_PREFIX + 'quota',
      description: '查询中国移动云盘（139）的容量使用情况：总量、已用、剩余。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute() {
        const quota = await client.getQuota()
        if (!quota) {
          return textResult(
            '拿不到容量：当前凭据里没有 userDomainId(ud_id)。请在「移动云盘」面板补上 Cookie 里的 ud_id 再试。',
          )
        }
        return textResult(
          `总容量 ${humanSize(quota.totalBytes)}｜已用 ${humanSize(quota.usedBytes)}｜剩余 ${humanSize(quota.freeBytes)}`,
        )
      },
    },
    {
      name: TOOL_PREFIX + 'list',
      description:
        '列出中国移动云盘某个目录下的文件和文件夹。parentFileId 用 "/" 表示根目录，从结果里拿子目录的 id 继续深入。',
      parameters: {
        type: 'object',
        properties: {
          parentFileId: { type: 'string', description: '目录 ID，根目录为 "/"' },
          cursor: { type: 'string', description: '分页游标，首页留空' },
        },
        additionalProperties: false,
      },
      async execute(args) {
        const page = await client.listFiles(args?.parentFileId || ROOT_ID, args?.cursor || '')
        if (!page.items.length) return textResult('这个目录是空的。')
        const lines = page.items.map((item) => {
          const kind = item.type === 'folder' ? '文件夹' : '文件'
          const size = item.type === 'folder' ? '' : ` ${humanSize(item.size)}`
          return `- [${kind}] ${item.name}${size} (id=${item.id})`
        })
        const more = page.nextCursor ? `\n\n还有下一页，cursor=${page.nextCursor}` : ''
        return textResult(`共 ${page.items.length} 项：\n${lines.join('\n')}${more}`)
      },
    },
    {
      name: TOOL_PREFIX + 'search',
      description: '在中国移动云盘里按文件名关键词搜索（会翻若干页目录，最多 10 页）。',
      parameters: {
        type: 'object',
        properties: {
          keyword: { type: 'string', description: '文件名关键词' },
          parentFileId: { type: 'string', description: '从哪个目录开始搜，默认根目录 "/"' },
        },
        required: ['keyword'],
        additionalProperties: false,
      },
      async execute(args) {
        const keyword = String(args?.keyword ?? '').trim()
        if (!keyword) return textResult('请给出关键词。')
        const queue = [args?.parentFileId || ROOT_ID]
        const matches = []
        let pages = 0
        while (queue.length && pages < 10) {
          const current = queue.shift()
          let cursor = ''
          do {
            const page = await client.listFiles(current, cursor)
            pages += 1
            for (const item of page.items) {
              if (item.name.includes(keyword)) matches.push({ ...item, parent: current })
              if (item.type === 'folder') queue.push(item.id)
            }
            cursor = page.nextCursor || ''
          } while (cursor && pages < 10)
        }
        if (!matches.length) return textResult(`没找到文件名包含「${keyword}」的内容。`)
        const lines = matches.map(
          (item) => `- ${item.type === 'folder' ? '📁' : '📄'} ${item.name} (id=${item.id}, 在 ${item.parent})`,
        )
        return textResult(`找到 ${matches.length} 项：\n${lines.join('\n')}`)
      },
    },
    {
      name: TOOL_PREFIX + 'download_link',
      description: '拿到中国移动云盘里某个文件的下载直链（302/CDN 地址，有时效）。',
      parameters: {
        type: 'object',
        properties: { fileId: { type: 'string', description: '文件 ID' } },
        required: ['fileId'],
        additionalProperties: false,
      },
      async execute(args) {
        const url = await client.getDownloadUrl(String(args?.fileId ?? ''))
        return textResult(url)
      },
    },
    {
      name: TOOL_PREFIX + 'mkdir',
      description: '在中国移动云盘里新建文件夹。',
      parameters: {
        type: 'object',
        properties: {
          parentFileId: { type: 'string', description: '父目录 ID，根目录为 "/"' },
          name: { type: 'string', description: '新文件夹名字' },
        },
        required: ['name'],
        additionalProperties: false,
      },
      async execute(args) {
        const dirName = String(args?.name ?? '').trim()
        if (!dirName) return textResult('文件夹名不能为空。')
        await client.makeDir(args?.parentFileId || ROOT_ID, dirName)
        return textResult(`已创建文件夹「${dirName}」。`)
      },
    },
    {
      name: TOOL_PREFIX + 'rename',
      description: '重命名中国移动云盘里的文件或文件夹。',
      parameters: {
        type: 'object',
        properties: {
          fileId: { type: 'string', description: '文件/文件夹 ID' },
          name: { type: 'string', description: '新名字' },
        },
        required: ['fileId', 'name'],
        additionalProperties: false,
      },
      async execute(args) {
        const nextName = String(args?.name ?? '').trim()
        if (!nextName) return textResult('新名字不能为空。')
        await client.renameNode(String(args?.fileId ?? ''), nextName)
        return textResult(`已改名为「${nextName}」。`)
      },
    },
    {
      name: TOOL_PREFIX + 'move',
      description: '把一个或多个文件/文件夹移动到另一个目录（移动前请先确认目标 ID）。',
      parameters: {
        type: 'object',
        properties: {
          fileIds: { type: 'array', items: { type: 'string' }, description: '要移动的 ID 列表' },
          toParentFileId: { type: 'string', description: '目标目录 ID，根目录为 "/"' },
        },
        required: ['fileIds', 'toParentFileId'],
        additionalProperties: false,
      },
      async execute(args) {
        const ids = Array.isArray(args?.fileIds) ? args.fileIds.map(String) : []
        if (!ids.length) return textResult('fileIds 不能为空。')
        await client.moveNodes(ids, args?.toParentFileId || ROOT_ID)
        return textResult(`已移动 ${ids.length} 项。`)
      },
    },
    {
      name: TOOL_PREFIX + 'remove',
      description: '把文件/文件夹移入移动云盘回收站（不是永久删除，可在回收站恢复）。',
      parameters: {
        type: 'object',
        properties: {
          fileIds: { type: 'array', items: { type: 'string' }, description: '要删除的 ID 列表' },
        },
        required: ['fileIds'],
        additionalProperties: false,
      },
      async execute(args) {
        const ids = Array.isArray(args?.fileIds) ? args.fileIds.map(String) : []
        if (!ids.length) return textResult('fileIds 不能为空。')
        await client.removeNodes(ids)
        return textResult(`已把 ${ids.length} 项移入回收站。`)
      },
    },
    {
      name: TOOL_PREFIX + 'upload',
      timeoutMs: 6 * 60 * 60 * 1000,
      description:
        '把一个本地文件上传到中国移动云盘（自动分片、支持秒传）。localPath 是运行 DSH 这台机器上的绝对路径。',
      parameters: {
        type: 'object',
        properties: {
          localPath: { type: 'string', description: '本地文件绝对路径' },
          parentFileId: { type: 'string', description: '传到哪个目录，根目录为 "/"' },
          name: { type: 'string', description: '可选：上传后的文件名' },
        },
        required: ['localPath'],
        additionalProperties: false,
      },
      async execute(args) {
        const localPath = String(args?.localPath ?? '').trim()
        if (!localPath) return textResult('localPath 不能为空。')
        const job = client.startJob('upload', basename(localPath), (active) =>
          client.uploadFile(localPath, args?.parentFileId, args?.name, active),
        { parentFileId: args?.parentFileId })
        const result = await job.promise
        return textResult(
          result.dedup
            ? `「${result.name}」命中秒传（网盘里已有完全相同的内容），没有真的传数据。`
            : `已上传「${result.name}」（${humanSize(result.size)}，${result.parts} 个分片）。`,
        )
      },
    },
    {
      name: TOOL_PREFIX + 'upload_folder',
      timeoutMs: 6 * 60 * 60 * 1000,
      description:
        '把一个本地文件夹整个上传到中国移动云盘，远端会按同样的目录结构建好（同名文件夹复用，不会重复创建）。',
      parameters: {
        type: 'object',
        properties: {
          localPath: { type: 'string', description: '本地文件夹绝对路径' },
          parentFileId: { type: 'string', description: '传到哪个目录，根目录为 "/"' },
        },
        required: ['localPath'],
        additionalProperties: false,
      },
      async execute(args) {
        const localPath = String(args?.localPath ?? '').trim()
        if (!localPath) return textResult('localPath 不能为空。')
        const job = client.startJob('upload-folder', basename(localPath), (active) =>
          client.uploadFolder(localPath, args?.parentFileId, active),
        { parentFileId: args?.parentFileId })
        const result = await job.promise
        return textResult(
          `已把文件夹「${result.name}」上传到网盘（${result.files} 个文件，${humanSize(result.bytes)}）。`,
        )
      },
    },
    {
      name: TOOL_PREFIX + 'download',
      timeoutMs: 6 * 60 * 60 * 1000,
      description: '把移动云盘里的一个文件下载到本地磁盘（流式写入，先写临时文件再改名）。',
      parameters: {
        type: 'object',
        properties: {
          fileId: { type: 'string', description: '文件 ID' },
          localPath: { type: 'string', description: '本地保存路径，要含文件名' },
        },
        required: ['fileId', 'localPath'],
        additionalProperties: false,
      },
      async execute(args) {
        const fileId = String(args?.fileId ?? '').trim()
        const localPath = String(args?.localPath ?? '').trim()
        if (!fileId || !localPath) return textResult('fileId 和 localPath 都不能为空。')
        const job = client.startJob('download', basename(localPath), (active) =>
          client.downloadFile(fileId, localPath, active),
        { localPath })
        const result = await job.promise
        return textResult(`已下载到 ${result.localPath}（${humanSize(result.bytes)}）。`)
      },
    },
    {
      name: TOOL_PREFIX + 'download_folder',
      timeoutMs: 6 * 60 * 60 * 1000,
      description:
        '递归下载整个文件夹到本地。移动云盘没有打包下载接口，这里是逐个文件下载、在本地还原目录结构，所以文件多会比较慢。',
      parameters: {
        type: 'object',
        properties: {
          folderId: { type: 'string', description: '文件夹 ID' },
          localPath: { type: 'string', description: '本地保存目录' },
        },
        required: ['folderId', 'localPath'],
        additionalProperties: false,
      },
      async execute(args) {
        const folderId = String(args?.folderId ?? '').trim()
        const localPath = String(args?.localPath ?? '').trim()
        if (!folderId || !localPath) return textResult('folderId 和 localPath 都不能为空。')
        const job = client.startJob('download-folder', basename(localPath), (active) =>
          client.downloadFolder(folderId, localPath, active),
        { localPath })
        const result = await job.promise
        return textResult(
          `已把整个文件夹下载到 ${result.localDir}（${result.files} 个文件，${humanSize(result.bytes)}）。`,
        )
      },
    },
  ]
}

// ------------------------------------------------------------------ 路由

function writeJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolveBody) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        resolveBody({ invalid: true })
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = chunks.length ? Buffer.concat(chunks).toString('utf8') : ''
      if (!text.trim()) return resolveBody({ value: {} })
      try {
        resolveBody({ value: JSON.parse(text) })
      } catch {
        resolveBody({ invalid: true })
      }
    })
    req.on('error', () => resolveBody({ invalid: true }))
  })
}

function createRoutes(client, options = {}) {
  const base = '/api/dsh-mcloud'
  /** 0.6.5 问题 2：`/upload-body` 的请求体上限（config > 环境变量 > 默认 10 GB）。 */
  const maxUploadBodyBytes = resolveMaxUploadBodyBytes({
    maxUploadBodyBytes: options.maxUploadBodyBytes,
  })

  /**
   * 所有路由共用的一道闸：环回 + Host + Origin + per-request 令牌（0.6.5 问题 1）。
   *
   * `x-dsh-mcloud: 1` 只是「这条请求确实想调插件」的标记，**不是安全边界** ——
   * 任何网页都能自己加上。真正的边界在 requestRejection 里。
   *
   * 令牌这一层防的是「本机任意程序」：Host / Origin 对它们来说可以随手伪造，
   * 而令牌只经 DSH index 注入发给自己页面里的前端，不在磁盘、不在 URL、不在日志。
   */
  function guard(req, res) {
    const reason = requestRejection(req, options)
    if (reason !== null) {
      writeJson(res, 403, { ok: false, error: reason })
      return false
    }
    const expected = typeof options.httpToken === 'string' ? options.httpToken : ''
    // 没发令牌 = 插件没配好，宁可全拒也不放行无鉴权请求
    if (!expected || !tokenMatches(expected, req.headers[HTTP_TOKEN_HEADER])) {
      /**
       * 0.6.7：401 文案直接给出可执行的下一步。
       *
       * 场景：DSH 重启后宿主重新生成了令牌，旧页面手里的全局令牌已经过期，
       * 之后所有请求都会 401。以前只回一句 unauthorized: missing or invalid
       * plugin token，用户根本不知道「刷新一下页面就好」。
       * 保留 token 关键字，兼容既有测试和调用方对 401 原因的判断。
       */
      writeJson(res, 401, {
        ok: false,
        error: 'plugin token rotated: 插件令牌已更新（宿主可能重启过），请刷新页面后重试。'
          + ' (unauthorized: missing or invalid plugin token)',
        code: 'PLUGIN_TOKEN_ROTATED',
        shouldRefresh: true,
      })
      return false
    }
    return true
  }

  function guardWrite(req, res) {
    if (!guard(req, res)) return false
    if (String(req.method ?? 'GET').toUpperCase() !== 'POST') {
      writeJson(res, 405, { ok: false, error: 'method not allowed' })
      return false
    }
    if (req.headers[WRITE_HEADER] !== '1') {
      writeJson(res, 403, { ok: false, error: 'missing plugin header' })
      return false
    }
    return true
  }

  async function post(req, res, run) {
    const body = await readJsonBody(req)
    if (body.invalid) return writeJson(res, 400, { ok: false, error: 'invalid JSON body' })
    try {
      const result = await run(body.value ?? {})
      writeJson(res, result?.ok === false ? 400 : 200, { ok: true, ...(result ?? {}) })
    } catch (error) {
      writeJson(res, 400, { ok: false, error: errorMessage(error) })
    }
  }

  return [
    {
      kind: 'exact',
      path: `${base}/status`,
      handler: async (req, res) => {
        if (!guard(req, res)) return
        try {
          writeJson(res, 200, await client.status())
        } catch (error) {
          writeJson(res, 500, { ok: false, error: errorMessage(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: `${base}/scan/start`,
      handler: async (req, res) => {
        if (!guardWrite(req, res)) return
        await post(req, res, async () => client.startScan())
      },
    },
    {
      kind: 'exact',
      path: `${base}/scan/status`,
      handler: async (req, res) => {
        if (!guard(req, res)) return
        try {
          writeJson(res, 200, { ok: true, ...client.snapshotScan() })
        } catch (error) {
          writeJson(res, 500, { ok: false, error: errorMessage(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: `${base}/scan/cancel`,
      handler: async (req, res) => {
        if (!guardWrite(req, res)) return
        await post(req, res, async () => client.cancelScan())
      },
    },
    {
      kind: 'exact',
      path: `${base}/login`,
      handler: async (req, res) => {
        if (!guardWrite(req, res)) return
        await post(req, res, async (value) => {
          if (typeof value.account !== 'string' || typeof value.password !== 'string') {
            throw new Error('account 和 password 都必须是字符串')
          }
          const result = await client.login(value.account, value.password, value.rememberPassword === true)
          return result
        })
      },
    },
    {
      kind: 'exact',
      path: `${base}/login/saved`,
      handler: async (req, res) => {
        if (!guard(req, res)) return
        try {
          writeJson(res, 200, { ok: true, ...client.savedLogin() })
        } catch (error) {
          writeJson(res, 500, { ok: false, error: errorMessage(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: `${base}/auth`,
      handler: async (req, res) => {
        if (!guardWrite(req, res)) return
        await post(req, res, async (value) => {
          if (typeof value.authorization !== 'string') {
            throw new Error('authorization 必须是字符串')
          }
          const result = await client.authorize(value.authorization, value.userDomainId ?? '')
          return { accountMasked: result.accountMasked, quota: result.quota, quotaError: result.quotaError }
        })
      },
    },
    {
      kind: 'exact',
      path: `${base}/auth/clear`,
      handler: async (req, res) => {
        if (!guardWrite(req, res)) return
        await post(req, res, async () => {
          client.forget()
          return {}
        })
      },
    },
    {
      kind: 'exact',
      path: `${base}/list`,
      handler: async (req, res) => {
        if (!guard(req, res)) return
        try {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          const parentFileId = url.searchParams.get('parentFileId') || ROOT_ID
          const cursor = url.searchParams.get('cursor') || ''
          const pageSize = url.searchParams.get('pageSize')
          /**
           * 🔴 0.4.0 修的是这一条：以前只有显式 `refresh=1` 才绕过宿主 60 秒缓存，
           * 而界面上**没有任何一条路径会带它** —— 「刷新」按钮走 reload()、
           * 上传完成后走 refreshAfterUpload() → reload()，两个都不带。
           *
           * 于是用户看到的现象就是：传完文件点了刷新，列表还是旧的；
           * 再等几十秒（缓存过期）才忽然出现。这跟「上传有概率不显示、刷新也没用、
           * 过几十秒才显示」完全对上。
           *
           * 现在改成默认值反过来：**默认不吃缓存**，只有明确 `cache=1` 才用。
           * 缓存的价值在「回访目录秒开」，那由客户端自己的 5 分钟 stale-while-revalidate
           * 缓存负责（先渲染旧数据再后台校准），不需要宿主这层 60 秒缓存再来挡一道。
           */
          const useCache = url.searchParams.get('cache') === '1'
          const force = !useCache
          const page = await client.listFiles(parentFileId, cursor, pageSize ?? LIST_PAGE_SIZE, { force })
          writeJson(res, 200, { ok: true, parentFileId, ...page })
        } catch (error) {
          writeJson(res, 400, { ok: false, error: errorMessage(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: `${base}/search`,
      handler: async (req, res) => {
        if (!guard(req, res)) return
        try {
          const url = new URL(req.url, 'http://127.0.0.1')
          const keyword = url.searchParams.get('keyword') || ''
          const parentFileId = url.searchParams.get('parentFileId') || ROOT_ID
          const depth = url.searchParams.get('depth')
          const result = await client.searchFiles(keyword, parentFileId, {
            depth: depth === null ? undefined : Number(depth),
          })
          writeJson(res, 200, { ok: true, ...result })
        } catch (error) {
          writeJson(res, 500, { ok: false, error: errorMessage(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: `${base}/pick-dir`,
      handler: async (req, res) => {
        if (!guardWrite(req, res)) return
        await post(req, res, async () => {
          const paths = await pickLocalPaths('download-dir')
          return { path: paths[0] || '', cancelled: paths.length === 0 }
        })
      },
    },
    {
      kind: 'exact',
      path: `${base}/link`,
      handler: async (req, res) => {
        if (!guardWrite(req, res)) return
        await post(req, res, async (value) => {
          const url = await client.getDownloadUrl(String(value.fileId ?? ''))
          return { url }
        })
      },
    },
    {
      kind: 'exact',
      path: `${base}/mkdir`,
      handler: async (req, res) => {
        if (!guardWrite(req, res)) return
        await post(req, res, async (value) => {
          const dirName = String(value.name ?? '').trim()
          if (!dirName) throw new Error('文件夹名不能为空')
          await client.makeDir(String(value.parentFileId || ROOT_ID), dirName)
          return {}
        })
      },
    },
    {
      kind: 'exact',
      path: `${base}/rename`,
      handler: async (req, res) => {
        if (!guardWrite(req, res)) return
        await post(req, res, async (value) => {
          const nextName = String(value.name ?? '').trim()
          if (!nextName) throw new Error('新名字不能为空')
          await client.renameNode(String(value.fileId ?? ''), nextName)
          return {}
        })
      },
    },
    {
      kind: 'exact',
      path: `${base}/move`,
      handler: async (req, res) => {
        if (!guardWrite(req, res)) return
        await post(req, res, async (value) => {
          const ids = Array.isArray(value.fileIds) ? value.fileIds.map(String) : []
          if (!ids.length) throw new Error('fileIds 不能为空')
          await client.moveNodes(ids, String(value.toParentFileId || ROOT_ID))
          return {}
        })
      },
    },
    {
      /**
       * 复制（0.6.0 命令栏的「复制 → 粘贴」）。
       *
       * 走 /file/batchCopy，服务端回 taskId，宿主内部轮询到 Succeed 才返回，
       * 这样界面上的「已粘贴」不会是假的。
       *
       * ⚠️ 15 秒还没完就回 `{ settled: false, taskId }` —— 前端必须接着轮询
       * `/copy/status`，别把它当成功（0.6.1 问题 2）。
       */
      kind: 'exact',
      path: `${base}/copy`,
      handler: async (req, res) => {
        if (!guardWrite(req, res)) return
        await post(req, res, async (value) => {
          const ids = Array.isArray(value.fileIds) ? value.fileIds.map(String) : []
          if (!ids.length) throw new Error('fileIds 不能为空')
          const result = await client.copyNodes(ids, String(value.toParentFileId || ROOT_ID))
          return result
        })
      },
    },
    {
      /** 查一次复制任务状态（0.6.1 问题 2：超过 15 秒的复制继续轮询）。 */
      kind: 'exact',
      path: `${base}/copy/status`,
      handler: async (req, res) => {
        if (!guardWrite(req, res)) return
        await post(req, res, async (value) => {
          const taskId = String(value.taskId ?? '').trim()
          if (!taskId) throw new Error('taskId 不能为空')
          return client.copyTaskStatus(taskId)
        })
      },
    },
    {
      /**
       * 创建云盘分享（0.6.0 第 6 条）。
       *
       * body: { fileId, type:'folder'|'file', name, withPassword, periodDays }
       * 回：{ url, shortUrl, code, linkId, withPassword, periodDays }
       *
       * ⚠️ 提取码 / 链接是**用户自己要发出去的东西**，所以这里必须原样回给前端；
       * 但它和「本机路径」不是一类信息，不需要脱敏。
       */
      kind: 'exact',
      path: `${base}/share`,
      handler: async (req, res) => {
        if (!guardWrite(req, res)) return
        await post(req, res, async (value) => {
          const fileId = String(value.fileId ?? '').trim()
          if (!fileId) throw new Error('fileId 不能为空')
          const result = await client.createShare(
            { id: fileId, name: value.name, type: value.type === 'folder' ? 'folder' : 'file' },
            { withPassword: value.withPassword !== false, periodDays: value.periodDays },
          )
          return result
        })
      },
    },
    {
      /**
       * 0.6.5 问题 8：列「我的分享」。
       * query: qryType=1（默认，我分享的）|2（给我的），offset, limit。
       */
      kind: 'exact',
      path: `${base}/share/list`,
      handler: async (req, res) => {
        if (!guard(req, res)) return
        try {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          const result = await client.listShares({
            qryType: url.searchParams.get('qryType') || 1,
            offset: url.searchParams.get('offset'),
            limit: url.searchParams.get('limit'),
          })
          writeJson(res, 200, { ok: true, ...result })
        } catch (error) {
          writeJson(res, 400, { ok: false, error: errorMessage(error) })
        }
      },
    },
    {
      /**
       * 0.6.5 问题 8：取消分享。body: { linkIds: string[] }（也接受单个 linkId）。
       */
      kind: 'exact',
      path: `${base}/share/cancel`,
      handler: async (req, res) => {
        if (!guardWrite(req, res)) return
        await post(req, res, async (value) => {
          const raw = Array.isArray(value.linkIds)
            ? value.linkIds
            : value.linkId !== undefined
              ? [value.linkId]
              : []
          const ids = raw.map((entry) => String(entry ?? '').trim()).filter(Boolean)
          if (!ids.length) throw new Error('linkIds 不能为空')
          return client.cancelShares(ids)
        })
      },
    },
    {
      /**
       * 0.6.8 新功能：查看分享内容（粘贴分享链接 → 列出里面文件/文件夹）。
       * query: link（分享链接或编号）, passwd（提取码，可选）, pCaID（子目录 id，默认 root）
       */
      kind: 'exact',
      path: `${base}/share/info`,
      handler: async (req, res) => {
        if (!guard(req, res)) return
        try {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          const link = url.searchParams.get('link') || ''
          if (!link.trim()) throw new Error('分享链接不能为空')
          const result = await client.getShareInfo(link, {
            passwd: url.searchParams.get('passwd') || '',
            pCaID: url.searchParams.get('pCaID') || 'root',
          })
          writeJson(res, 200, { ok: true, ...result })
        } catch (error) {
          writeJson(res, 400, { ok: false, error: errorMessage(error) })
        }
      },
    },
    {
      /**
       * 0.6.8 新功能：把分享里选中的文件/文件夹转存到指定目录。
       * body: { link, passwd?, toParentFileId?, contentIds?: [], catalogIds?: [] }
       */
      kind: 'exact',
      path: `${base}/share/save`,
      handler: async (req, res) => {
        if (!guardWrite(req, res)) return
        await post(req, res, async (value) => {
          const link = String(value.link ?? '').trim()
          if (!link) throw new Error('分享链接不能为空')
          return client.saveShare(link, {
            passwd: value.passwd,
            ownerAccount: value.ownerAccount,
            needPassword: value.needPassword,
            newCatalogName: value.name,
            toParentFileId: value.toParentFileId,
            contentIds: value.contentIds,
            catalogIds: value.catalogIds,
          })
        })
      },
    },
    {
      /**
       * 打开「下载文件所在文件夹」（0.6.0 用户第 3 条）。
       *
       * 只收一个可选的目录路径（就是界面上那个下载目录），
       * 空就用宿主的默认下载目录。路径本身不出接口 —— 和 /transfers/open-folder 一致。
       *
       * 🔴 路由名不能叫 `/download-folder`！
       * 那个名字 0.3.x 起就被「把网盘里的文件夹下载到本地」占着（见下面那条 /download-folder，
       * 它走 archiveFiles 打包下载）。两条 `kind:'exact'` 撞同名时，后注册的那条会把
       * 先注册的整条吃掉 —— 表现就是「下载整个文件夹」突然 401/400 打不开。
       * 所以这里用 `reveal-download-folder`：动作是「在资源管理器里定位」，
       * 和「下载」本来就是两件事，名字也不该混。
       */
      kind: 'exact',
      path: `${base}/reveal-download-folder`,
      handler: async (req, res) => {
        if (!guardWrite(req, res)) return
        await post(req, res, async (value) => {
          const result = await client.revealDownloadFolder(typeof value.dir === 'string' ? value.dir : '')
          /**
           * 🔴 0.6.5 问题 9：`/status` 不再回完整默认下载目录，前端也就没有
           * 「默认目录的完整路径」可传。第一次打开下载目录时前端传的是空串，
           * 这里把宿主的完整路径顺便告诉它一次（这是**写权限**路由，只在本机
           * 同源 + 令牌通过后才回），之后前端记住它即可。
           * 非默认目录（用户自己选的）不回 —— 前端本来就有。
           */
          const dir = typeof result?.path === 'string' ? result.path : ''
          if (dir && resolve(dir) === resolve(client.defaultDownloadDir())) {
            return { ...result, resolvedDir: dir }
          }
          return result
        })
      },
    },
    {
      /**
       * 0.6.5 问题 4/5：凭据存储方式（加密后端 + 非 Windows 的明文风险提示）。
       * 只回元信息，不回任何密钥 / 账号 / 路径。
       */
      kind: 'exact',
      path: `${base}/credential/info`,
      handler: async (req, res) => {
        if (!guard(req, res)) return
        try {
          const info = typeof store.storageInfo === 'function'
            ? store.storageInfo()
            : { encrypted: true, backend: 'unknown', warning: '' }
          writeJson(res, 200, { ok: true, ...info })
        } catch (error) {
          writeJson(res, 500, { ok: false, error: errorMessage(error) })
        }
      },
    },
    {
      /**
       * 0.6.5 问题 5：只删「记住的账号密码」，令牌不动。
       * 用户想「别再记密码了但保持登录」时走这条。
       */
      kind: 'exact',
      path: `${base}/login/saved/clear`,
      handler: async (req, res) => {
        if (!guardWrite(req, res)) return
        await post(req, res, async () => {
          client.forgetSavedPassword()
          return {}
        })
      },
    },
    {
      kind: 'exact',
      path: `${base}/remove`,
      handler: async (req, res) => {
        if (!guardWrite(req, res)) return
        await post(req, res, async (value) => {
          const ids = Array.isArray(value.fileIds) ? value.fileIds.map(String) : []
          if (!ids.length) throw new Error('fileIds 不能为空')
          await client.removeNodes(ids)
          return {}
        })
      },
    },
    {
      kind: 'exact',
      path: `${base}/reveal`,
      handler: async (req, res) => {
        if (!guardWrite(req, res)) return
        await post(req, res, async (value) => {
          // 传 localPath 就在本机资源管理器里定位；传 jobId 就用任务记下的落点。
          //
          // 0.4.0：传 jobId 时**先复核还能不能定位** ——
          // 用户要求「文件移动了位置就显示无法定位」，所以这里先查本机文件还在不在，
          // 不在就明确报错，而不是让 explorer 静默打开别的地方。
          let target = String(value.localPath ?? '').trim()
          if (!target && value.jobId) {
            const id = String(value.jobId)
            const found = client.getJob(id)
            if (!found) throw new Error('找不到这条传输记录')
            const verdict = await client.checkJobLocatable(id)
            if (!verdict.canReveal) {
              if (verdict.reason === 'local-missing') {
                throw new Error('无法定位：这个文件已经被移动或删除了。')
              }
              if (verdict.reason === 'no-path') throw new Error('这条记录没有记下本机位置')
              throw new Error('无法定位：这条记录的位置信息已经失效。')
            }
            /**
             * 🔴 路径要从**宿主内部**取，不能用 getJob()。
             *
             * getJob 返回的是 snapshot()，而 snapshot 为了不把本机绝对路径发给浏览器，
             * 里面是没有 localPath 的。以前这里写的正是 `found.localPath` ——
             * 于是永远读到 undefined → 永远抛「这条记录没有记下本机位置」，
             * 用户看到的就是「下载定位无效」。
             */
            const local = client.getJobLocalTarget(id)
            if (!local || !local.localPath) throw new Error('这条记录没有记下本机位置')
            target = local.localPath
          }
          return revealLocalPath(target)
        })
      },
    },
    {
      // 0.4.0：记录永不删除，所以不再提供「清空」。只提供「这条还能不能定位」的复核，
      // 以及「打开记录文件所在文件夹」让用户自己管理。
      kind: 'exact',
      path: `${base}/transfers/check`,
      handler: async (req, res) => {
        if (!guard(req, res)) return
        try {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          const jobId = url.searchParams.get('jobId') || ''
          if (!jobId) return writeJson(res, 400, { ok: false, error: 'jobId 不能为空' })
          const verdict = await client.checkJobLocatable(jobId)
          return writeJson(res, 200, { ok: true, ...verdict })
        } catch (error) {
          writeJson(res, 500, { ok: false, error: errorMessage(error) })
        }
      },
    },
    {
      /**
       * 删掉**一条**传输记录（0.4.7）。
       *
       * 🔴 只删记录，不删文件 —— 网盘上的、本机下载下来的都不动。
       * 用户原话：「注意删除的不是文件，而是记录」。
       */
      kind: 'exact',
      path: `${base}/transfers/remove`,
      handler: async (req, res) => {
        if (!guardWrite(req, res)) return
        await post(req, res, async (value) => {
          const jobId = String(value.jobId ?? '').trim()
          if (!jobId) throw new Error('jobId 不能为空')
          const result = client.removeJobRecord(jobId)
          if (!result.removed) {
            if (result.reason === 'running') {
              throw new Error('这个任务还在传输中，先取消再删记录')
            }
            throw new Error('找不到这条传输记录（可能已经删掉了）')
          }
          return { removed: 1 }
        })
      },
    },
    {
      /**
       * 一键删掉**一批**传输记录（0.4.7）。
       *
       * family: 'upload' | 'download' | ''（空 = 两个页签都清）
       * 同样只删记录，不碰任何文件。
       */
      kind: 'exact',
      path: `${base}/transfers/clear`,
      handler: async (req, res) => {
        if (!guardWrite(req, res)) return
        await post(req, res, async (value) => {
          const family = value.family === 'upload' || value.family === 'download' ? value.family : ''
          const result = client.removeJobRecords({ family })
          return result
        })
      },
    },
    {
      kind: 'exact',
      path: `${base}/transfers/open-folder`,
      handler: async (req, res) => {
        if (!guardWrite(req, res)) return
        await post(req, res, async () => client.revealTransfersFolder())
      },
    },
    {
      kind: 'exact',
      path: `${base}/transfers/info`,
      handler: async (req, res) => {
        if (!guard(req, res)) return
        try {
          writeJson(res, 200, { ok: true, ...client.transfersFileInfo() })
        } catch (error) {
          writeJson(res, 500, { ok: false, error: errorMessage(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: `${base}/transfers`,
      handler: async (req, res) => {
        if (!guard(req, res)) return
        try {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          const jobId = url.searchParams.get('jobId')
          if (jobId) {
            const job = client.getJob(jobId)
            if (!job) return writeJson(res, 404, { ok: false, error: 'job not found' })
            return writeJson(res, 200, { ok: true, job })
          }
          // 0.4.0：支持按 upload / download 分页（记录永不删除，可能很多条）
          const page = client.listJobs({
            family: url.searchParams.get('family') || '',
            offset: url.searchParams.get('offset'),
            limit: url.searchParams.get('limit'),
          })
          writeJson(res, 200, {
            ok: true,
            jobs: page.jobs,
            total: page.total,
            offset: page.offset,
            limit: page.limit,
            family: page.family,
            running: client.runningJobCount(),
          })
        } catch (error) {
          writeJson(res, 500, { ok: false, error: errorMessage(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: `${base}/upload`,
      handler: async (req, res) => {
        if (!guardWrite(req, res)) return
        await post(req, res, async (value) => {
          const localPath = String(value.localPath ?? '').trim()
          if (!localPath) throw new Error('localPath 不能为空')
          // 先确认文件真在、能读，别等任务跑起来才报错
          const stats = statSync(localPath)
          if (!stats.isFile()) throw new Error(`不是一个文件：${localPath}`)
          const job = client.startJob('upload', String(value.name || basename(localPath)), (active) =>
            client.uploadFile(localPath, value.parentFileId, value.name, active),
          { parentFileId: value.parentFileId, parentPath: cleanParentPath(value.parentPath) })
          job.total = stats.size
          return { jobId: job.id, name: job.label }
        })
      },
    },
    {
      kind: 'exact',
      path: `${base}/pick`,
      handler: async (req, res) => {
        if (!guardWrite(req, res)) return
        await post(req, res, async (value) => {
          const mode = value.mode === 'folder' ? 'folder' : 'files'
          const paths = await pickLocalPaths(mode)
          return { paths, cancelled: paths.length === 0 }
        })
      },
    },
    {
      kind: 'exact',
      path: `${base}/upload-folder`,
      handler: async (req, res) => {
        if (!guardWrite(req, res)) return
        await post(req, res, async (value) => {
          const localPath = String(value.localPath ?? '').trim()
          if (!localPath) throw new Error('localPath 不能为空')
          const stats = statSync(localPath)
          if (!stats.isDirectory()) throw new Error(`不是一个文件夹：${localPath}`)
          const job = client.startJob('upload-folder', basename(localPath), (active) =>
            client.uploadFolder(localPath, value.parentFileId, active),
          { parentFileId: value.parentFileId, parentPath: cleanParentPath(value.parentPath) })
          return { jobId: job.id }
        })
      },
    },
    {
      // 拖拽上传：body 是文件原始字节，不是 JSON，所以不能走 post() 助手
      kind: 'exact',
      path: `${base}/upload-body`,
      handler: async (req, res) => {
        if (!guard(req, res)) return
        if (String(req.method ?? 'GET').toUpperCase() !== 'POST') {
          writeJson(res, 405, { ok: false, error: 'method not allowed' })
          return
        }
        if (req.headers[WRITE_HEADER] !== '1') {
          writeJson(res, 403, { ok: false, error: 'missing plugin header' })
          return
        }
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const rawName = url.searchParams.get('name') || 'upload.bin'
        const name = basename(rawName).replace(/[\\/:*?"<>|]/g, '_') || 'upload.bin'
        const parentFileId = url.searchParams.get('parentFileId') || ROOT_ID
        const parentPath = cleanParentPath(url.searchParams.get('parentPath'))
        const tempPath = join(tmpdir(), `dsh-mcloud-${randomUUID()}-${name}`)
        /**
         * 0.6.5 问题 2：请求体必须有上限，而且要**边流边算**。
         *
         * 以前这里直接 `pipeline(req, createWriteStream(tempPath))`，请求体多大就写多大，
         * 本机任意程序都能借这个路由把磁盘灌满。现在：
         *   · 有 `content-length` 且已超限 → 不写盘，直接 413；
         *   · 没有（chunked）就边写边计数，一超限立刻停写、删临时文件、回 413。
         * 上限默认 10 GB，可用 config.maxUploadBodyBytes / 环境变量覆盖。
         */
        const maxBytes = maxUploadBodyBytes
        const declared = Number(req.headers['content-length'])
        if (Number.isFinite(declared) && declared > maxBytes) {
          writeJson(res, 413, {
            ok: false,
            error: `上传数据超过上限（${humanSize(maxBytes)}），已拒绝`,
            limit: maxBytes,
          })
          return
        }
        try {
          await receiveLimitedBody(req, tempPath, maxBytes)
        } catch (error) {
          rmSync(tempPath, { force: true })
          if (error instanceof UploadBodyTooLargeError) {
            writeJson(res, 413, { ok: false, error: error.message, limit: error.limit })
            return
          }
          writeJson(res, 500, { ok: false, error: `接收上传数据失败：${errorMessage(error)}` })
          return
        }
        const job = client.startJob('upload', name, (active) =>
          client.uploadFromTempPath(tempPath, parentFileId, name, active),
        { parentFileId, parentPath })
        writeJson(res, 200, { ok: true, jobId: job.id, name })
      },
    },
    {
      kind: 'exact',
      path: `${base}/download`,
      handler: async (req, res) => {
        if (!guardWrite(req, res)) return
        await post(req, res, async (value) => {
          const fileId = String(value.fileId ?? '').trim()
          if (!fileId) throw new Error('fileId 不能为空')
          const displayName = typeof value.name === 'string' && value.name.trim()
            ? basename(value.name.trim())
            : ''
          /**
           * 0.6.5 问题 9：`/status` 不再把默认下载目录的完整路径发给前端，
           * 所以前端在用户没手选过目录时传上来的 `localPath` 是空串（或只有一个
           * 文件名）。这里统一兜回默认下载目录；只给文件名时拼到默认目录下，
           * **不能**让相对路径按进程 cwd 落盘。
           */
          const requested = String(value.localPath ?? '').trim()
          const localPath = requested
            ? (isAbsolute(requested) ? requested : join(client.defaultDownloadDir(), safeFileName(requested, displayName || fileId)))
            : join(client.defaultDownloadDir(), displayName || fileId)
          const job = client.startJob('download', displayName || basename(localPath), (active) =>
            client.downloadFile(fileId, localPath, active),
          { localPath, fileId, name: displayName || basename(localPath) })
          return { jobId: job.id }
        })
      },
    },
    {
      kind: 'exact',
      path: `${base}/download-folder`,
      handler: async (req, res) => {
        if (!guardWrite(req, res)) return
        await post(req, res, async (value) => {
          const folderId = String(value.folderId ?? '').trim()
          if (!folderId) throw new Error('folderId 不能为空')
          // 文件夹名用来做 zip 名 / 本地目录名。浏览器传上来的是**网盘里的名字**，
          // 不能从 localPath 反推（默认落点原来用的是 folderId，用户会看到一串乱码目录名）。
          const folderName = typeof value.name === 'string' && value.name.trim()
            ? basename(value.name.trim())
            : ''
          const localDir =
            (() => {
              const requested = String(value.localPath ?? '').trim()
              if (!requested) return join(client.defaultDownloadDir(), folderName || folderId)
              if (isAbsolute(requested)) return requested
              // 同 /download：只给了目录名时拼到默认下载目录下
              return join(client.defaultDownloadDir(), safeFileName(requested, folderName || folderId))
            })()
          // 默认走服务端打包（跟网页端一致）；'files' 强制逐个下载。
          const mode = value.mode === 'files' ? 'files' : 'archive'
          const job = client.startJob('download-folder', basename(localDir), (active) =>
            client.downloadFolder(folderId, localDir, active, { mode, folderName }),
          { localPath: localDir, fileId: folderId, name: basename(localDir) })
          return { jobId: job.id }
        })
      },
    },
    {
      // 「上传文件夹」走浏览器的 webkitdirectory 时，浏览器只给相对路径，
      // 所以要按相对路径逐层把远端目录建出来，再把文件塞进对应目录。
      kind: 'exact',
      path: `${base}/mkdir-path`,
      handler: async (req, res) => {
        if (!guardWrite(req, res)) return
        await post(req, res, async (value) => {
          const parentFileId = String(value.parentFileId || ROOT_ID)
          const parts = String(value.path ?? '')
            .split(/[\\/]+/)
            .map((part) => part.trim())
            .filter((part) => part && part !== '.' && part !== '..')
          if (!parts.length) throw new Error('path 不能为空')
          let current = parentFileId
          for (const part of parts) {
            current = await client.ensureFolder(current, part)
          }
          return { fileId: current }
        })
      },
    },
    {
      kind: 'exact',
      path: `${base}/transfer/cancel`,
      handler: async (req, res) => {
        if (!guardWrite(req, res)) return
        await post(req, res, async (value) => {
          // 0.6.3：cancelJob 现在回 { cancelled, reason }，把 reason 一起给前端，
          // 免得「任务早就结束了」也显示成「已请求取消」。
          return client.cancelJob(String(value.jobId ?? ''))
        })
      },
    },
    {
      /**
       * 删掉一条任务写到一半的本地残留（0.6.3 进度卡上的「删除」）。
       *
       * 🔴 只删「这次传输自己造的临时文件」，网盘上的东西和用户已有的文件一个都不碰。
       * 删除文件是另一件事（右键删除），别混进来。
       */
      kind: 'exact',
      path: `${base}/transfer/cleanup`,
      handler: async (req, res) => {
        if (!guardWrite(req, res)) return
        await post(req, res, async (value) => {
          const jobId = String(value.jobId ?? '').trim()
          if (!jobId) throw new Error('jobId 不能为空')
          return client.cleanupJobPartials(jobId)
        })
      },
    },    {
      /**
       * 删掉上传留在**网盘**上的半截文件（0.6.3）。
       *
       * 和 `/transfer/cleanup`（只动本地）分开，是因为这一下动的是云端内容 ——
       * 语义不同、出错后果也不同，不该塞进同一条路由里悄悄做。
       */
      kind: 'exact',
      path: `${base}/transfer/cleanup-remote`,
      handler: async (req, res) => {
        if (!guardWrite(req, res)) return
        await post(req, res, async (value) => {
          const jobId = String(value.jobId ?? '').trim()
          if (!jobId) throw new Error('jobId 不能为空')
          return client.cleanupJobRemotePartials(jobId)
        })
      },
    },
  ]
}

// ------------------------------------------------------------------ apply

export function apply(ctx, rawConfig) {
  const config = unwrapConfig(rawConfig)
  const credentialDir = typeof config.credentialDir === 'string' && config.credentialDir
    ? resolve(config.credentialDir)
    : DEFAULT_CREDENTIAL_DIR

  // 用户自己指定了目录就不用回落；否则允许读旧版本留下的凭据。
  const legacyDirs = typeof config.credentialDir === 'string' && config.credentialDir
    ? []
    : LEGACY_CREDENTIAL_DIRS

  let store
  try {
    store = createCredentialStore(credentialDir, legacyDirs)
  } catch (error) {
    ctx.logger?.warn?.(`mcloud: 凭据目录不可用（${errorMessage(error)}）`)
    store = createCredentialStore(DEFAULT_CREDENTIAL_DIR, legacyDirs)
  }

  const client = createClient(store, ctx.logger, config)

  /**
   * 0.6.5 问题 1：每个宿主进程一个随机令牌。
   *
   * 只注入到 index.html 的 `globalThis.__DSH_MCLOUD_HTTP_TOKEN__`，前端每个请求
   * （GET 的 query 也一样）带 `x-dsh-mcloud-token`。不落盘、不进 URL、不打日志。
   * 测试可通过 config.__testHttpToken 指定固定值（仅测试用）。
   */
  const httpToken =
    typeof config.__testHttpToken === 'string' && config.__testHttpToken
      ? config.__testHttpToken
      : randomBytes(32).toString('base64url')
  lastIssuedHttpToken = httpToken

  /**
   * 额外的 Host 白名单，只在「前面挂了反代 / 用自定义域名访问 DSH」时才需要。
   * 支持字符串或数组，形如 `dsh.example.com` 或 `dsh.example.com:8443`。
   */
  const allowedAuthorities = (Array.isArray(config.allowedAuthorities)
    ? config.allowedAuthorities
    : typeof config.allowedAuthorities === 'string'
      ? [config.allowedAuthorities]
      : []
  )
    .filter((entry) => typeof entry === 'string' && entry.trim())
    .map((entry) => entry.trim())

  // ---- 工具
  try {
    const disposers = []
    for (const definition of toolDefinitions(client)) {
      try {
        const dispose = ctx.tools.register({
          name: definition.name,
          description: definition.description,
          parameters: definition.parameters,
          output: outputSpec,
          timeoutMs: definition.timeoutMs ?? 60_000,
          execute: (args, execution) => definition.execute(args ?? {}, execution),
        })
        if (typeof dispose === 'function') disposers.push(dispose)
      } catch (error) {
        ctx.logger?.warn?.(`mobile-cloud: 工具 ${definition.name} 注册失败（${errorMessage(error)}）`)
      }
    }
    ctx.effect(
      () => () => {
        for (const dispose of disposers.reverse()) {
          try {
            dispose()
          } catch {
            /* 已经卸过了 */
          }
        }
      },
      'dsh-mcloud: tools',
    )

    // 写入类工具一律走审批（跟百度网盘插件同一套闸）
    if (config.enableWrites !== false) {
      ctx.on('tools/pre-execute', async (execution, next) => {
        const decision = await next()
        if (decision?.kind === 'allow' && WRITE_TOOL_NAMES.has(execution?.name)) {
          return { kind: 'ask', reason: '这是移动云盘上会改动内容的操作，确认一下再执行。' }
        }
        return decision
      })
    }
  } catch (error) {
    ctx.logger?.warn?.(`mobile-cloud: 工具注册整体失败（${errorMessage(error)}）`)
  }

  // ---- HTTP 路由
  try {
    ctx.inject(['webServer'], (webCtx) => {
      const server = webCtx.webServer
      const routes = createRoutes(client, {
        // 每次都现读，端口是 listen 之后才定的，不能注册时快照
        get webServer() {
          return server
        },
        allowedAuthorities,
        httpToken,
        maxUploadBodyBytes: config.maxUploadBodyBytes,
      })
      const disposers = routes.map((route) => server.register(route))

      /**
       * 把令牌送进前端页面（0.6.5 问题 1）。
       *
       * 必须走**两条路** —— 它们对应两种不同的启动方式，缺一不可：
       *   · **结构化注入**（`webserver/index-inject`，`{kind:'global', name, value}`）：
       *     Desktop 把子进程 Host 收集的 injection 表从 `dshDesktopBoot.ready()` 的
       *     IPC 交给渲染进程，由前端脚本 `globalThis[name] = value` 解释；
       *     网页版 index.html 渲染（collectIndexInjections → renderIndexInjections）
       *     也走这张表。官方 remote-access / theme 等插件全是这么推的。
       *   · **`tapIndex` 原始 HTML 变换**：只服务「按 index.html 渲染」的网页部署，
       *     不经过注入表 —— Desktop 的静态资源直出不吃它。
       * 只要宿主提供 `webCtx.on` 就注册注入事件（主路径）；有 `tapIndex` 也顺手挂上
       * （网页部署里两条都会生效，global 赋同一个值，幂等）。
       * 两个通道都只把令牌交给自己的页面，不写磁盘、不进 URL、不打日志。
       */
      const injectScript = (html) => {
        const tag = `<script>globalThis[${JSON.stringify(HTTP_TOKEN_GLOBAL)}]=${JSON.stringify(httpToken)}</script>`
        if (/<head(?:\s[^>]*)?>/i.test(html)) {
          return html.replace(/<head(?:\s[^>]*)?>/i, (match) => match + tag)
        }
        return tag + html
      }
      const disposeInjectors = []
      try {
        /**
         * 注入事件要挂在**宿主根 ctx** 上（`ctx.on`）。
         *
         * 实测官方插件（remote-access / theme / settings-account）用的是
         * `ctx.on('webserver/index-inject', ...)`，不是 webCtx.on；而 WebServer 的
         * 事件按实例做隔离，webCtx 上的监听器不一定能收到该实例的 emit。
         * 用根 ctx 监听（不挑实例）最稳：emit 时 table 是本次渲染的数组，push 即可。
         */
        const hostOn = typeof ctx?.on === 'function' ? ctx.on.bind(ctx) : (typeof webCtx?.on === 'function' ? webCtx.on.bind(webCtx) : null)
        if (hostOn) {
          const disposeEvent = hostOn('webserver/index-inject', (table) => {
            if (Array.isArray(table)) {
              table.push({ kind: 'global', name: HTTP_TOKEN_GLOBAL, value: httpToken })
            }
          })
          if (typeof disposeEvent === 'function') disposeInjectors.push(disposeEvent)
        }
        // 网页版 index.html 直出：顺手挂原始变换（与上面的 global 行幂等）
        if (typeof server.tapIndex === 'function') {
          const disposeTap = server.tapIndex(injectScript)
          if (typeof disposeTap === 'function') disposeInjectors.push(disposeTap)
        }
      } catch (error) {
        ctx.logger?.warn?.(`mobile-cloud: 令牌注入前端失败（${errorMessage(error)}）`)
      }
      webCtx.effect(
        () => () => {
          for (const dispose of disposers) {
            try {
              dispose()
            } catch {
              /* 已经卸过了 */
            }
          }
          for (const dispose of disposeInjectors) {
            try {
              dispose()
            } catch {
              /* 已经卸过了 */
            }
          }
        },
        'dsh-mcloud: routes',
      )
    })
  } catch (error) {
    ctx.logger?.warn?.(`mobile-cloud: 路由注册失败（${errorMessage(error)}）`)
  }
}
