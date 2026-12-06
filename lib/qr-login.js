/**
 * dsh-mcloud — 扫码登录（**不弹浏览器**，二维码直接出在授权页里）
 *
 * 为什么不再拉浏览器：
 *   0.4.x 的做法是拉起一个独立 profile 的 Edge，等用户在里面扫码，再用 CDP 读 cookie。
 *   用户明确要求「点开始扫码登录就在授权页面多一个二维码，不是再弹出浏览器扫码」。
 *   于是这里改成本地按网页版的真实协议走一遍：
 *
 *     1) POST https://yun.139.com/orchestration/auth-rebuild/key/v1.0/getRsaPublicKey
 *        body {"clientCode":"10701","type":1}（要带 mcloud-sign）
 *        → data.publicKey（base64 的 DER，SPKI）
 *     2) 随机 16 位 AESKey，RSA(PKCS#1 v1.5) 加密成 skey（放 header mcloud-skey）
 *     3) 随机制造 sID / dID，二维码内容固定是
 *        https://yun.139.com/w/#/qrcLogin?sID=<sID>&dID=<dID>&cType=9
 *     4) 每 2 秒 POST https://user-njs.yun.139.com/user/thirdlogin
 *        明文 payload（**mcloud-sign 签的是这串明文**）：
 *          {msisdn:"",random:"",dycpwd:sID,cpid:292,clienttype:670,
 *           version:"mCloud_4.3.0_536",pintype:21,secinfo:sha1("fetion.com.cn:"+sID).toUpperCase(),
 *           loginMode:"0",extInfo:{}}
 *        body = base64(IV || AES-256-CBC(明文, AUTH_KEY))；响应同样是这个信封。
 *
 * 关键：**「未找到设备的二维码信息」(200059541) 不是错误，而是「还没人扫」**。
 * 这一条是用真实浏览器抓包对出来的 —— 网页版自己轮询时收到的也是它。
 * 所以不能把这个码当成失败，否则界面会在第一秒就报错。
 *
 * 成功时 data 是 hex 串，用 DATA_KEY 做 AES-128-ECB 解开就是账号 + 令牌。
 * 拿到的 Authorization 和手工粘贴的那串完全等价（base64("pc:账号:令牌")），
 * 所以续期、挂载、所有文件接口都不用改。
 *
 * 安全：
 *   · sID / skey / AESKey 全部只存在宿主内存里，**不下发给前端**；
 *     前端拿到的是 PNG（data URL）+ 一个不透明的会话 id。
 *   · 成功后立刻把会话里的敏感字段清空（skey 用一次就废）。
 *   · 二维码默认 5 分钟过期，和网页版一致。
 */

import { createHash, createCipheriv, createDecipheriv, randomBytes, publicEncrypt, constants } from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

/** 网页端写死的对称密钥（不是用户凭据，是协议常量） */
const AUTH_KEY = 'UqEZkrjCKfa02pP6jntzFmkzOz86zHUC'
/** thirdlogin 成功响应里 data 字段的 AES-128-ECB 密钥 */
const DATA_KEY = 'qPqDw263XgFgL3u8'

const PUBLIC_KEY_URL = 'https://yun.139.com/orchestration/auth-rebuild/key/v1.0/getRsaPublicKey'
const LOGIN_URL = 'https://user-njs.yun.139.com/user/thirdlogin'
const QR_VERSION = '7.18.3'
const QR_URL_PREFIX = 'https://yun.139.com/w/#/qrcLogin'
const REQUEST_TIMEOUT_MS = 25_000

/** 二维码有效期：和网页版一致，5 分钟 */
export const QR_LIFETIME_MS = 5 * 60 * 1000
/** 轮询间隔 */
export const QR_POLL_INTERVAL_MS = 2000
/**
 * 连续多少次「未知状态码」就判定为登录失败。
 *
 * 0.6.0 把除 542/548/549/543/545/546/547 之外的所有码（含 9999「登录失败」）
 * 都当成「还没扫」，于是服务端真的返回登录失败时，界面会一直停在
 * 「等待手机扫码」，直到 5 分钟二维码过期才报错 —— 用户白等满 5 分钟。
 *
 * 现在连续 3 轮（2 秒一轮 ≈ 6 秒）都是未知码就报错；单次抖动不算。
 * 200059541（未找到设备的二维码信息）是**正常的「还没扫」**，不计入。
 */
export const UNKNOWN_CODE_LIMIT = 3

const ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'

function randomString(length) {
  const bytes = randomBytes(length)
  let out = ''
  for (let i = 0; i < length; i += 1) out += ALPHABET[bytes[i] % ALPHABET.length]
  return out
}

function md5(text) {
  return createHash('md5').update(text, 'utf8').digest('hex')
}

/**
 * Mcloud-Sign（和 index.js 里那份是同一个算法）。
 * 注意签的是**明文 JSON 字符串**，不是加密后的信封。
 */
function calcSign(bodyString, timestamp, randStr) {
  const encoded = encodeURIComponent(bodyString)
  const sorted = encoded.split('').sort().join('')
  const b64 = Buffer.from(sorted, 'utf8').toString('base64')
  return md5(md5(b64) + md5(`${timestamp}:${randStr}`)).toUpperCase()
}

function formatTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  )
}

function signHeader(bodyString) {
  const timestamp = formatTimestamp()
  const randStr = randomString(16)
  return `${timestamp},${randStr},${calcSign(bodyString, timestamp, randStr)}`
}

function pkcs7Unpad(buffer) {
  if (!buffer.length) return buffer
  const pad = buffer[buffer.length - 1]
  if (pad <= 0 || pad > 16 || pad > buffer.length) return buffer
  return buffer.subarray(0, buffer.length - pad)
}

function aesCbcEncrypt(plain, key) {
  const iv = randomBytes(16)
  const cipher = createCipheriv('aes-256-cbc', key, iv)
  return Buffer.concat([iv, cipher.update(plain), cipher.final()]).toString('base64')
}

function aesCbcDecrypt(text, key) {
  const raw = Buffer.from(String(text).trim(), 'base64')
  if (raw.length < 32) throw new Error('响应太短，无法解密')
  const decipher = createDecipheriv('aes-256-cbc', key, raw.subarray(0, 16))
  return Buffer.concat([decipher.update(raw.subarray(16)), decipher.final()]).toString('utf8')
}

function aesEcbDecryptHex(hexText) {
  const decipher = createDecipheriv('aes-128-ecb', Buffer.from(DATA_KEY, 'utf8'), null)
  decipher.setAutoPadding(true)
  return Buffer.concat([decipher.update(Buffer.from(hexText, 'hex')), decipher.final()]).toString('utf8')
}

/** 把响应文本解成 JSON：明文 JSON 直接用，否则按 AUTH_KEY 信封解。 */
function parseEnvelope(text) {
  const raw = String(text || '').trim()
  if (raw.startsWith('{')) return JSON.parse(raw)
  const plain = aesCbcDecrypt(raw, Buffer.from(AUTH_KEY, 'utf8'))
  return JSON.parse(plain)
}

function baseHeaders() {
  return {
    accept: 'application/json, text/plain, */*',
    'content-type': 'application/json;charset=UTF-8',
    'user-agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    'mcloud-channel': '1000101',
    'mcloud-client': '10701',
    'mcloud-version': QR_VERSION,
    'x-huawei-channelsrc': '10000034',
    'x-inner-ntwk': '2',
    'x-m4c-caller': 'PC',
    'x-m4c-src': '10002',
    'x-svctype': '1',
    'mcloud-route': '001',
    caller: 'web',
    'cms-device': 'default',
    origin: 'https://yun.139.com',
    referer: 'https://yun.139.com/',
    'inner-hcy-router-https': '1',
    'x-yun-api-version': 'v1',
    'x-yun-app-channel': '10000034',
    'x-yun-channel-source': '10000034',
    'x-yun-module-type': '100',
    'x-yun-svc-type': '1',
  }
}

/**
 * 设备信息模板。⚠️ 段数必须和网页版一致，少一段服务端就回「请求头不合法」。
 * 真实抓包值：`||9|7.18.3|edge||<dID>||windows 10||zh-CN|||ZWRnZQ==||`
 */
function deviceInfo(deviceId) {
  return `||9|${QR_VERSION}|edge||${deviceId}||windows 10||zh-CN|||`
}

function clientInfo(deviceId) {
  return `${deviceInfo(deviceId)}ZWRnZQ==||`
}

/** 惰性加载二维码编码库（qrcode-generator，MIT）。 */
let qrcodeFactory = null
function loadQrcodeFactory() {
  if (qrcodeFactory) return qrcodeFactory
  try {
    const require = createRequire(import.meta.url)
    const file = join(dirname(fileURLToPath(import.meta.url)), 'vendor', 'qrcode-generator.cjs')
    qrcodeFactory = require(file)
  } catch {
    qrcodeFactory = null
  }
  return qrcodeFactory
}

/** 把一段文本编码成 data URL 的二维码图片。 */
export function renderQrDataUrl(text) {
  const factory = loadQrcodeFactory()
  if (typeof factory !== 'function') return ''
  try {
    const qr = factory(0, 'M')
    qr.addData(String(text))
    qr.make()
    // 4px 一个小格 + 8 格静区：手机上扫得动，也不至于太大
    return qr.createDataURL(4, 8)
  } catch {
    return ''
  }
}

/**
 * 上游状态码 → 界面状态。
 *
 * 🔴 「未找到设备的二维码信息」(200059541) 是**正常的「还没扫」**，不能当错误
 * —— 网页版自己轮询时收到的也是它。
 *
 * 其它未知码（含 9999「登录失败」）就说不准了：单次可能只是上游抖动，
 * 所以前两轮先按「等待」处理，但会打上 `unknown` 标记让调用方累计；
 * 连续 `UNKNOWN_CODE_LIMIT` 次都是未知码，就按登录失败返回 error，
 * 别让用户对着「等待手机扫码」白等满 5 分钟。
 */
export function stateFromCode(code, message, unknownStreak = 0) {
  const value = String(code || '')
  if (value === '200059548') return { state: 'scanned', message: '已扫码，请在手机上点「确认登录」' }
  if (value === '200059542') return { state: 'expired', message: '二维码已过期，请重新生成' }
  if (value === '200059549') return { state: 'cancelled', message: '手机上取消了登录' }
  if (value === '200059543' || value === '200059545' || value === '200059546' || value === '200059547') {
    return { state: 'error', message: '扫码登录失败，请重新生成二维码' }
  }
  // 200059541「未找到设备的二维码信息」：正常等待，不计入未知码
  if (value === '200059541') {
    return { state: 'waiting', message: message || '等待手机扫码', unknown: false, streak: 0 }
  }
  const streak = Math.max(0, Number(unknownStreak) || 0) + 1
  if (streak >= UNKNOWN_CODE_LIMIT) {
    return { state: 'error', message: '扫码登录失败，请重新生成二维码' }
  }
  return {
    state: 'waiting',
    message: message || '等待手机扫码',
    unknown: true,
    streak,
  }
}

/**
 * 一次扫码会话。
 *
 * 用法：
 *   const session = await createQrSession()
 *   session.qrDataUrl   → 给页面显示的图片（data URL）
 *   await session.poll()→ { state, message, authorization? }
 *   session.dispose()   → 清掉 skey 等敏感字段
 */
export async function createQrSession({ fetchImpl = fetch, now = () => Date.now() } = {}) {
  const deviceId = randomBytes(16).toString('hex')
  const sid = randomString(16)

  // 1) 取公钥：这条请求也要签名，且 mcloud-skey 为空串（网页版就是这么发的）
  const keyBody = JSON.stringify({ clientCode: '10701', type: 1 })
  const keyResponse = await fetchImpl(PUBLIC_KEY_URL, {
    method: 'POST',
    headers: {
      ...baseHeaders(),
      'x-deviceinfo': deviceInfo(deviceId),
      'x-yun-client-info': clientInfo(deviceId),
      'mcloud-skey': '',
      'mcloud-sign': signHeader(keyBody),
    },
    body: keyBody,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  const keyText = await keyResponse.text()
  let publicKey = ''
  try {
    const doc = JSON.parse(keyText)
    publicKey = doc?.data?.publicKey || ''
  } catch {
    publicKey = ''
  }
  if (!publicKey) {
    throw new Error('没能从移动云盘拿到登录公钥（可能是网络或接口变更），请稍后重试')
  }

  const pem = `-----BEGIN PUBLIC KEY-----\n${publicKey.match(/.{1,64}/g).join('\n')}\n-----END PUBLIC KEY-----`
  /**
   * ⚠️ `aesKey` / `skey` 必须是**可赋值**的 `let`：dispose() 要能把它们置空。
   * 0.6.0 用 `const aesKey`，dispose 只能置 `closed = true`，
   * 两个敏感值就一直留在闭包里直到下一次扫码或宿主重启 ——
   * 注释写着「用完即清」，实际没做到。
   */
  let aesKey = randomString(16)
  let skey = ''
  try {
    skey = publicEncrypt(
      { key: pem, padding: constants.RSA_PKCS1_PADDING },
      Buffer.from(aesKey, 'utf8'),
    ).toString('base64')
  } catch {
    // 公钥格式不对（接口改版 / 被网关替换成一段 HTML）时，别把
    // `error:1E08010C:DECODER routines::unsupported` 这种底层报错糊到界面上。
    throw new Error('登录公钥格式不对（可能接口已变更），请稍后重试；也可以改用账号密码登录')
  }

  const content = `${QR_URL_PREFIX}?sID=${sid}&dID=${deviceId}&cType=9`
  const createdAt = now()
  const expiresAt = createdAt + QR_LIFETIME_MS

  let closed = false
  let settled = false
  /** 连续收到「未知状态码」的次数（见 UNKNOWN_CODE_LIMIT）。 */
  let unknownStreak = 0

  /** 问一次上游。 */
  async function poll() {
    if (closed || !skey || !aesKey) return { state: 'cancelled', message: '这次扫码已经结束' }
    if (now() > expiresAt) {
      return { state: 'expired', message: '二维码已过期，请重新生成' }
    }
    const payload = {
      msisdn: '',
      random: '',
      dycpwd: sid,
      cpid: 292,
      clienttype: 670,
      version: 'mCloud_4.3.0_536',
      pintype: 21,
      secinfo: createHash('sha1').update(`fetion.com.cn:${sid}`).digest('hex').toUpperCase(),
      loginMode: '0',
      extInfo: {},
    }
    const plain = JSON.stringify(payload)
    let response
    try {
      response = await fetchImpl(LOGIN_URL, {
        method: 'POST',
        headers: {
          ...baseHeaders(),
          'x-deviceinfo': deviceInfo(deviceId),
          'x-yun-client-info': clientInfo(deviceId),
          'hcy-cool-flag': '1',
          'mcloud-skey': skey,
          'mcloud-sign': signHeader(plain),
        },
        body: aesCbcEncrypt(plain, Buffer.from(AUTH_KEY, 'utf8')),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    } catch (error) {
      // 网络抖动不该把会话判死：当「还在等」，下一轮再问。
      return { state: 'waiting', message: '网络不太好，正在重试…' }
    }
    const text = await response.text()
    let doc = null
    try {
      doc = parseEnvelope(text)
    } catch {
      doc = null
    }
    if (!doc) {
      return { state: 'waiting', message: '等待手机扫码' }
    }
    if (doc.success === true) {
      const decoded = decodeSuccess(doc)
      if (!decoded) return { state: 'error', message: '登录成功但没能解析出凭据，请重试' }
      settled = true
      // 令牌已经拿到手，skey / AESKey 再也不需要了 —— 当场清掉，不等 dispose
      skey = ''
      aesKey = ''
      return {
        state: 'done',
        message: '登录成功',
        authorization: decoded.authorization,
        account: decoded.account,
        userDomainId: decoded.userDomainId,
      }
    }
    const mapped = stateFromCode(doc.code, doc.message, unknownStreak)
    if (mapped.unknown) {
      // 未知码先按「等待」，但连续累计到上限就判失败（见 stateFromCode）
      unknownStreak = Number(mapped.streak) || unknownStreak + 1
    } else {
      unknownStreak = 0
    }
    return mapped
  }

  return {
    content,
    qrDataUrl: renderQrDataUrl(content),
    createdAt,
    expiresAt,
    poll,
    /**
     * 结束会话：**真的**把 skey / aesKey 清掉。
     *
     * 0.6.0 只把 closed 置 true，两个值还留在闭包里 —— 注释说「随对象一起丢弃」，
     * 其实对象还在（index.js 的 scanSession.qr 一直挂到下一次扫码）。
     */
    dispose() {
      closed = true
      skey = ''
      aesKey = ''
      unknownStreak = 0
    },
    /** 只给测试看「敏感字段是不是真清了」，不往下发。 */
    get disposed() {
      return closed && !skey && !aesKey
    },
    get settled() {
      return settled
    },
  }
}

/** 成功响应：data 是 hex(AES-128-ECB)，解出账号 + 令牌后拼成 Authorization。 */
export function decodeSuccess(doc) {
  const data = doc?.data
  if (!data) return null
  let inner = null
  if (typeof data === 'string') {
    try {
      inner = JSON.parse(aesEcbDecryptHex(data))
    } catch {
      inner = null
    }
  } else if (typeof data === 'object') {
    inner = data
  }
  if (!inner) return null
  const account = String(inner.account || inner.simplifyAccount || inner.userName || inner.msisdn || '')
  let token = String(inner.authToken || inner.token || inner.authorization || '')
  token = token.replace(/^Basic\s+/i, '').replace(/^pc:/, '')
  if (!account || !token) return null
  const authorization = Buffer.from(`pc:${account}:${token}`, 'utf8').toString('base64')
  return {
    authorization,
    account,
    userDomainId: String(inner.userDomainId || inner.udId || ''),
  }
}
