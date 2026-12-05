/**
 * 0.6.0 的行为测试。
 *
 * 覆盖这一版用户点名的 8 条里**能自动化**的那些：
 *
 *   1. 底部传输进度条被删掉（不再有 .mc-exTransSummary / .mc-exTransDock）
 *   2. 扫码二维码出在授权卡片里（不再提示「弹出浏览器」）
 *   3. 传输记录弹层里有「打开下载文件所在文件夹」，且在「打开记录文件夹」左边
 *   4. 列宽：拖「大小」右竖线时，时间列宽度**不变**（修复连带移动）
 *   5. 命令栏：新建 / 剪切 / 复制 / 粘贴 / 重命名 / 分享 / 删除 + 授权 退出 记录 刷新
 *   6. 布局：容量条在最下面、「下载到」在有效期右边、地址栏有 ←→↑↻ + 搜索
 *   7. 选中态：中性灰底 + 细边（不再用品牌蓝）
 *   8. 剪贴板：复制 → 换目录 → 粘贴，发 POST /copy 且目标目录正确
 *
 * 跑法：node test/client.060.test.js
 */

import { strict as assert } from 'node:assert'
import { test, describe } from 'node:test'
import { existsSync, readFileSync } from 'node:fs'

const CLIENT_SRC = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const QR_SRC = readFileSync(new URL('../lib/qr-login.js', import.meta.url), 'utf8')
const INDEX_SRC = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')

// ================================================================
// 第 1 条：底部传输进度条删掉
// ================================================================
describe('0.6.0 第 1 条：底部传输进度条删掉', () => {
  test('renderExTransfers 不再画任何进度条 / 摘要', () => {
    const at = CLIENT_SRC.indexOf('function renderExTransfers()')
    assert.ok(at > 0, '找不到 renderExTransfers')
    const body = CLIENT_SRC.slice(at, at + 400)
    assert.match(body, /return null/, 'renderExTransfers 还在画东西（应该直接 return null）')
    assert.ok(!/mc-exTransSummary/.test(body), '还引用了 mc-exTransSummary')
    assert.ok(!/mc-exTransDock/.test(body), '还引用了 mc-exTransDock')
  })

  test('组装处调用的是容量条，不是传输条', () => {
    assert.match(CLIENT_SRC, /renderExQuota\(\)/, '外壳里没有容量条')
    // renderExTransfers 的定义还在（留一段说明），但组装处不该再调它。
    // 注意：注释里会提到这个名字，所以这里按「调用」匹配（后面紧跟括号和可选分号）。
    const calls = (CLIENT_SRC.match(/^\s*renderExTransfers\(\),?\s*$/gm) || []).length
    assert.equal(calls, 0, '组装处还在调 renderExTransfers')
  })
})

// ================================================================
// 第 2 条：二维码出在授权页面里，不弹浏览器
// ================================================================
describe('0.6.0 第 2 条：授权页内嵌二维码', () => {
  test('渲染的是 <img> 二维码，而不是「弹出浏览器」的提示', () => {
    assert.match(CLIENT_SRC, /mc-qrImg/, '没有二维码图片的 class')
    assert.match(CLIENT_SRC, /qrDataUrl/, '没有从 /scan/status 读二维码')
    assert.ok(
      !/会弹出一个浏览器窗口/.test(CLIENT_SRC),
      '文案里还写着「会弹出一个浏览器窗口」',
    )
  })

  test('宿主侧新增了自定义二维码登录模块（不再依赖 CDP 端口）', () => {
    assert.ok(existsSync(new URL('../lib/qr-login.js', import.meta.url)), '没有 lib/qr-login.js')
    assert.match(QR_SRC, /getRsaPublicKey/, '没有取公钥这一步')
    assert.match(QR_SRC, /user\/thirdlogin/, '没有 thirdlogin 轮询')
    assert.match(QR_SRC, /qrcLogin\?sID=/, '二维码内容不是 qrcLogin 深链')
    // 200059541 必须当「等待扫码」，不是错误
    assert.match(QR_SRC, /200059541/, '没有处理 200059541（未找到设备 = 还没人扫）')
    assert.match(QR_SRC, /state: 'waiting'/, '没有 waiting 状态')
  })

  test('/scan/status 会下发 qrDataUrl 和 expiresAt，不下发 skey/sID', () => {
    const at = INDEX_SRC.indexOf('function snapshotScan()')
    const body = INDEX_SRC.slice(at, at + 900)
    assert.match(body, /qrDataUrl/, 'snapshotScan 没有回 qrDataUrl')
    assert.match(body, /expiresAt/, 'snapshotScan 没有回 expiresAt')
    assert.ok(!/skey/.test(body), 'snapshotScan 把 skey 发出去了')
    assert.ok(!/sid\b/.test(body), 'snapshotScan 把 sID 发出去了')
  })
})

// ================================================================
// 第 3 条：传输记录里「打开下载文件所在文件夹」
// ================================================================
describe('0.6.0 第 3 条：打开下载文件所在文件夹', () => {
  test('按钮存在，且在「打开记录文件夹」左边', () => {
    const at = CLIENT_SRC.indexOf("t('historyOpenDownloadFolder')")
    const other = CLIENT_SRC.indexOf("t('historyOpenFolder')", at + 1)
    assert.ok(at > 0, '没有「打开下载文件所在文件夹」按钮')
    assert.ok(other > at, '它没有排在「打开记录文件所在文件夹」前面')
  })

  test('宿主有 /download-folder 路由，且路径不出接口', () => {
    assert.match(INDEX_SRC, /\/download-folder/, '没有 /download-folder 路由')
    const at = INDEX_SRC.indexOf('function revealDownloadFolder')
    const body = INDEX_SRC.slice(at, at + 900)
    assert.match(body, /explorerLocateArgs/, '没有走 explorer 定位')
    assert.ok(!/return \{ ok: true, path/.test(body), '把本机路径回给前端了')
  })
})

// ================================================================
// 拖列宽：被拖的那条线必须自己动（第二轮 第 6 条改写了这条）
// ----------------------------------------------------------------
// 网格是 [名称 1fr][多选 multi][大小 size][时间 time]，从右往左锚定：
//   大小左边界 = 总宽 - multi - size - time
//   大小右边界 = 总宽 - multi - time
//
// 0.6.0 曾把「两条线都只改 size」当成修法，结果：
//   拖右线 → time 没变（右线不动）、size 变了（左线动）
//   → 用户：「我拖的是右线，走的却是左线」。
//
// 正确：拖右线时 size 与 time **等量反向**，一加一减让左边界恒定、右边界跟手。
// ================================================================
describe('第二轮 第 6 条：拖哪条线，哪条线动', () => {
  test('拖右线时 size 与 time 等量反向（左边界钉住）', () => {
    const at = CLIENT_SRC.indexOf('function beginColResize')
    assert.ok(at > 0, '找不到 beginColResize')
    const body = CLIENT_SRC.slice(at, at + 9000)

    assert.match(body, /which === 'size'/, '没有区分拖的是哪条线')
    assert.ok(/var nextSize = startSize \+ bump/.test(body), '右线没有按 delta 改 size')
    assert.ok(/var nextTime = startTime - bump/.test(body), '右线没有按 -delta 反改 time')
    // 关键：time 的最终值必须由「size 实际变了多少」回算，才能严格抵消
    assert.ok(
      /nextTime = startTime - \(nextSize - startSize\)/.test(body),
      '右线没有回算 time —— 两边不严格抵消，左边界还是会漂',
    )
    // 拖左线只改 size、不动 time
    assert.match(
      body,
      /if \(which === 'size'\) \{[\s\S]{0,700}setColSize\(Math\.round\(next\)\)[\s\S]{0,100}return/,
      '左线分支没有「只改 size 然后 return」',
    )
  })

  test('算 size 上限时把「多选」那 92px 也算进去（否则名称列会被压到 0）', () => {
    const at = CLIENT_SRC.indexOf('function beginColResize')
    const body = CLIENT_SRC.slice(at, at + 9000)
    assert.ok(/COL_MULTI_W/.test(body), '没用到 COL_MULTI_W —— 会漏算多选列的宽度')
    assert.ok(
      /var fixedW = multiW \+ COL_NAME_MIN/.test(body),
      '没有把「多选 + 名称最小宽」合成一个固定量',
    )
  })
})

// ================================================================
// 第 6 条：命令栏
// ================================================================
describe('0.6.0 第 6 条：资源管理器式命令栏', () => {
  const required = ['cmdNewFolder', 'cmdCut', 'cmdCopy', 'cmdPaste', 'cmdRename', 'cmdShare', 'cmdDelete']
  test('命令栏里七件事都在', () => {
    for (const key of required) {
      assert.match(CLIENT_SRC, new RegExp(`t\\('${key}'\\)`), `命令栏没渲染 ${key}`)
    }
  })

  test('授权 / 退出 / 传输记录 / 刷新也在这一行', () => {
    for (const key of ['cmdAuth', 'cmdLogout', 'cmdHistory', 'cmdRefresh']) {
      assert.match(CLIENT_SRC, new RegExp(`t\\('${key}'\\)`), `命令栏没渲染 ${key}`)
    }
    assert.match(CLIENT_SRC, /function renderExCommandBar/, '没有 renderExCommandBar')
    // 两条横线：上下各一条 0.5px
    assert.match(CLIENT_SRC, /\.mc-exCmd\{[^}]*border-top:0\.5px solid/, '命令栏没有上横线')
    assert.match(CLIENT_SRC, /\.mc-exCmd\{[^}]*border-bottom:0\.5px solid/, '命令栏没有下横线')
  })

  test('粘贴走 POST /copy；剪切粘贴走 POST /move', () => {
    assert.match(CLIENT_SRC, /api\.copy\(ids, target\)/, '粘贴没有调 api.copy')
    assert.match(CLIENT_SRC, /api\.move\(ids, target\)/, '剪切粘贴没有调 api.move')
    assert.match(INDEX_SRC, /path: `\$\{base\}\/copy`/, '宿主没有 /copy 路由')
    assert.match(INDEX_SRC, /\/file\/batchCopy/, '宿主没有走 /file/batchCopy')
  })

  test('分享弹层有提取码与有效期设置，并显示链接 + 提取码', () => {
    assert.match(CLIENT_SRC, /function renderShareModal/, '没有分享弹层')
    assert.match(CLIENT_SRC, /shareWithPassword/, '没有「需要提取码」开关')
    assert.match(CLIENT_SRC, /shareLongTerm|shareOneDay|shareSevenDays/, '没有有效期选项')
    assert.match(CLIENT_SRC, /copyShareText\(true\)/, '没有「复制链接 + 提取码」')
    assert.match(INDEX_SRC, /path: `\$\{base\}\/share`/, '宿主没有 /share 路由')
    assert.match(INDEX_SRC, /getOutLink/, '宿主没有调 getOutLink')
    assert.match(INDEX_SRC, /commonAccountInfo/, '分享请求漏了 commonAccountInfo（会回 200000401）')
  })
})

// ================================================================
// 第 7 条：布局
// ================================================================
describe('0.6.0 第 7 条：布局重排', () => {
  test('容量条在外壳最后一格（列表之后），不在顶部栏里', () => {
    const top = CLIENT_SRC.slice(CLIENT_SRC.indexOf('function renderExTop()'), CLIENT_SRC.indexOf('function expiresSoon()'))
    assert.ok(!/renderExQuota\(\)/.test(top), '容量条还在 renderExTop 里')
    const shell = CLIENT_SRC.slice(CLIENT_SRC.lastIndexOf("className: 'mc-explorer'"), CLIENT_SRC.lastIndexOf("className: 'mc-explorer'") + 2200)
    const bodyIdx = shell.indexOf('renderExMain()')
    const quotaIdx = shell.indexOf('renderExQuota()')
    assert.ok(bodyIdx > 0 && quotaIdx > bodyIdx, '容量条不在文件列表之后')
  })

  test('「下载到」在有效期右边（同一个账号行里，排在 expires 之后）', () => {
    const at = CLIENT_SRC.indexOf('function renderExTop()')
    const body = CLIENT_SRC.slice(at, at + 2000)
    const expires = body.indexOf("t('expiresShort')")
    const chip = body.indexOf("t('downloadDirShort')")
    assert.ok(expires > 0, '账号行里没有有效期')
    assert.ok(chip > expires, '「下载到」没有排在有效期右边')
    assert.match(body, /mc-exAcctRow/, '账号行不是新布局')
  })

  test('地址栏：← → ↑ ↻ 四个按钮 + 面包屑 + 搜索', () => {
    const at = CLIENT_SRC.indexOf('function renderExTools()')
    const body = CLIENT_SRC.slice(at, at + 4000)
    for (const icon of ['back', 'forward', 'upLevel', 'refresh']) {
      assert.match(body, new RegExp(`renderCmdIcon\\('${icon}'\\)`), `地址栏没有 ${icon} 按钮`)
    }
    assert.match(body, /renderCrumbs\(\)/, '地址栏没有面包屑')
    assert.match(body, /mc-exSearch/, '地址栏没有搜索框')
  })
})

// ================================================================
// 第 8 条：选中样式
// ================================================================
describe('0.6.0 第 8 条：选中样式改成资源管理器那种', () => {
  test('中性灰底 + 1px 细边，不再用品牌蓝、也不再画左竖线', () => {
    const selectLine = (CLIENT_SRC.match(/var SELECT_BG = '([^']+)'/) || [])[1] || ''
    assert.ok(selectLine, '没有 SELECT_BG')
    assert.ok(!/#4f8cff|brand-primary/.test(selectLine), '选中底色还在用品牌蓝：' + selectLine)

    const at = CLIENT_SRC.indexOf('.mc-exRowSelected,.mc-exRowSelected:hover')
    assert.ok(at > 0, '没有选中态样式')
    const rule = CLIENT_SRC.slice(at, at + 300)
    assert.match(rule, /box-shadow:inset 0 0 0 1px/, '选中态没有 1px 细边')
    assert.ok(!/mc-exRowSelected::before/.test(CLIENT_SRC), '还留着那条品牌色左竖线')
  })
})

// ================================================================
// 第 4 条：树显示速度（合并写、缓存优先）
// ================================================================
describe('0.6.0 第 4 条：树状文件显示提速', () => {
  test('探测结论先攒批再写树（不再一个目录一次重渲染）', () => {
    assert.match(CLIENT_SRC, /probePending/, '左树没有合并写')
    assert.match(CLIENT_SRC, /scheduleProbeFlush/, '左树没有合并写的调度')
    assert.match(CLIENT_SRC, /moveProbePending/, '转移树没有合并写')
    assert.match(CLIENT_SRC, /scheduleMoveProbeFlush/, '转移树没有合并写的调度')
  })

  test('缓存里已知的结论同步写进树，不等网络', () => {
    const at = CLIENT_SRC.indexOf('function probeTreeKids')
    const body = CLIENT_SRC.slice(at, at + 1600)
    assert.match(body, /kidProbeCache\[folder\.id\]/, '没有先看缓存')
    assert.match(body, /scheduleProbeFlush\(\)/, '命中缓存后没有立刻写树')
  })
})

// ================================================================
// 版本号 / 文档
// ================================================================
// ================================================================
// 0.6.0 顺带修掉的 var 闭包 bug（拖多个文件 = 全传最后一个）
// ================================================================
// ================================================================
// 0.6.0 顺带修掉的 var 闭包 bug（拖多个文件 = 全传最后一个）
// ================================================================
// ================================================================
// 0.6.0 顺带修掉的 var 闭包 bug（拖多个文件 = 全传最后一个）
// ================================================================
describe('0.6.0 修复：拖多个文件时不能全传最后一个', () => {
  test('文件闭包捕获的是这一轮的 File，不是循环变量', () => {
    const at = CLIENT_SRC.indexOf('function collectDroppedTree')
    assert.ok(at > 0, '找不到 collectDroppedTree')
    // 先把注释剥掉：注释里会引述错误写法，不剥会把说明文字当成代码。
    const body = CLIENT_SRC.slice(at, at + 4200)
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "")
    // 踩过的写法（bug 本身）：var file = item.getAsFile() 之后
    // entries.push({ file: function (cb) { cb(file) } }) —— var 是函数作用域，
    // 所有回调读到的都是最后一个文件。
    assert.ok(
      !/file:\s*function \(cb\) \{ cb\(file\) \}/.test(body),
      '还有 cb(file) 直接引用循环变量 —— 拖 N 个文件会全传最后一个',
    )
    assert.ok(
      !/file:\s*function \(cb\) \{ cb\(one\) \}/.test(body),
      '还有 cb(one) 直接引用循环变量',
    )
    // 必须把这一轮的文件作为参数锁进 IIFE
    assert.ok(/\(function \(thisFile\)/.test(body), '没有 IIFE 锁住每一轮的 file')
    assert.ok(/cb\(thisFile\)/.test(body), '没有用锁住的 thisFile 去回调')
  })
})

// ================================================================
// 新前端 + 旧宿主：这几条新路由撞 404 时要给「重启 DSH」，不是 HTTP 404
// ================================================================
describe('0.6.0 降级：新前端撞到旧宿主', () => {
  test('分享 / 复制撞到 404 会标记能力，并给出可读提示', () => {
    assert.match(CLIENT_SRC, /function noteHostGap/, '没有 noteHostGap')
    assert.match(CLIENT_SRC, /hostCapabilities\.share = false/, '没有降级 share 能力')
    assert.match(CLIENT_SRC, /hostCapabilities\.copy = false/, '没有降级 copy 能力')
    assert.match(CLIENT_SRC, /t\('shareUnsupported'\)/, '没有用上「重启后可用」这句文案')
  })
})

// ================================================================
// 路由不能重名（0.6.0 真踩过：/download-folder 撞了云盘文件夹下载）
// ================================================================
describe('0.6.0 路由唯一性', () => {
  test('没有两条 kind:exact 用同一个 path', async () => {
    const routes = []
    const webServer = { register(r) { routes.push(r); return () => {} } }
    const mod = await import(new URL('../lib/index.js', import.meta.url).href)
    mod.apply({
      tools: { register: () => () => {} },
      logger: { info() {}, warn() {}, error() {} },
      effect(fn) { fn() },
      inject(names, cb) { cb({ webServer, effect(fn) { fn() } }) },
    }, {})

    assert.ok(routes.length > 20, '路由太少：' + routes.length)

    const seen = new Set()
    const dup = []
    for (const route of routes) {
      const key = route.kind + ' ' + route.path
      if (seen.has(key)) dup.push(route.path)
      seen.add(key)
    }
    assert.deepEqual(
      dup,
      [],
      '🔴 这些路由重名了，后注册的会把先注册的整条吃掉：' + JSON.stringify(dup),
    )
  })

  test('「打开下载文件夹」用 reveal-download-folder，不占用 download-folder', () => {
    assert.match(INDEX_SRC, /reveal-download-folder/, '没有 reveal-download-folder 路由')
    assert.match(
      CLIENT_SRC,
      /requestJson\('POST', '\/reveal-download-folder'/,
      '客户端没有调 reveal-download-folder',
    )
    // 「下载整个文件夹」那条老路由必须还在，而且只能有一条
    const exactPaths = (INDEX_SRC.match(/path: `\$\{base\}\/([a-zA-Z-]+)`/g) || [])
      .map((line) => (line.match(/\/([a-zA-Z-]+)`/) || [])[1])
      .filter(Boolean)
    assert.equal(
      exactPaths.filter((p) => p === 'download-folder').length,
      1,
      'download-folder 应该恰好出现一次（给文件夹下载用），实际：' + JSON.stringify(exactPaths),
    )
  })
})

describe('0.6.0 发布元数据', () => {
  /**
   * ⚠️ 这条断言不能把版本号写死成 '0.6.0'。
   *
   * 它原本是「0.6.0 发布时的自查」，但每次发新版都得回来改一次，
   * 而且改的人往往是照着报错去改数字 —— 那就变成了「为了让测试变绿而改测试」。
   *
   * 现在改成断言**与 0.6.0 这个基线一致的结构性质**：
   * 版本号是合法的 semver、不低于 0.6.0、且 files 白名单别丢东西。
   */
  test('package.json 版本合法且无 BOM', () => {
    const bytes = readFileSync(new URL('../package.json', import.meta.url))
    assert.ok(!(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf), 'package.json 带 BOM')
    const pkg = JSON.parse(bytes.toString('utf8'))
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/, '版本号不是合法 semver：' + pkg.version)
    const [major, minor] = pkg.version.split('.').map(Number)
    assert.ok(
      major > 0 || minor >= 6,
      '版本号倒退了（不该低于 0.6.0）：' + pkg.version,
    )
    // 新模块要进 files 白名单，否则 npm 包里没有它
    const files = pkg.files || []
    assert.ok(files.includes('lib'), 'files 里没有 lib（新模块打不进去）')
  })
})
