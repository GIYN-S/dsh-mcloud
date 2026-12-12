/**
 * 0.6.0 的源码级验收：把用户这一轮点名的 7 条逐条钉住。
 *
 * 为什么主要用「读源码 + 结构断言」：
 *   这一轮几乎全是**样式与几何**问题（遮挡、居中、按钮外形、文案方向），
 *   它们在 React 元素树里看不出来 —— 必须盯住具体的 CSS 值、算式和文案键。
 *
 * 但其中三条（第 3 / 4 / 7 条）的根因是**运行时**才暴露的，
 * 所以这里额外加了一组「静态几何换算」：把 CSS 里的常量取出来，
 * 用和 beginColResize 相同的方式算一遍边界，验证怎么拖都不越界。
 *
 * 跑法：node --test test/client.062.test.js
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const CLIENT_SRC = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

/** 取某个函数从定义处到下一个同级 function 为止的函数体。 */
function functionBody(name, max = 12000) {
  const at = CLIENT_SRC.indexOf('function ' + name + '(')
  assert.ok(at > 0, '找不到 function ' + name)
  const rest = CLIENT_SRC.slice(at + 10)
  const next = rest.search(/\n\s{10}function [A-Za-z0-9_]+\(/)
  const body = next < 0 ? rest : rest.slice(0, next)
  return body.slice(0, max)
}

/** 取一条 CSS 规则原文（`{...}` 那段）。 */
function cssRule(cls) {
  const m = new RegExp('\\.' + cls + '\\{[^}]*\\}').exec(CLIENT_SRC)
  return m ? m[0] : ''
}

/** 取某个数字常量的值。 */
function num(name) {
  const m = new RegExp('var ' + name + ' = (\\d+)').exec(CLIENT_SRC)
  assert.ok(m, '找不到常量 ' + name)
  return Number(m[1])
}

// ================================================================
// 第 1 条：上传页签不显示「打开下载文件所在文件夹」
// ================================================================
describe('第三轮 第 1 条：上传页面删掉「打开下载文件所在文件夹」', () => {
  /**
   * ⚠️ 这里不能用 functionBody('renderHistoryModal')：
   *   那个函数一开头就定义了两个嵌套函数（kindIcon / stateText），
   *   按「下一个同级 function」切会立刻截断，切出来是空串。
   *   所以直接在全文里定位按钮，再检查它**前面最近的那个三目条件**。
   */
  const buttonAt = CLIENT_SRC.indexOf("t('historyOpenDownloadFolder')")
  const recordButtonAt = CLIENT_SRC.indexOf("t('historyOpenFolder')")

  test('这个按钮按页签条件渲染（只有 download 才出）', () => {
    assert.ok(buttonAt > 0, '「打开下载文件所在文件夹」整个不见了？它应该只在下载页签里保留')

    /**
     * 按钮必须写在一个 `family === 'download' ? ... : null` 的三目里。
     * 往前取一段，确认最近的 family 判断是 download 而不是别的。
     */
    const before = CLIENT_SRC.slice(Math.max(0, buttonAt - 900), buttonAt)
    const lastDownload = before.lastIndexOf("family === 'download'")
    assert.ok(lastDownload > 0, '按钮没有被 family === \'download\' 包住')
    // 三目必须有 else 分支（否则上传页签会渲染出 false，React 会报错）
    const after = CLIENT_SRC.slice(buttonAt, buttonAt + 400)
    assert.match(after, /:\s*null/, '条件渲染缺 else 分支')
  })

  test('「打开记录文件所在文件夹」仍然两个页签都在', () => {
    assert.ok(recordButtonAt > 0, '记录文件夹按钮被误删了')
    // 它前面紧跟的应当是没被条件包住的那一段（上一段条件渲染以 : null 结束）
    const between = CLIENT_SRC.slice(buttonAt, recordButtonAt)
    assert.match(between, /:\s*null,/, '记录文件夹按钮跟着一起被条件化了')
  })
})

// ================================================================
// 第 2 条：下载时右上角弹窗要显示「下载 / 已下载」
// ================================================================
describe('第三轮 第 2 条：下载禁止借用「上传 / 已上传」文案', () => {
  test('进度行带方向字段，并随更新一起保留', () => {
    const dl = functionBody('downloadFile')
    assert.match(dl, /dir: 'down'/, '下载没有给进度行标记方向')

    /**
     * 0.6.2 起 updateUrlItem 不再逐字段手抄，而是走 URL_ITEM_FIELDS 白名单
     * （字段从 5 个涨到 17 个，手抄一定会漏）。所以这里断言两件事：
     *   · 白名单里必须有 dir / kind；
     *   · updateUrlItem 必须按白名单整表复制，而不是只挑几个。
     */
    const fields = /var URL_ITEM_FIELDS = \[([\s\S]*?)\]/.exec(CLIENT_SRC)
    assert.ok(fields, '找不到 URL_ITEM_FIELDS 白名单')
    for (const field of ['dir', 'kind', 'state', 'percent']) {
      assert.match(fields[1], new RegExp("'" + field + "'"), '白名单里漏了 ' + field)
    }
    const up = functionBody('updateUrlItem')
    assert.match(up, /URL_ITEM_FIELDS/, 'updateUrlItem 没有按白名单复制字段')
    assert.match(up, /entry\[field\]/, 'updateUrlItem 没有把旧值搬过去')
    assert.match(up, /commitUrlItems\(/, 'updateUrlItem 没走统一提交口')
  })

  test('文案按方向二选一，不再是写死的上传', () => {
    // 方向判据收敛成一个函数（0.6.2），renderUrlLines / 标题都只认它
    const isDown = functionBody('urlLineIsDown')
    assert.match(isDown, /entry\.dir === 'down'/, '判据里没有 dir')
    assert.match(isDown, /entry\.kind === 'download'/, '没有按宿主任务的 kind 兜底')

    const lines = functionBody('renderUrlLines')
    assert.match(lines, /urlLineIsDown\(entry\)/, '渲染时没有用统一的方向判据')
    assert.match(lines, /urlDownloadDone/, '没有「已下载」文案')
    assert.match(lines, /urlDownloading/, '没有「下载中」文案')

    // 上传那一路必须还在
    assert.match(lines, /urlUploadDone/, '「已上传」文案被弄丢了')
    assert.match(lines, /urlUploading/, '「上传中」文案被弄丢了')
  })

  test('中英文字典都有这两个新键', () => {
    for (const key of ['urlDownloading', 'urlDownloadDone']) {
      const hits = CLIENT_SRC.match(new RegExp(key + ':', 'g')) || []
      assert.ok(hits.length >= 2, key + ' 只在一本字典里（中文/英文要各有一次）')
    }
  })

  test('卡片标题也按方向走，不再永远写「上传」', () => {
    const body = functionBody('renderListUploadProgress')
    assert.match(body, /downCount/, '卡片没统计下载方向的条目')
    assert.match(body, /phaseDownload/, '下载时标题没有切成「下载中」')
    // 不能只剩一句写死的 t('upload')
    assert.doesNotMatch(
      body,
      /h\('div', \{ className: 'mc-exDropProgressTitle' \}, t\('upload'\)\)/,
      '标题仍然是写死的「上传」',
    )
  })
})

// ================================================================
// 第 3 条：大小右侧竖线往右拖，不能遮住时间
// ================================================================
describe('第三轮 第 3 条：右线拖到头也不能压到时间', () => {
  test('时间列下限大于它自己的自然宽度（93px 文字 + 内边距）', () => {
    const timeMin = num('COL_TIME_MIN')
    /**
     * 实测：「2026-12-01 10:00」在 12px tabular-nums 下是 93.1px；
     * 列内边距 8 + clamp(8,1.2vw,14) 至少 8+8 = 16px。
     * 所以下限必须 >= 109px 才装得下，留点余量取 116。
     */
    assert.ok(
      timeMin >= 110,
      `时间列下限只有 ${timeMin}px —— 装不下 93px 的时间文字，拖到头会把「:00」切掉`,
    )
  })

  test('窄栏没有时间列，拖左线的上限不能减 time', () => {
    const body = functionBody('beginColResize')
    assert.match(body, /effectiveTime/, '没有引入 effectiveTime')
    assert.match(
      body,
      /mainNarrow \? 0 : startTime/,
      '窄栏下仍然把（已经藏起来的）时间列宽度算进上限',
    )
    assert.match(
      body,
      /var maxSize = total - fixedW - effectiveTime/,
      '拖左线的上限没用 effectiveTime',
    )
  })

  test('窄栏里「大小」左线的位置不能按四列算', () => {
    const main = functionBody('renderExMain')
    assert.match(main, /mainNarrow\s*\?\s*'calc\(100% - var\(--mc-col-size\)\)'/, '窄栏下把手位置仍然减了时间列')
  })

  test('几何跑一遍：任意拖动都装得下时间文字', () => {
    const SIZE_MIN = num('COL_SIZE_MIN')
    const SIZE_MAX = num('COL_SIZE_MAX')
    const TIME_MIN = num('COL_TIME_MIN')
    const NAME_MIN = num('COL_NAME_MIN')
    const MULTI = num('COL_MULTI_W')
    const TIME_TEXT = 93.2 // 实测自然宽度
    const TIME_PAD = 16 // 8 左 + 8 右（clamp 的最小值）

    assert.ok(TIME_MIN >= TIME_TEXT + TIME_PAD, '下限本身就装不下时间文字')

    for (const total of [620, 780, 980, 1280]) {
      const fixedW = MULTI + NAME_MIN
      // 拖右线：size 与 time 等量反向，time 夹在 [TIME_MIN, 剩余]
      for (let delta = -600; delta <= 600; delta += 13) {
        let size = SIZE_MAX
        let time = 132 - delta // 从默认值开始推
        time = Math.max(TIME_MIN, Math.min(total - fixedW - SIZE_MIN, time))
        assert.ok(
          time >= TIME_TEXT + TIME_PAD,
          `面板 ${total}px、delta=${delta} 时时间列只剩 ${time}px，装不下文字`,
        )
        assert.ok(size >= SIZE_MIN, '大小列被压穿了')
      }
    }
  })
})

// ================================================================
// 第 4 条：箭头那一行要在上下两条横线之间居中
// ================================================================
describe('第三轮 第 4 条：导航行居中', () => {
  test('地址栏上下内边距对称（原来上 0 下 8，偏心 4px）', () => {
    const addr = cssRule('mc-exAddr')
    assert.ok(addr, '找不到 .mc-exAddr 规则')
    const pad = /padding:\s*([^;}]+)/.exec(addr)
    assert.ok(pad, '.mc-exAddr 没写 padding')
    const parts = pad[1].trim().split(/\s+/)
    // 单向写法 padding:4px X → 上下都是 4px
    const top = parts[0]
    const bottom = parts.length >= 3 ? parts[2] : parts[0]
    assert.equal(top, bottom, `地址栏上内边距 ${top} 和下面 ${bottom} 不对称，按钮会偏心`)
  })

  test('.mc-exTools 的 padding 必须和 .mc-exAddr 一致', () => {
    /**
     * 🔴 这一条是本次真踩到的坑：地址栏那行同时挂着两个类，
     * 改了一个另一个会覆盖 —— 只改 .mc-exAddr 等于没改。
     */
    const addr = cssRule('mc-exAddr')
    const tools = cssRule('mc-exTools')
    assert.ok(tools, '找不到 .mc-exTools 规则')
    const padOf = (rule) => {
      const m = /padding:\s*([^;}]+)/.exec(rule)
      return m ? m[1].trim() : ''
    }
    assert.equal(padOf(tools), padOf(addr), '两个类的 padding 不一致，实际生效的是后者（会偏心）')
  })

  test('矮窗口的媒体查询也保持上下对称', () => {
    const media = CLIENT_SRC.match(/@media \(max-height:520px\)\{[^}]*\}/)
    assert.ok(media, '找不到矮窗口的媒体查询')
    // 不能再有 padding-bottom 这种只改一边的写法
    assert.doesNotMatch(media[0], /\.mc-exTools\{padding-bottom:/, '矮窗口里又只改了下边距，会偏心')
  })
})

// ================================================================
// 第 5 条：容量条稍微小一点
// ================================================================
describe('第三轮 第 5 条：容量条收小', () => {
  test('高度从 26 收到 24（不能又退回 15 那种看不清的细条）', () => {
    const rule = cssRule('mc-exQuotaLine')
    assert.ok(rule, '找不到 .mc-exQuotaLine')
    const h = /height:(\d+)px/.exec(rule)
    assert.ok(h, '容量条没写死高度：' + rule)
    const height = Number(h[1])
    assert.ok(height <= 25, '容量条还是 ' + height + 'px，没变小')
    assert.ok(height >= 20, '容量条只剩 ' + height + 'px —— 太小了，会看不清')
  })

  test('字不跟着缩（0.5.2 特意放大过）', () => {
    const text = cssRule('mc-exQuotaLineText')
    const size = /font-size:(\d+)px/.exec(text || '')
    assert.ok(size && Number(size[1]) >= 12, '容量文字被缩小了，会看不清')
  })
})

// ================================================================
// 第 6 条：退出按钮要有框
// ================================================================
describe('第三轮 第 6 条：退出按钮用框框住', () => {
  test('边框是常驻的，不是 transparent / 只在 hover 出现', () => {
    const rule = cssRule('mc-exLogout')
    assert.ok(rule, '找不到 .mc-exLogout')
    const border = /border:([^;}]+)/.exec(rule)
    assert.ok(border, '退出按钮没有 border')
    assert.doesNotMatch(border[1], /transparent/, '边框还是透明的（等于没有框）：' + border[1])
    assert.match(border[1], /solid/, '边框不是实线')
  })

  test('有淡淡的底色，和旁边的文字区分开', () => {
    const rule = cssRule('mc-exLogout')
    assert.doesNotMatch(rule, /background:transparent/, '还是纯透明背景，看不出是个按钮')
    assert.match(rule, /background:/, '没有背景色')
  })

  test('hover 时变危险色（破坏性操作要有警示）', () => {
    const hover = CLIENT_SRC.match(/\.mc-exLogout:hover[^{]*\{[^}]*\}/)
    assert.ok(hover, '没有 hover 规则')
    assert.match(hover[0], /DANGER/, 'hover 没有变危险色')
  })
})

// ================================================================
// 第 7 条：多选下面那块空的遮挡区
// ================================================================
describe('第三轮 第 7 条：多选列按状态收放，不再白占一大块', () => {
  test('没开多选时用更窄的宽度常量', () => {
    const idle = num('COL_MULTI_W_IDLE')
    const full = num('COL_MULTI_W')
    assert.ok(idle < full, `没开多选时的宽度 ${idle} 没有比开着的 ${full} 更窄`)
    // 按钮实测 51.5px + 右内边距 6px ≈ 58，低于 54 会把按钮挤变形
    assert.ok(idle >= 54, '收得太狠了（' + idle + 'px），多选按钮会被挤变形')
  })

  test('--mc-multi-w 按 multiSelectMode 切换', () => {
    const main = functionBody('renderExMain')
    assert.match(
      main,
      /'--mc-multi-w':\s*\(multiSelectMode \? COL_MULTI_W : COL_MULTI_W_IDLE\)/,
      '--mc-multi-w 没有按多选状态切换',
    )
  })

  test('CSS 兜底值同步收窄（否则首帧会闪一下宽列）', () => {
    assert.match(CLIENT_SRC, /\.mc-exMain\{--mc-multi-w:58px\}/, 'CSS 兜底值还是 92px')
    const hits = CLIENT_SRC.match(/var\(--mc-multi-w,\s*(\d+)px\)/g) || []
    assert.ok(hits.length >= 2, '网格模板里没找到 --mc-multi-w 的兜底值')
    for (const h of hits) {
      const v = Number(/(\d+)px/.exec(h)[1])
      assert.ok(v <= 60, '网格模板的兜底值还是 ' + v + 'px，与收窄后的常量不一致')
    }
  })

  test('算拖动上限时用的是当前生效的多选宽度', () => {
    const body = functionBody('beginColResize')
    assert.match(
      body,
      /multiSelectMode \? COL_MULTI_W : COL_MULTI_W_IDLE/,
      '上限计算固定用了 92px —— 没开多选时会白少算 34px',
    )
  })

  test('几何跑一遍：怎么拖名称列都不小于下限', () => {
    const NAME_MIN = num('COL_NAME_MIN')
    const SIZE_MIN = num('COL_SIZE_MIN')
    const SIZE_MAX = num('COL_SIZE_MAX')
    const MULTI = num('COL_MULTI_W_IDLE')

    for (const total of [460, 620, 780, 980, 1280]) {
      const fixedW = MULTI + NAME_MIN
      for (let delta = -700; delta <= 700; delta += 11) {
        // 窄栏（没有时间列）
        let size = 84 - delta
        let maxSize = total - fixedW
        if (maxSize < SIZE_MIN) maxSize = SIZE_MIN
        if (maxSize > SIZE_MAX) maxSize = SIZE_MAX
        size = Math.max(SIZE_MIN, Math.min(maxSize, size))
        const nameW = total - MULTI - size
        assert.ok(
          nameW >= NAME_MIN - 0.001,
          `面板 ${total}px、delta=${delta} 时名称列只剩 ${nameW}px（下限 ${NAME_MIN}）`,
        )
      }
    }
  })
})

// ================================================================
// 第 8 条：删掉左树标题行的「新建文件夹」按钮
// ================================================================
describe('0.6.0 第 8 条：左树标题行不再有新建按钮', () => {
  test('树头只剩「文件夹」三个字，没有 mc-exTreeAdd', () => {
    assert.equal(
      CLIENT_SRC.indexOf("className: 'mc-exTreeAdd'"),
      -1,
      '左树的「新建文件夹」按钮又回来了',
    )
    assert.equal(cssRule('mc-exTreeAdd'), '', 'mc-exTreeAdd 样式还在（死样式）')
  })

  test('新建入口没有断：命令栏和右键菜单都还在', () => {
    // 命令栏的主入口
    const cmd = functionBody('renderExCommandBar')
    assert.match(cmd, /cmd\('new'/, '命令栏的「新建文件夹」不见了 —— 新建入口断了')
    assert.match(cmd, /setFolderOpen\(true\)/, '命令栏新建没有接上开输入框的逻辑')

    // 右键菜单入口
    assert.match(
      CLIENT_SRC,
      /t\('menuNewFolder'\)[\s\S]{0,200}setFolderOpen\(true\)/,
      '右键菜单里的「新建文件夹」不见了',
    )
  })
})

// ================================================================
// 顺带：第三轮 修掉的 var 提升 bug（第 3/7 条的真根因）
// ================================================================
describe('0.6.0 修复：authorized 的 var 提升', () => {  test('authorized 必须在使用它的 hook 之前赋值', () => {
    const declAt = CLIENT_SRC.indexOf('var authorized = !!(status && status.authorized)')
    assert.ok(declAt > 0, '找不到 authorized 的声明')

    // 所有依赖它的 effect 位置
    const uses = ['}, [authorized])', '}, [authorized, items, nextCursor])', 'if (!authorized) return']
    for (const u of uses) {
      const at = CLIENT_SRC.indexOf(u)
      if (at < 0) continue
      assert.ok(
        declAt < at,
        `authorized 在 "${u}" 之后才赋值 —— var 提升会让依赖数组永远拿到 undefined，effect 再也不重跑`,
      )
    }
  })

  test('不能有第二处 `var authorized =` 把它盖回去', () => {
    /**
     * 只数**真正的代码行**，注释里提到 `var authorized = ...` 不算
     * （那段注释正是在解释这个坑，必须允许它出现）。
     */
    const codeLines = CLIENT_SRC.split('\n').filter((line) => {
      const t = line.trim()
      if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return false
      return /var authorized = \!\!\(/.test(line)
    })
    assert.equal(codeLines.length, 1, '又写了一次 var authorized —— 会盖掉提前的那次赋值')
  })
})
