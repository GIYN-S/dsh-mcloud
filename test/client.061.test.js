/**
 * 0.6.0 的源码级验收：把用户这一轮点名的 9 条逐条钉住。
 *
 * 为什么用「读源码 + 结构断言」而不是纯渲染快照：
 *   这一轮大部分是**样式/几何**问题（横线对齐、列宽联动、遮挡），
 *   它们在 DOM 快照里看不出来 —— 得盯住具体的 CSS 值和公式。
 *   真正能跑起来的部分（命令栏、记住状态）在 client.060.behavior.test.js 里。
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const CLIENT_SRC = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const INDEX_SRC = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')

const CSS = CLIENT_SRC.slice(0, CLIENT_SRC.indexOf('function useClientRuntime') > 0
  ? CLIENT_SRC.indexOf('function useClientRuntime')
  : 20000)

// ================================================================
// 第 1 条：上一级按钮改成上箭头
// ================================================================
describe('第二轮 第 1 条：上一级 = 上箭头', () => {
  test('upLevel 画的是纯上箭头（竖线 + 箭头尖），不是拐弯箭头', () => {
    const at = CLIENT_SRC.indexOf("kind === 'upLevel'")
    assert.ok(at > 0, '找不到 upLevel 图标分支')
    const body = CLIENT_SRC.slice(at, at + 500)
    assert.match(body, /M7 12\.2V2\.4/, '没有向上的竖线')
    assert.match(body, /L7 2\.4l4\.1 4\.1|L7 2\.4/, '没有箭头尖')
    // 旧画法（↰ 那种带横杠的）不能再回来
    assert.doesNotMatch(body, /M12 9\.4H4\.6/, '还在画旧的拐弯箭头')
  })
})

// ================================================================
// 第 2 + 9 条：表头两条横线要横贯左右、并且对齐
// ================================================================
describe('第二轮 第 2/9 条：表头横线', () => {
  test('树头和列头用同一个高度变量（横线才对得齐）', () => {
    assert.match(CLIENT_SRC, /--mc-head-h:32px/, '没有定义 --mc-head-h')
    assert.match(
      /\.mc-exTreeHead\{[^}]*height:var\(--mc-head-h\)/.source ? CLIENT_SRC : '',
      /\.mc-exTreeHead\{[^}]*height:var\(--mc-head-h\)/,
      '树头没用 --mc-head-h',
    )
    assert.match(
      CLIENT_SRC,
      /\.mc-exCols\{[^}]*height:var\(--mc-head-h\)/,
      '列头没用 --mc-head-h',
    )
  })

  test('--mc-head-h 定义在共同祖先上（否则左树读不到）', () => {
    const bodyRule = /\.mc-exBody\{[^}]*--mc-head-h/.exec(CLIENT_SRC)
    assert.ok(bodyRule, '--mc-head-h 不在 .mc-exBody 上 —— 左树是兄弟节点，继承不到')
  })

  test('表头上方那条线画在 .mc-exBody 上，横贯左树 + 右列表', () => {
    const m = /\.mc-exBody\{([^}]*)\}/.exec(CLIENT_SRC)
    assert.ok(m, '找不到 .mc-exBody 规则')
    assert.match(m[1], /border-top/, '表头上方没有横线（用户第 9 条）')
  })
})

// ================================================================
// 第 3 条：剪切/粘贴后不用手动刷新
// ================================================================
describe('第二轮 第 3 条：粘贴后立即显示', () => {
  test('pasteClipboard 走乐观更新，不再靠 reload 才看见', () => {
    const at = CLIENT_SRC.indexOf('function pasteClipboard')
    assert.ok(at > 0, '找不到 pasteClipboard')
    const body = CLIENT_SRC.slice(at, at + 9000)
    assert.match(body, /dropMovedFromLocalLists/, '剪切没有本地瞬时摘除')
    assert.match(body, /mergeRowsIntoLocalCache/, '复制没有本地预置')
    assert.match(body, /restorePastedLocally/, '失败没有回滚')
    // 成功后不该再 reload（那会把索引滞后的旧数据拉回来）
    assert.doesNotMatch(
      body,
      /\.then\(function \(\) \{[\s\S]{0,200}return reload\(\)/,
      '粘贴成功后还在 reload —— 会闪、也可能把旧数据拉回来',
    )
  })

  test('乐观预置的目标目录会挡住服务端滞后数据（8 秒窗口）', () => {
    assert.match(CLIENT_SRC, /mergeOptimisticallyMoved|optimisticMovedRef/, '没有乐观合并机制')
  })
})

// ================================================================
// 第 4 条：下载也要有右上角进度卡
// ================================================================
describe('第二轮 第 4 条：下载也有进度卡', () => {
  test('downloadFile 会往 urlItems 里塞进度行（和上传同一张卡）', () => {
    const at = CLIENT_SRC.indexOf('function downloadFile')
    assert.ok(at > 0, '找不到 downloadFile')
    /**
     * 0.6.2 起这张卡不再「起任务就写 100%」，而是把进度行接到宿主任务上
     * （bindUrlItemJob），由轮询灌真实 done/total。所以窗口放宽，并断言新结构：
     * 推进行 + 挂 jobId + 失败时排自动消失。
     */
    const body = CLIENT_SRC.slice(at, at + 3600)
    assert.match(body, /pushUrlItem\(/, '下载没有推进度行')
    assert.match(body, /bindUrlItemJob\(/, '下载的进度行没有接到宿主任务上（进度就只能是假的）')
    assert.match(body, /scheduleUrlItemDrop\(/, '下载失败后没有自动消失')
  })

  test('上传和下载共用同一个进度卡容器', () => {
    assert.match(CLIENT_SRC, /function renderListUploadProgress/, '没有统一的进度卡')
    const at = CLIENT_SRC.indexOf('function renderListUploadProgress')
    // 0.6.0 给这张卡加了「按方向取标题」的分支，函数体比原来长，窗口相应放宽
    const body = CLIENT_SRC.slice(at, at + 1400)
    assert.match(body, /mc-exDropProgress/, '进度卡容器类名变了')
    assert.match(body, /urlItems/, '进度卡没读 urlItems')
  })
})

// ================================================================
// 第 5 条：退出按钮挪到有效期后面
// ================================================================
describe('第二轮 第 5 条：退出在有效期后面', () => {
  test('账号行里 有效期 → 退出 的顺序', () => {
    const at = CLIENT_SRC.indexOf('function renderExTop')
    const body = CLIENT_SRC.slice(at, at + 2200)
    const expiryAt = body.indexOf('mc-exExpiry')
    const logoutAt = body.indexOf('mc-exLogout')
    assert.ok(expiryAt > 0, '账号行里没有有效期')
    assert.ok(logoutAt > 0, '账号行里没有退出按钮')
    assert.ok(logoutAt > expiryAt, '退出按钮不在有效期后面')
  })

  test('退出不再出现在命令栏里', () => {
    const at = CLIENT_SRC.indexOf('function renderExCommandBar')
    const body = CLIENT_SRC.slice(at, at + 3000)
    assert.doesNotMatch(body, /cmd\('logout'/, '退出还在命令栏里')
    assert.doesNotMatch(body, /t\('cmdLogout'\)/, '命令栏还在渲染「退出」')
  })
})

// ================================================================
// 第 6 + 7 条：列宽联动与遮挡（几何）
// ================================================================
describe('第二轮 第 6/7 条：列宽', () => {
  const num = (name) => {
    const m = new RegExp('var ' + name + ' = (\\d+)').exec(CLIENT_SRC)
    assert.ok(m, '找不到常量 ' + name)
    return Number(m[1])
  }

  test('拖右线时 size 与 time 等量反向（左边界钉住）', () => {
    const at = CLIENT_SRC.indexOf('function beginColResize')
    const body = CLIENT_SRC.slice(at, at + 9000)
    assert.ok(/var nextSize = startSize \+ bump/.test(body), '右线没改 size')
    assert.ok(/var nextTime = startTime - bump/.test(body), '右线没反向改 time')
    assert.ok(
      /nextTime = startTime - \(nextSize - startSize\)/.test(body),
      '没有回算 time：两边不严格抵消，左边界仍会漂',
    )
  })

  test('拖左线只改 size、不动 time', () => {
    const at = CLIENT_SRC.indexOf('function beginColResize')
    const body = CLIENT_SRC.slice(at, at + 9000)
    assert.match(body, /var next = startSize - delta/, '左线方向不对')
  })

  test('算上限时把「多选」的宽度也算进去（第 7 条遮挡的真因）', () => {
    assert.match(CLIENT_SRC, /var COL_MULTI_W = 92/, '没有 COL_MULTI_W 常量')
    const at = CLIENT_SRC.indexOf('function beginColResize')
    const body = CLIENT_SRC.slice(at, at + 9000)
    assert.ok(/var fixedW = multiW \+ COL_NAME_MIN/.test(body), '没把多选宽度算进上限')
  })

  test('名称列有硬下限 minmax(120px,1fr)，不会被多选按钮压住', () => {
    const hits = CLIENT_SRC.match(/grid-template-columns:minmax\(120px,1fr\)/g) || []
    assert.ok(hits.length >= 2, '列头和行的网格都该有 120px 下限，实际 ' + hits.length)
    assert.equal(
      (CLIENT_SRC.match(/grid-template-columns:minmax\(0,1fr\)/g) || []).length,
      0,
      '还有 minmax(0,1fr) —— 名称列会被压到 0，按钮压上来就是那块「黑色区域」',
    )
  })

  test('几何跑一遍：任意拖动后名称列都不小于下限', () => {
    const SIZE_MIN = num('COL_SIZE_MIN')
    const TIME_MIN = num('COL_TIME_MIN')
    const NAME_MIN = num('COL_NAME_MIN')
    const MULTI = num('COL_MULTI_W')
    const SIZE_MAX = num('COL_SIZE_MAX')
    const total = 900
    const fixedW = MULTI + NAME_MIN
    const bounds = (s, t) => ({ left: total - MULTI - s - t })

    const drag = (which, s0, t0, delta) => {
      if (which === 'size') {
        let next = s0 - delta
        let maxSize = total - fixedW - t0
        if (maxSize < SIZE_MIN) maxSize = SIZE_MIN
        if (maxSize > SIZE_MAX) maxSize = SIZE_MAX
        next = Math.max(SIZE_MIN, Math.min(maxSize, next))
        return { size: Math.round(next), time: t0 }
      }
      let nextSize = s0 + delta
      let nextTime = t0 - delta
      let maxSize2 = total - fixedW - nextTime
      if (maxSize2 < SIZE_MIN) maxSize2 = SIZE_MIN
      if (maxSize2 > SIZE_MAX) maxSize2 = Math.max(SIZE_MIN, SIZE_MAX)
      nextSize = Math.max(SIZE_MIN, Math.min(maxSize2, nextSize))
      nextTime = t0 - (nextSize - s0)
      if (nextTime < TIME_MIN) {
        nextTime = TIME_MIN
        nextSize = s0 + (t0 - TIME_MIN)
      }
      const maxTime = total - fixedW - nextSize
      if (nextTime > maxTime) {
        nextTime = Math.max(TIME_MIN, maxTime)
        nextSize = s0 + (t0 - nextTime)
      }
      return { size: Math.round(nextSize), time: Math.round(nextTime) }
    }

    for (let d = -600; d <= 600; d += 7) {
      for (const which of ['size', 'time']) {
        const r = drag(which, 84, 132, d)
        assert.ok(
          bounds(r.size, r.time).left >= NAME_MIN,
          `拖 ${which} delta=${d} 把名称列压到了 ${bounds(r.size, r.time).left}px`,
        )
        assert.ok(r.time >= TIME_MIN, `拖 ${which} delta=${d} 把时间列压到了 ${r.time}px`)
        assert.ok(r.size >= SIZE_MIN, `拖 ${which} delta=${d} 把大小列压到了 ${r.size}px`)
      }
    }
  })
})

// ================================================================
// 第 8 条：根文件夹显示名
// ================================================================
describe('第二轮 第 8 条：根显示名 = 中国移动云盘', () => {
  test('字典里有 rootName，中文是「中国移动云盘」', () => {
    assert.match(CLIENT_SRC, /rootName: '中国移动云盘'/, '没有中文 rootName')
    assert.match(CLIENT_SRC, /rootName: 'China Mobile Cloud'/, '没有英文 rootName')
  })

  test('树、面包屑、转移目标都改用 rootName 显示', () => {
    // 找所有「渲染 mc-exTreeName」的地方（排除 CSS 规则本身）
    const renders = [...CLIENT_SRC.matchAll(/className: 'mc-exTreeName'[^)]*?,\s*([^,\n]+)/g)]
    assert.ok(renders.length >= 2, '找不到两处树的节点名渲染，实际：' + renders.length)
    for (const r of renders) {
      assert.match(
        r[1],
        /t\('rootName'\)/,
        '有树节点名没把根换成 rootName：' + r[1].trim(),
      )
    }
    const crumbAt = CLIENT_SRC.indexOf('function renderCrumbs')
    assert.match(CLIENT_SRC.slice(crumbAt, crumbAt + 900), /t\('rootName'\)/, '面包屑的根还叫 /')
    const moveAt = CLIENT_SRC.indexOf('function moveTargetName')
    assert.match(CLIENT_SRC.slice(moveAt, moveAt + 400), /t\('rootName'\)/, '转移目标的根还叫 /')
  })

  test('根节点的 id 仍然是 /（只换显示名，不能改 id）', () => {
    assert.match(CLIENT_SRC, /root: '\/'/, "字典里的 root 丢了")
    assert.match(CLIENT_SRC, /node\.id === '\/' \? t\('rootName'\)/, '判断条件被改坏了')
  })
})
