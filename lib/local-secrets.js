/**
 * dsh-mcloud — 本机密钥 / 本地加密小工具（0.6.5）
 *
 * 三处地方要用同一套东西：
 *   · 非 Windows 的凭据文件（问题 4：以前是明文 JSON）；
 *   · 「记住密码」的账号密码（问题 5：以前和令牌同处一个文件）；
 *   · 传输记录 transfers.json（问题 6：明文里带着 C:\Users\<用户名>\...）。
 *
 * 设计原则：
 *   1. **密钥不进仓库、也不跟密文放在同一个"可抄走"的位置**。
 *      Windows：随机 32 字节密钥，用 DPAPI(CurrentUser) 包一层再落盘 ——
 *      换用户 / 换机器解不开，备份盘带走也没用。
 *      其它系统：随机 32 字节密钥，再用「机器 + 用户」派生出的密钥包一层
 *      （scrypt），所以把 `*.key` 拷到另一台机器也解不开。
 *   2. 载荷一律 AES-256-GCM（带 AAD），密文是二进制或 base64 信封；
 *      `cat` 出来看不到任何可读 JSON / 路径 / 账号。
 *   3. 文件 0600、目录 0700。
 *   4. `dispose()` 会把内存里的密钥抹掉（0.6.1 的教训：dispose 不清密钥等于没清）。
 */

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { hostname, userInfo } from 'node:os'
import { join } from 'node:path'

/** 信封前缀：看到这个就知道是本机密钥加的密，不是普通 JSON。 */
export const ENVELOPE_PREFIX = 'dsh-mcloud-secret:v1:'

const KEY_BYTES = 32
const IV_BYTES = 12
const TAG_BYTES = 16

/** 机器 / 用户指纹。换机器、换用户都会变 —— 这是"拷走密文也没用"的那一半。 */
export function machineFingerprint() {
  let machineId = ''
  for (const candidate of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
    try {
      machineId = readFileSync(candidate, 'utf8').trim()
      if (machineId) break
    } catch {
      /* 没有就算了 */
    }
  }
  let user = ''
  try {
    user = userInfo().username || ''
  } catch {
    user = ''
  }
  let host = ''
  try {
    host = hostname() || ''
  } catch {
    host = ''
  }
  return `${process.platform}|${host}|${user}|${machineId}`
}

function scrypt(password, salt) {
  return scryptSync(password, salt, KEY_BYTES)
}

function aesSeal(key, plain, aad) {
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(aad, 'utf8'))
  const body = Buffer.concat([cipher.update(plain), cipher.final()])
  return { iv, tag: cipher.getAuthTag(), body }
}

function aesOpen(key, iv, tag, body, aad) {
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAAD(Buffer.from(aad, 'utf8'))
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(body), decipher.final()])
}

function pack(iv, tag, body) {
  return Buffer.concat([iv, tag, body])
}

function unpack(buffer) {
  if (buffer.length < IV_BYTES + TAG_BYTES) throw new Error('密文太短，不像本机密钥加的密')
  return {
    iv: buffer.subarray(0, IV_BYTES),
    tag: buffer.subarray(IV_BYTES, IV_BYTES + TAG_BYTES),
    body: buffer.subarray(IV_BYTES + TAG_BYTES),
  }
}

/**
 * 创建一个「本机密钥」读写器。
 *
 * @param options.directory - 密钥和密文所在的目录（会自动 mkdir 0700）
 * @param options.label - 密钥文件名前缀，例如 `credential` / `transfers`
 * @param options.platform - 只给测试用；默认 process.platform
 * @param options.wrap / options.unwrap - Windows DPAPI 的包/解包函数（Buffer -> Buffer）
 * @param options.machineSalt - 只给测试用；覆盖机器指纹
 * @param options.keyBytes - 只给测试用；直接指定密钥（跳过落盘）
 */
export function createLocalCipher(options = {}) {
  const directory = String(options.directory ?? '')
  if (!directory) throw new Error('createLocalCipher 需要 directory')
  const platform = options.platform ?? process.platform
  const label = String(options.label ?? 'local').replace(/[^\w.-]/g, '_')
  const aad = `dsh-mcloud:${label}:v1`
  const machineSalt = options.machineSalt ?? machineFingerprint()
  const windows = platform === 'win32'

  /** key 文件：Windows 是 DPAPI 包着的 32 字节，其它系统是 scrypt 包着的信封。 */
  const keyFile = join(directory, `${label}.key${windows ? '.dpapi' : ''}`)
  let key = options.keyBytes ? Buffer.from(options.keyBytes) : null
  let disposed = false

  function ensureDirectory() {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    try {
      chmodSync(directory, 0o700)
    } catch {
      /* Windows 上 chmod 基本是空操作 */
    }
  }

  function readKeyFromDisk() {
    const raw = readFileSync(keyFile)
    if (windows) {
      const unwrap = options.unwrap
      if (typeof unwrap !== 'function') throw new Error('Windows 上缺少 DPAPI 解包函数')
      const plain = unwrap(raw)
      if (plain.length !== KEY_BYTES) throw new Error('本机密钥长度不对')
      return plain
    }
    const doc = JSON.parse(raw.toString('utf8'))
    if (!doc || typeof doc.salt !== 'string' || typeof doc.data !== 'string') {
      throw new Error('本机密钥文件格式不对')
    }
    const wrapKey = scrypt(`${machineSalt}|${doc.salt}`, Buffer.from(doc.salt, 'hex'))
    const parts = unpack(Buffer.from(doc.data, 'base64'))
    return aesOpen(wrapKey, parts.iv, parts.tag, parts.body, aad + ':wrap')
  }

  function createKey() {
    ensureDirectory()
    const fresh = randomBytes(KEY_BYTES)
    if (windows) {
      const wrap = options.wrap
      if (typeof wrap !== 'function') throw new Error('Windows 上缺少 DPAPI 加密函数')
      const protectedKey = wrap(fresh)
      const temporary = `${keyFile}.tmp-${randomBytes(4).toString('hex')}`
      writeFileSync(temporary, protectedKey, { mode: 0o600 })
      try {
        chmodSync(temporary, 0o600)
      } catch {
        /* 见上 */
      }
      renameSync(temporary, keyFile)
    } else {
      const salt = randomBytes(16)
      const wrapKey = scrypt(`${machineSalt}|${salt.toString('hex')}`, salt)
      const sealed = aesSeal(wrapKey, fresh, aad + ':wrap')
      const doc = {
        v: 1,
        // 这里只写"怎么包"，不写密钥本身；salt 是公开参数，不敏感。
        alg: 'scrypt+aes-256-gcm',
        salt: salt.toString('hex'),
        data: pack(sealed.iv, sealed.tag, sealed.body).toString('base64'),
      }
      const temporary = `${keyFile}.tmp-${randomBytes(4).toString('hex')}`
      writeFileSync(temporary, JSON.stringify(doc), { mode: 0o600 })
      try {
        chmodSync(temporary, 0o600)
      } catch {
        /* 见上 */
      }
      renameSync(temporary, keyFile)
    }
    return fresh
  }

  function currentKey() {
    if (disposed) throw new Error('本机密钥已经释放')
    if (!key) {
      key = existsSync(keyFile) ? readKeyFromDisk() : createKey()
    }
    return key
  }

  return {
    file: keyFile,
    platform,
    /** 明文 -> 二进制密文（iv || tag || body）。 */
    encrypt(plain) {
      const buffer = Buffer.isBuffer(plain) ? plain : Buffer.from(String(plain), 'utf8')
      const sealed = aesSeal(currentKey(), buffer, aad)
      return pack(sealed.iv, sealed.tag, sealed.body)
    },
    /** 二进制密文 -> 明文 Buffer；解不开会抛（调用方据此回退到旧格式）。 */
    decrypt(sealed) {
      const parts = unpack(Buffer.isBuffer(sealed) ? sealed : Buffer.from(String(sealed), 'utf8'))
      return aesOpen(currentKey(), parts.iv, parts.tag, parts.body, aad)
    },
    /** 明文 -> 可以直接写进 JSON 字段的信封字符串。 */
    encryptText(plain, tag = '') {
      const sealed = aesSeal(currentKey(), Buffer.from(String(plain), 'utf8'), `${aad}:${tag}`)
      return ENVELOPE_PREFIX + pack(sealed.iv, sealed.tag, sealed.body).toString('base64')
    },
    /** 信封字符串 -> 明文；不是信封或解不开就抛。 */
    decryptText(text, tag = '') {
      const value = String(text ?? '')
      if (!value.startsWith(ENVELOPE_PREFIX)) throw new Error('不是本机密钥的信封')
      const parts = unpack(Buffer.from(value.slice(ENVELOPE_PREFIX.length), 'base64'))
      return aesOpen(currentKey(), parts.iv, parts.tag, parts.body, `${aad}:${tag}`).toString('utf8')
    },
    isEnvelope(text) {
      return String(text ?? '').startsWith(ENVELOPE_PREFIX)
    },
    /** 抹掉内存里的密钥（不删盘上的，那是用户数据）。 */
    dispose() {
      disposed = true
      if (key) {
        key.fill(0)
        key = null
      }
    },
  }
}

/** 非 Windows 上确认权限：目录 0700、文件 0600（Windows 靠 ACL，chmod 忽略）。 */
export function tightenPermissions(directory, files = []) {
  if (process.platform === 'win32') return
  try {
    chmodSync(directory, 0o700)
  } catch {
    /* 目录可能不存在 */
  }
  for (const file of files) {
    try {
      chmodSync(file, 0o600)
    } catch {
      /* 文件可能还没建 */
    }
  }
}
