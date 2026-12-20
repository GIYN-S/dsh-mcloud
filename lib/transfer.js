/**
 * dsh-mcloud — 传输层（纯函数，不碰鉴权也不碰 DSH）
 *
 * 移动云盘的上传是标准的「建任务 → 分片 PUT → complete」三段式，
 * 两个独立实现（OpenList 的 Go 驱动、cloud_driver_sdk 的 Python SDK）流程一致：
 *
 *   1. POST {host}/file/create   带整文件 SHA256 + 全部分片信息
 *        → 命中秒传（exist / rapidUpload）就直接结束
 *        → 否则给回 fileId、uploadId 和前 100 个分片的 uploadUrl
 *   2. PUT 每个 uploadUrl，body 是该分片的原始字节（按 partOffset/partSize 从文件里切）
 *   3. POST {host}/file/complete
 *
 * 这里只负责：算哈希、切分片、把一段字节流式 PUT 上去、边传边报进度。
 */

import { createReadStream, createWriteStream, mkdirSync, renameSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import http from 'node:http'
import https from 'node:https'

export const MB = 1024 * 1024

/** 分片大小：跟 OpenList 一致，>30GB 才放大到 512MB */
export const PART_SIZE_DEFAULT = 100 * MB
export const PART_SIZE_LARGE = 512 * MB
/** 服务端一次最多接受/返回 100 个分片 */
export const PART_BATCH = 100

export const UPLOAD_CONTENT_TYPE = 'application/octet-stream'

/**
 * 分片上传地址的域名白名单（0.6.5 引入，0.6.7 修正）。
 *
 * 分片地址是**139 服务端下发的**。0.6.5 的白名单只写了 `.yun.139.com` 和
 * `.10086.cn`，实测（本地 transfers.json 里 53 条失败记录）服务端下发的真实
 * 分片地址是 EOS 对象存储区域 CDN 的 host：
 *
 *   https://<bucket>.eos-<region>.cmecloud.cn/...
 *     ← 由 POST /file/create 的 data.partInfos[].uploadUrl 下发
 *       （同样地址也会由 POST /file/getUploadUrl 下发）。来源是本地
 *       ~/.dsh-mcloud/transfers.json 的实测失败记录：53 个上传任务（从 522 字节的
 *       .m 脚本到 5.9 MB 的 .pptx）全都卡在同一个 EOS 区域 CDN host 上
 *       （region 段形如 eos-wuxi-3；bucket 前缀是账号相关的存储桶标识，
 *       这里不写完整 host，避免带进仓库）。
 *
 * 所以白名单按**后缀**放宽到：
 *   · `.139.com`       —— 中国移动云盘主域的全部子域（`yun.139.com`、`personal-*`、
 *                         `user-njs`、`share-*`、`m.mcloud.139.com` 等）；
 *   · `.10086.cn`      —— 中国移动体系域名（登录、续期等）；
 *   · `.cmecloud.cn`   —— 移动云文件 CDN（EOS 对象存储），真实分片上传地址。
 *                         实测来源：POST /file/create 的 data.partInfos[].uploadUrl
 *                         （POST /file/getUploadUrl 补取分片地址时同构）；
 *                         本地 transfers.json 里 53 个上传任务——从 522 字节的
 *                         .m 脚本到 5.9 MB 的 .pptx——全部卡在这个 CDN 的
 *                         <bucket>.eos-<region>.cmecloud.cn 上。
 *
 * ⚠️ 匹配规则必须带前导点（或整串相等），否则 `evil139.com` 会被
 * `endsWith('139.com')` 误放行；`139.com.evil.com` 也同理被拒。
 * 协议那道 https 闸才是防明文 / 中间人的关键，这里只负责「host 属于 139」。
 *
 * 如果实测发现 139 还下发其它 CDN 后缀：把实际后缀补进来，并在注释里写明
 * 是哪个接口、什么文件触发的（参考上面 cmecloud 那一条）。
 */
export const UPLOAD_HOST_SUFFIXES = ['.139.com', '.10086.cn', '.cmecloud.cn']

/** host 是不是 139 域名（`yun.139.com` 本身就是白名单里的那个后缀去掉前导点）。 */
export function isAllowedUploadHost(hostname) {
  const host = String(hostname ?? '').trim().toLowerCase()
  if (!host) return false
  return UPLOAD_HOST_SUFFIXES.some((suffix) => host === suffix.slice(1) || host.endsWith(suffix))
}

export function partSizeFor(size) {
  return size > 30 * 1024 * MB ? PART_SIZE_LARGE : PART_SIZE_DEFAULT
}

/** 按文件大小切出 partInfos（就是发给 /file/create 的那个数组） */
export function buildPartInfos(size, partSize) {
  if (size <= 0) {
    // 空文件：给一个 0 长分片，服务端只认任务本身
    return [{ partNumber: 1, partSize: 0, parallelHashCtx: { partOffset: 0 } }]
  }
  const count = Math.ceil(size / partSize)
  const list = []
  for (let index = 0; index < count; index += 1) {
    const offset = index * partSize
    list.push({
      partNumber: index + 1,
      partSize: Math.min(partSize, size - offset),
      parallelHashCtx: { partOffset: offset },
    })
  }
  return list
}

/** 流式算整文件 SHA256，返回小写 hex（大文件也不会吃内存） */
export function sha256File(filePath) {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256')
    const source = createReadStream(filePath)
    source.on('error', rejectHash)
    source.on('data', (chunk) => hash.update(chunk))
    source.on('end', () => resolveHash(hash.digest('hex')))
  })
}

/**
 * 把文件的一段 [start, end]（闭区间）流式 PUT 到分片地址。
 * 刻意不把分片读进内存 —— 分片可能是 512MB。
 */
export function putRange(urlString, filePath, start, end, onBytes, signal, options = {}) {
  return new Promise((resolvePut, rejectPut) => {
    let target
    try {
      target = new URL(urlString)
    } catch {
      rejectPut(new Error(`服务端给的分片地址不合法：${String(urlString).slice(0, 120)}`))
      return
    }
    /**
     * 🔴 只允许 https。http 分片意味着文件内容明文过网，上传 URL 上的鉴权参数
     * 也会跟着明文走；这种地址要么是服务端降级，要么是被中间人换掉了。
     */
    const allowInsecure = options.allowInsecureUploads === true
    if (target.protocol !== 'https:' && !(allowInsecure && target.protocol === 'http:')) {
      rejectPut(
        new Error(
          target.protocol === 'http:'
            ? `分片地址不是 https（已拒绝明文上传）：${String(urlString).slice(0, 120)}`
            : `分片地址协议不支持：${target.protocol}`,
        ),
      )
      return
    }
    if (options.allowAnyUploadHost !== true && !isAllowedUploadHost(target.hostname)) {
      rejectPut(
        new Error(`分片地址不在 139 域名白名单内（已拒绝）：${String(target.hostname).slice(0, 120)}`),
      )
      return
    }

    const length = end - start + 1
    const transport = target.protocol === 'http:' ? http : https
    const request = transport.request(
      {
        method: 'PUT',
        hostname: target.hostname,
        port: target.port || (target.protocol === 'http:' ? 80 : 443),
        path: `${target.pathname}${target.search}`,
        headers: {
          'content-type': UPLOAD_CONTENT_TYPE,
          'content-length': String(length),
          origin: 'https://yun.139.com',
          referer: 'https://yun.139.com/',
        },
        signal,
      },
      (response) => {
        const chunks = []
        response.on('data', (chunk) => chunks.push(chunk))
        response.on('end', () => {
          if (response.statusCode === 200) {
            resolvePut()
            return
          }
          const body = Buffer.concat(chunks).toString('utf8').slice(0, 300)
          rejectPut(new Error(`分片上传失败 HTTP ${response.statusCode}：${body}`))
        })
      },
    )

    request.on('error', rejectPut)

    const source = createReadStream(filePath, { start, end })
    source.on('error', rejectPut)

    const counter = new Transform({
      transform(chunk, _encoding, callback) {
        try {
          onBytes?.(chunk.length)
        } catch {
          /* 进度回调不该影响传输本身 */
        }
        callback(null, chunk)
      },
    })

    source.pipe(counter).pipe(request)
  })
}

/**
 * 把一段 web 响应体流式写进本地文件。
 * 先写 `<path>.part-xxxx` 再原子改名 —— 失败（含取消）时不会留半个文件冒充成品。
 *
 * onTemp（可选）：临时文件的绝对路径一确定就回调一次。
 *
 * 🔴 0.6.3 加它是为了「中止 / 删除」：用户点了删除，宿主必须知道**哪些文件是
 * 这次传输写到一半的**，才能只删这些、绝不碰已经下好的成品。临时文件是在这里
 * 生成的，所以只能由这里告诉外面。
 *
 * 🔴 0.6.3 起「用户中止」和「真失败」对临时文件的处理**故意不同**：
 *   · 用户中止（signal.aborted）→ **保留** `.part-xxxx`，并交给进度卡上的
 *     「删除」按钮去清。用户的心理模型是「中止 = 停下、删除 = 清掉」；
 *     如果中止就顺手删了，那个按钮永远是空的，等于骗人。
 *   · 真失败（网络断、403 等）→ 照旧立刻删掉，别让失败重试攒一堆垃圾。
 */
export async function streamToFile(webBody, localPath, onBytes, signal, onTemp) {
  mkdirSync(dirname(localPath), { recursive: true })
  const temporary = `${localPath}.part-${Math.random().toString(16).slice(2, 10)}`
  try {
    onTemp?.(temporary)
  } catch {
    /* 登记失败不该影响传输本身 */
  }
  const counter = new Transform({
    transform(chunk, _encoding, callback) {
      try {
        onBytes?.(chunk.length)
      } catch {
        /* 进度回调不该影响传输本身 */
      }
      callback(null, chunk)
    },
  })
  try {
    await pipeline(Readable.fromWeb(webBody), counter, createWriteStream(temporary), { signal })
    renameSync(temporary, localPath)
  } catch (error) {
    // 用户中止 → 留着半成品等「删除」按钮；真失败 → 立刻清掉
    if (!signal?.aborted) {
      rmSync(temporary, { force: true })
    }
    throw error
  }
  return localPath
}

/**
 * 把一批「服务端返回的分片地址」对应到我们自己的 partInfos 上依次传完。
 * 顺序按 partNumber 排，这样进度条是单调的。
 */
export async function putParts(partInfos, uploadPartInfos, filePath, onBytes, signal, onPart, options = {}) {
  const list = [...(uploadPartInfos ?? [])].sort(
    (a, b) => Number(a?.partNumber ?? 0) - Number(b?.partNumber ?? 0),
  )
  for (const item of list) {
    const partNumber = Number(item?.partNumber ?? 0)
    const info = partInfos[partNumber - 1]
    if (!info) throw new Error(`服务端返回了越界的分片号 ${partNumber}`)
    if (!item?.uploadUrl) continue
    const size = Number(info.partSize ?? 0)
    if (size <= 0) continue
    const start = Number(info.parallelHashCtx?.partOffset ?? 0)
    await putRange(item.uploadUrl, filePath, start, start + size - 1, onBytes, signal, options)
    onPart?.(partNumber)
  }
}
