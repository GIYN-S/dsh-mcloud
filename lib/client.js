/**
 * dsh-mcloud — Client half.
 *
 * 会话窗口顶部 View 标签条里的一个新标签「移动云盘」，选中后是一整条面板：
 *   1. 授权：粘贴 yun.139.com 的 Authorization（Basic 后面的部分）；ud_id 可选
 *   2. 状态：账号、授权有效期、容量进度条、剩余空间
 *   3. 文件：面包屑浏览、新建文件夹、重命名、删除、下载直链
 *
 * 只走 Host 的 /api/dsh-mcloud/* 路由；自己既不去读 Cookie，也不去碰磁盘。
 * Host 契约见插件 README：status / auth / auth/clear / list / mkdir / mkdir-path / rename /
 * move / remove / link / upload-body，所有 POST 都带 x-dsh-mcloud: 1。
 *
 * 之后又长出来三块（一样只走 Host）：
 *   4. 右键菜单：行上右键 → 打开 / 下载 / 重命名 / 删除；列表空白处右键 → 新建 / 刷新 / 上传
 *   5. 下载：下载目录（localStorage 持久化，默认用 status.defaultDownloadDir）、
 *      「下载到本地」（POST /download）、「下载整个文件夹」（POST /download-folder）
 *   6. 上传（POST /upload）与传输面板（GET /transfers 轮询 + POST /transfer/cancel）——
 *      Host 的这三个 POST 立刻回 jobId，成败要等任务自己变成 state:'error'，别把它吞掉。
 *   7. 选文件用**浏览器自己的** <input type="file"> —— 不再让 Host spawn 系统对话框
 *      （那条路在 DSH 宿主里起不来，还抢焦点 / 卡 z-order）：
 *      「上传文件」→ multiple 多选，选完逐个 XMLHttpRequest POST /upload-body 上传；
 *      「上传文件夹」→ webkitdirectory 选择，先按 webkitRelativePath 逐层
 *      POST /mkdir-path 把远端目录建出来，再把每个文件塞进它自己那一层；
 *      拖拽区也复用同一条 /upload-body（原始字节），这样浏览器才拿得到
 *      「浏览器→Host」这一段的上行进度（fetch 拿不到）。
 *      取消文件对话框时浏览器不发任何事件，靠 window 的 focus 兜底恢复按钮。
 */
if (typeof window !== 'undefined' && window.__ModuleLoader__ && typeof window.__ModuleLoader__.load === 'function') {
  window.__ModuleLoader__.load({
    id: 'dsh-mcloud',
    factory: function (require) {
      var React = require('react')
      var h = React.createElement
      /** 有 useLayoutEffect 就用它量菜单尺寸（免得菜单先闪一下再翻边）。 */
      var useLayout = typeof React.useLayoutEffect === 'function' ? React.useLayoutEffect : React.useEffect

      var NS = 'dsh-mcloud'
      var BASE = '/api/dsh-mcloud'
      /**
       * 🔴 0.6.5 问题 1：每个请求都要带的令牌头。
       *
       * 宿主启动时生成随机令牌，经 index.html 注入成
       * `globalThis.__DSH_MCLOUD_HTTP_TOKEN__`。前端所有请求（含 XHR 上传）
       * 都带 `x-dsh-mcloud-token`；宿主那边用定长比较校验。
       *
       * ⚠️ 读不到时**不能瞎发**：宁可让请求 401（宿主会明确说明），
       * 也不要把令牌塞进 URL / localStorage / 日志里"找回来"。
       */
      var HTTP_TOKEN_HEADER = 'x-dsh-mcloud-token'
      var HTTP_TOKEN_GLOBAL = '__DSH_MCLOUD_HTTP_TOKEN__'

      function readHttpToken() {
        try {
          var raw = typeof globalThis !== 'undefined' ? globalThis[HTTP_TOKEN_GLOBAL] : undefined
          return typeof raw === 'string' ? raw : ''
        } catch (failure) {
          return ''
        }
      }

      /** 令牌缺失时给出可执行的提示，而不是一句 HTTP 401。 */
      function tokenMissingMessage() {
        return '读不到插件的请求令牌（页面可能是旧缓存）。刷新页面；还不行就重启 DeepSeek Harness。'
      }

      /**
       * 0.6.7：本地有令牌、但宿主回 401 时的提示。
       *
       * 宿主每次启动都会重新生成插件令牌（0.6.5）。DSH 重启后，已经打开的旧页面
       * 手里还是上一轮的全局令牌，之后所有请求都会被宿主 401 —— 界面以前只会
       * 显示「unauthorized」，用户不知道刷新一下页面就能好。
       * 所以只要「本地读得到令牌」且「响应是 401」，就明确告诉用户刷新页面。
       */
      function tokenRotatedMessage() {
        return '插件令牌已更新（宿主可能重启过），请刷新页面后重试。'
      }

      /** 判断一个失败是不是「插件令牌」这一层的问题（而不是云盘授权）。 */
      function isPluginTokenFailure(status, serverMessage) {
        if (Number(status) === 401) return true
        var text = serverMessage === null || serverMessage === undefined ? '' : String(serverMessage)
        return /PLUGIN_TOKEN_ROTATED|插件令牌已更新|unauthorized: missing or invalid plugin token/i.test(text)
      }

      /**
       * 复制粘贴的**占位行 id 前缀**（0.6.1 问题 1）。
       *
       * 复制时服务端（batchCopy）会生成新 id，客户端在结果回来之前只能先画一行。
       * 0.6.0 拿源文件的 id 当预置行的 id，于是那 8 秒里对这一行做重命名 / 删除 /
       * 移动 / 分享，动的都是**原文件**。现在改用这个前缀的占位 id：
       *   · 占位行不可操作（见 isPendingRowId 和各操作入口的守卫）；
       *   · 服务端 Succeed 后用真实副本行替换它。
       */
      var COPY_PENDING_PREFIX = 'copy-pending-'
      /** 复制任务状态轮询间隔（宿主最多等 15 秒，之后由前端接着问）。 */
      var COPY_STATUS_INTERVAL_MS = 3000
      /** 复制成功后在等「服务端列表出现副本行」时的慢轮询间隔（索引滞后用）。 */
      var COPY_SYNC_INTERVAL_MS = 3000
      /** 复制成功后最多轮询多少轮等索引（前 4 轮 800ms，之后 3 秒 → 约 1 分钟）。 */
      var COPY_SYNC_MAX_ROUNDS = 24

      /** 占位 id 的生成器：只求本次会话内唯一，不参与任何服务端请求。 */
      var copyPendingSeq = 0
      function nextCopyPendingId() {
        copyPendingSeq += 1
        return (
          Date.now().toString(36) +
          '-' +
          copyPendingSeq.toString(36) +
          '-' +
          Math.random().toString(36).slice(2, 8)
        )
      }

      /** 这个 id 是不是「复制中」的占位行（不能对它发任何写请求）。 */
      function isPendingRowId(id) {
        return String(id || '').indexOf(COPY_PENDING_PREFIX) === 0
      }

      // ---------------------------------------------------------------- 日志
      function logWarn(scope, failure) {
        if (typeof console === 'undefined' || typeof console.warn !== 'function') return
        console.warn('[dsh-mcloud] ' + scope, failure)
      }
      function logError(scope, failure) {
        if (typeof console === 'undefined' || typeof console.error !== 'function') return
        console.error('[dsh-mcloud] ' + scope, failure)
      }

      // ---------------------------------------------------------------- 文案
      var ZH = {
        nav: '移动云盘',
        title: '移动云盘',
        subtitle: '中国移动云盘（139）的文件浏览与授权',
        refresh: '刷新',
        refreshFailed: '读取状态失败：{detail}',
        account: '账号',
        expires: '授权有效期',
        expiresShort: '有效期：',
        expired: '已过期',
        quota: '容量',
        used: '已用',
        free: '剩余空间',
        total: '总容量',
        unauthorized: '还没有授权',
        notAuthorized: '还没有登录，请先登录。',
        authorization: '授权',
        quotaUnavailable: '容量：暂时不可用',
        save: '保存并验证',
        saving: '验证中…',
        authOk: '授权成功',
        // 登录页：账号密码 / 手动授权 两个标签
        loginTitle: '登录移动云盘',
        tabLogin: '账号密码登录',
        tabScan: '扫码登录',
        scanIntro: '点「生成二维码」，用手机上的「中国移动云盘」App 扫一扫并确认，二维码就出在下面，不会再弹浏览器。',
        scanStart: '生成二维码',
        scanRetry: '重新生成二维码',
        scanLaunching: '正在生成二维码…',
        scanWaiting: '请用中国移动云盘 App 扫码',
        scanDone: '登录成功',
        scanCancelled: '已取消',
        scanFailed: '扫码登录失败',
        scanDoneHint: '登录成功！凭据已保存，之后会自动续期，不需要反复扫码。',
        scanBrowserHint: '手机 App →「我的」→ 右上角扫一扫。',
        scanQrAlt: '登录二维码',
        scanExpiresIn: '二维码还剩 {seconds} 秒',
        scanExpiredHint: '二维码已过期，点下面的按钮重新生成。',
        scanRefreshQr: '换一张二维码',
        scanNoImage: '二维码生成失败（宿主里缺少二维码组件），请改用账号密码登录，或重启 DSH 后再试。',
        scanSecurityNote: '扫码登录不经过密码，插件只读取登录后的凭据；凭据加密保存在本机。',
        loginAccount: '手机号 / 邮箱',
        loginAccountPlaceholder: '输入手机号或邮箱',
        loginPassword: '密码',
        loginPasswordPlaceholder: '输入密码',
        rememberPassword: '记住密码',
        rememberPasswordHint: '勾选后密码会加密保存在本机；不勾选则只在登录时使用一次',
        loginSubmit: '登录',
        loginBusy: '登录中…',
        loginOk: '登录成功',
        loginSavedHint: '已保存密码，可直接登录',
        showPassword: '显示密码',
        hidePassword: '隐藏密码',
        loginSecurityNote: '仅用于换取访问令牌；密码不会发送到除运营商外的任何地方',
        loginEmpty: '请输入手机号/邮箱和密码',
        reauthorize: '重新授权',
        reauthorizeShort: '登录授权',
        clearAuth: '清除授权',
        clearAuthShort: '退出',
        clearConfirm: '退出登录并清除本机保存的凭据？之后需要重新登录。',
        root: '/',
        // 第二轮 第 8 条：根的**显示名**（id 仍然是 '/'，别拿它当路径用）
        rootName: '中国移动云盘',
        up: '返回上级',
        newFolder: '新建文件夹',
        folderName: '文件夹名称',
        create: '创建',
        cancel: '取消',
        rename: '重命名',
        renamePrompt: '输入新名称',
        renameHint: '给「{name}」换个名字',
        renameEmpty: '新名字不能为空',
        renameDone: '已重命名为「{name}」',
        renameFailed: '重命名失败，原因见上方提示',
        remove: '删除',
        removeConfirm: '确定删除「{name}」？此操作不可恢复。',
        downloadLink: '下载直链',
        more: '加载更多',
        loading: '加载中…',
        empty: '这个文件夹是空的',
        listFailed: '读取目录失败：{detail}',
        actFailed: '操作失败：{detail}',
        moveFailed: '转移失败（已把文件放回原位）：{detail}',
        openFailed: '打开直链失败：{detail}',
        host: '主机',
        credentialFileName: '凭证文件',
        footerHint: '所有请求都经由 Host 的 /api/dsh-mcloud 转发。',
        error: '出错了',
        // 右键菜单
        menuOpen: '打开',
        menuDownloadFolder: '下载整个文件夹',
        menuDownloadLocal: '下载到本地',
        menuDownloadLink: '打开下载直链',
        menuCopyLink: '复制下载直链',
        menuRename: '重命名',
        menuRemove: '删除',
        menuNewFolder: '新建文件夹',
        menuRefresh: '刷新',
        menuUpload: '上传',
        menuUploadFile: '上传文件',
        menuUploadFolder: '上传文件夹',
        menuMove: '转移到…',
        menuMultiMove: '转移选中的 {count} 项…',
        menuMultiRemove: '删除选中的 {count} 项',
        multiRemoveConfirm: '确定删除选中的 {count} 项？此操作不可恢复。',
        multiRemoveDone: '已删除 {count} 项',
        // 0.6.5 问题 7：删除失败要明确告诉用户"文件还在"，不能假消失
        removeFailedRestored: '删除失败，文件已恢复显示：{detail}',
        moveMultiSource: '把选中的 {count} 项转移到：',
        moveHereMulti: '转移 {count} 项到「{name}」',
        moveDoubleClickHint: '单击选中，双击进入文件夹；点上面的路径可以直接回到任意一级。',
        moveTreeHint: '单击选中目标文件夹，双击展开/收起；展开过的层级会一直留在上面。',
        menuCopyPath: '复制路径',
        pathCopied: '已复制：{path}',
        copyFailed: '复制失败，路径是：{path}',
        moveTitle: '转移文件',
        moveSource: '把「{name}」转移到：',
        moveHere: '转移到「{name}」',
        moveNoFolders: '这个文件夹里没有子文件夹',
        moveSelf: '不能转移到自己所在的位置',
        moveInside: '不能转移到自己里面',
        menuTypePath: '直接填路径',
        // 下载目录 / 上传
        downloadDir: '下载目录',
        downloadDirShort: '下载到',
        downloadDirHint: '「下载到本地」的文件会存到这个目录；路径是运行 DSH 那台机器上的路径。',
        downloadDirSaved: '下载目录已保存',
        chooseDir: '选择目录',
        resetDefault: '恢复默认',
        save: '保存',

        // ===== 0.3.0 资源管理器 =====
        folders: '文件夹',
        currentPath: '当前路径：',
        newFolderInTree: '在这个文件夹里新建子文件夹',
        selectedCount: '已选 {count} 项',
        multiBtn: '多选',
        multiEnter: '进入多选模式',
        multiExit: '退出多选模式',
        selectRow: '选中这一项（可多选）',
        selectAll: '全选当前列表',
        clearSelection: '取消选择',
        treeResizeHint: '拖动调整宽度（双击恢复默认）',
        expand: '展开',
        collapse: '收起',
        toggleTree: '显示/隐藏文件夹树',
        colName: '名称',
        colSize: '大小',
        colModified: '修改时间',
        colResizeHint: '拖动调整列宽（双击恢复默认）',
        search: '搜索',
        searchPlaceholder: '搜索文件…',
        searchClear: '清空搜索',
        searching: '正在搜索…',
        searchIn: '在 {path} 及其子目录中搜索',
        searchNoResult: '没有找到匹配的文件',
        searchCount: '找到 {count} 项',
        searchTruncated: '找到 {count} 项（结果过多，已截断）',
        searchExit: '退出搜索',
        feedMoreHint: '继续向下滚动加载更多',

        // 历史传输记录
        history: '传输记录',
        historyShort: '记录',
        historyTitle: '传输记录',
        historyClear: '清空记录',
        historyClearConfirm: '清空全部传输记录？\n\n只删除记录列表，网盘和本地文件都不会受影响。正在传输的任务会保留。',
        historyCleared: '已清空 {count} 条记录',
        historyActive: '进行中',
        historyDone: '已完成',
        historyFailed: '失败',
        historyCancelled: '已取消',
        historyEmpty: '还没有传输记录。上传或下载一个文件就会出现在这里。',
        historyReveal: '定位',
        historyRevealDown: '在资源管理器里定位到这个文件',
        historyRevealUp: '跳转到它在网盘里的位置',
        historyRevealMoving: '定位中…',
        historyRevealMoved: '无法定位：这个文件已经被移动或删除了',
        historyRevealRemoteMoved: '无法定位：它已经不在网盘里的那个位置了',
        historyTabUpload: '上传',
        historyTabDownload: '下载',
        historyCount: '共 {count} 条',
        historyLoadMore: '加载更多',
        historyLoadMoreBusy: '加载中…',
        historyOpenFolder: '打开记录文件所在文件夹',
        historyOpenFolderHint: '传输记录保存在本机，永不自动删除',
        // 0.6.0 第 3 条：在「记录文件所在文件夹」左边再放一个「下载文件所在文件夹」
        historyOpenDownloadFolder: '打开下载文件所在文件夹',
        historyOpenDownloadFolderHint: '打开当前下载目录（下载好的文件都在这里）',
        openDownloadFolderDone: '已打开下载目录',
        openDownloadFolderFailed: '打开下载目录失败：{detail}',
        // 0.4.7：删除的是**记录**，不是文件
        historyClearTab: '一键删除{family}记录',
        historyClearTabConfirm: '删除全部 {count} 条{family}传输记录？\n\n⚠️ 只删记录，网盘里的文件和本机下载好的文件都不会被删除。\n正在传输中的任务会保留。',
        historyClearTabDone: '已删除 {count} 条{family}记录',
        historyClearTabNone: '没有可删除的{family}记录',
        historyRemoveOne: '删除这条记录',
        historyRemoveOneConfirm: '删除「{name}」这条传输记录？\n\n⚠️ 只删记录，文件不会被删除。',
        historyRemoveOneDone: '已删除这条记录',
        historyRemoveRunning: '这个任务还在传输中，先取消再删记录',
        historyFamilyUpload: '上传',
        historyFamilyDownload: '下载',
        historyOpenFolderUnsupported: '当前运行的宿主还是旧版本，重启 DeepSeek Harness 后这个功能才可用。',
        historyPersisted: '记录已保存在本机',
        revealUploadDone: '已切换到「{path}」',
        revealUploadHere: '当前就在这个目录：{path}',
        revealUnavailable: '这条记录没有可定位的位置',
        jobDone: '已完成',
        jobFailed: '失败',
        jobCancelled: '已取消',
        jobQueued: '排队中',
        jobScanning: '扫描目录',
        jobRunning: '传输中',
        close: '关闭',
        transfersMore: '还有 {count} 项',
        transfersDone: '已完成 {count} 个传输任务',
        transfersFailed: '{count} 个任务失败',
        uploadBatchProgress: '正在上传 · {done}/{count} 个文件 · {percent}%',
        uploadBatchDone: '{count} 个文件上传完成',
        uploadBatchFailed: '{count} 个文件失败（共 {total} 个）',
        upload: '上传',
        uploadPath: '本机文件绝对路径，例如 D:\\tmp\\a.zip',
        uploadPathHint: '这个路径指向运行 DSH 的那台机器，不是浏览器所在的机器。',
        uploadToCurrent: '上传到当前目录',
        // 选择本机文件 / 拖拽上传
        pickFile: '选择文件…',
        pickFolder: '选择文件夹…',
        pickWaiting: '等待选择…',
        pickCancelled: '已取消选择',
        pickHint: '会弹出系统文件对话框；上传直接从磁盘读取，大文件不会先复制一份。',
        uploadFolderStarted: '正在上传文件夹：{name}',
        uploadFolderDone: '文件夹上传完成：{name}（{count} 个文件）',
        uploadFolderFailed: '文件夹上传失败：{detail}',
        noFilesSelected: '没有选择任何文件',
        dropZone: '把文件拖到这里上传',
        dropActive: '松开鼠标即上传',
        dropHint: '拖进来的文件会传到当前打开的这个目录。',
        dropFolderHint: '文件夹请点上面的「选择文件夹…」',
        // 右侧文件区整体就是投放区：拖到「文件名那一条竖线右边、容量条下面」即可上传
        listDropHere: '松开鼠标 → 上传到当前目录',
        listDropHint: '拖到这一块的任何位置都行（名称 / 大小 / 时间列、空白处都可以）。',
        listDropFolder: '拖进来的是文件夹，请用「上传文件夹…」',
        listDropFolderQueued: '正在上传文件夹里的 {count} 个文件到「{path}」（会按原来的层级建好目录）',
        listDropFolderEmpty: '这个文件夹里没有可上传的文件（空目录或读不到内容）。',
        orTypePath: '或直接填路径',
        // ===== 0.6.0 资源管理器式命令栏 =====
        cmdCut: '剪切',
        cmdCopy: '复制',
        cmdPaste: '粘贴',
        cmdRename: '重命名',
        cmdShare: '分享',
        cmdDelete: '删除',
        cmdCutHint: '剪切（Ctrl+X）',
        cmdCopyHint: '复制（Ctrl+C）',
        cmdPasteHint: '粘贴到当前目录（Ctrl+V）',
        cmdRenameHint: '重命名选中的项（F2）',
        cmdShareHint: '创建分享链接',
        cmdDeleteHint: '删除选中的项（Delete）',
        cmdNewFolder: '新建文件夹',
        cmdAuth: '登录授权',
        cmdLogout: '退出',
        cmdHistory: '传输记录',
        cmdRefresh: '刷新',
        clipboardEmpty: '剪贴板是空的：先选中文件/文件夹，再点「复制」或「剪切」',
        clipboardCut: '已剪切 {count} 项，去目标文件夹点「粘贴」',
        clipboardCopy: '已复制 {count} 项，去目标文件夹点「粘贴」',
        pasteBusy: '正在粘贴…',
        pasteDone: '已粘贴 {count} 项',
        pasteCutDone: '已移动 {count} 项',
        pasteFailed: '粘贴失败：{detail}',
        pasteSameDir: '已经在目标文件夹里了，先换个目录再粘贴',
        // 0.6.1 问题 1：复制预置行的占位 id
        copyPending: '正在复制…（完成前不能对它操作）',
        copyPendingTag: '复制中',
        copySyncing: '复制完成，正在等服务端列表刷新（还不能对它操作）',
        copySyncingTag: '同步中',
        copyPendingBlocked: '这一项还在复制中，等复制完成再操作（通常几秒）',
        // 0.6.1 问题 2：超过 15 秒还没复制完
        pasteStillRunning: '仍在复制中，完成后会自动刷新列表；也可以稍后手动刷新',
        pasteStillRunningLong: '仍在复制中（大文件夹可能要好几分钟）。已转到后台，失败会在这里报错。',
        copyTaskFailed: '复制失败：{detail}',
        needSelection: '先选中一个文件或文件夹',
        needOneSelection: '这个操作一次只能对一个文件/文件夹用',
        cutPendingNote: '剪贴板里还有 {count} 项（剪切），粘贴后会从原位置移走',
        // 分享
        shareTitle: '分享',
        shareSubtitle: '给「{name}」创建一条分享链接',
        shareCreate: '创建分享链接',
        shareBusy: '创建中…',
        shareWithPassword: '需要提取码',
        shareValidFor: '有效期',
        shareLongTerm: '长期有效',
        shareOneDay: '1 天',
        shareSevenDays: '7 天',
        shareLink: '分享链接',
        shareExtractCode: '提取码',
        shareNoPassword: '无（公开链接）',
        shareCopyLink: '复制链接',
        shareCopyAll: '复制链接 + 提取码',
        shareCopied: '已复制',
        shareCreateFailed: '创建分享失败：{detail}',
        shareUnsupported: '当前宿主还是旧版本，重启 DeepSeek Harness 后分享功能才可用。',
        /**
         * 0.6.5 问题 8：插件内也能列 / 取消分享了，所以这句改成「就地操作」的说明。
         */
        shareCancelHint: '这条分享现在可以在「我的分享」里查看和取消，不必再去网页端。',
        // 0.6.5 问题 8：我的分享（列表 + 取消）
        shareMine: '我的分享',
        shareListTitle: '我的分享',
        shareListEmpty: '还没有创建过分享链接。',
        shareListEmptyIncoming: '还没有收到别人分享给你的内容。',
        shareListMore: '加载更多（已显示 {shown} / 共 {total}）',
        shareListMoreBusy: '正在加载更多…',
        shareListTotal: '共 {total} 条',
        shareCopyFailed: '复制失败：{detail}',
        shareCopyEmpty: '这条分享没有可复制的链接。',
        shareListFailed: '读取分享列表失败：{detail}',
        shareListLoading: '正在读取分享列表…',
        shareListOutgoing: '我分享的',
        shareListIncoming: '分享给我的',
        shareListRefresh: '刷新列表',
        shareCancel: '取消分享',
        shareCancelConfirm: '取消「{name}」这条分享？取消后对方将无法再打开这个链接。',
        shareCancelBusy: '正在取消…',
        shareCancelDone: '已取消分享',
        shareCancelFailed: '取消分享失败：{detail}',
        shareLongTermWarn: '这是长期有效的分享，创建后会一直有效，直到你在这里取消。继续创建吗？',
        shareExpired: '已过期',
        shareInvalid: '已失效',
        shareNoExpiry: '长期有效',
        shareExpiresAt: '到期：{time}',
        shareListUnsupported: '当前宿主还是旧版本，重启 DeepSeek Harness 后才能查看分享列表。',
        // 0.6.8 新功能：粘贴分享链接查看内容 / 转存
        shareLinkInputLabel: '粘贴分享链接查看内容',
        shareLinkInputPlaceholder: '把分享链接（可含提取码）粘贴到这里',
        shareLinkView: '查看分享',
        shareLinkViewing: '正在读取…',
        shareLinkEmpty: '请先粘贴分享链接',
        shareInfoFailed: '读取分享内容失败：{detail}',
        shareInfoCount: '共 {count} 项',
        shareSaveTo: '保存到：{path}',
        shareChooseFolder: '选择文件夹…',
        shareSaveSelected: '保存选项',
        shareSaving: '正在保存…',
        shareSaveDone: '已保存到网盘',
        shareSavePending: '转存任务已提交，进度以网盘为准',
        shareSaveFailed: '保存失败：{detail}',
        shareSaveNoSelection: '请至少选择一项',
        shareSaveHere: '保存到这个文件夹',
        shareFolderUp: '上一级',
        shareFolderEmpty: '这个文件夹里没有子文件夹',
        sharePickFolderTitle: '选择保存到的文件夹',
        sharePickFolderHint: '和「转移文件」一样：单击选中目标文件夹，双击展开/收起，展开过的层级会一直留在上面。',
        shareSaveHereIn: '保存到「{name}」',
        // 0.6.5 问题 4/5：凭据存储方式提示
        credentialStorageWarning: '凭据存放：{detail}',
        // 布局（0.6.0 第 7 条）
        upOneLevel: '上一级',
        back: '后退',
        forward: '前进',
        pathAddress: '当前路径',
        goPath: '跳到这个路径',
        toggleFolderTree: '显示/隐藏文件夹树',
        close: '关闭',
        urlUploading: '上传中 {name} · {percent}%',
        urlUploadDone: '已上传 {name}',
        /** 下载方向（第三轮 第 2 条）：右上角进度卡下载时显示「下载中 / 已下载」。 */
        urlDownloading: '下载中 {name} · {percent}%',
        urlDownloadDone: '已下载 {name}',
        urlUploadFailed: '上传失败：{detail}',
        /**
         * 0.6.2：进度卡第二行的「真实传输情况」。
         *
         * 用户第 2 条要求右上角弹窗和传输记录页一样真实 —— 阶段 + 已传/总量 + 速率 + 剩余。
         * 这些词条只服务那一行小字，所以都是短词，别写成整句（300px 宽的卡片放不下）。
         */
        linePreparing: '准备中',
        lineBrowserUp: '浏览器 → 宿主',
        lineBrowserUpDone: '已送入宿主，正在上传到网盘：{name}',
        lineDoneUp: '已上传',
        lineDoneDown: '已下载',
        lineFailed: '失败',
        lineCancelled: '已取消',
        etaLeft: '剩余 {time}',
        /** 0.6.3 进度卡上的两个按钮。 */
        lineCancel: '中止',
        lineCancelHint: '停下这次传输（已传的部分会留着，可以点「删除」清掉）',
        lineCleanup: '删除',
        lineCleanupHint: '删掉这次传输写到一半的本地文件（不会动网盘里的文件和已下载好的文件）',
        lineCancelRequested: '已请求中止：{name}',
        lineCancelTooLate: '这个任务已经结束了，不用中止',
        lineStopped: '已中止：{name}',
        lineCleanupDone: '已删除 {count} 个未完成的文件：{name}',
        lineCleanupNothing: '没有可删除的未完成文件',
        lineCleanupFailed: '删除未完成文件失败：{detail}',
        /** 0.6.7：残留不在下载目录内 → 明确说清没删掉几个、为什么、大概在哪。 */
        lineCleanupSkipped: '还有 {count} 个残留未删除：它们不在下载目录内（只允许清理下载目录里的残留，这是一条安全限制）。残留大概在「{dirs}」，请手动清理。',
        lineCleanupPartialSkipped: '已删除 {removed} 个；还有 {count} 个残留未删除：它们不在下载目录内，请手动到「{dirs}」里清理。',
        lineCleanupSkippedNoDir: '还有 {count} 个残留未删除：它们不在下载目录内，请到这次下载选择的目录里手动清理（残留文件名形如 xxx.part-xxxx）。',
        lineCleanupSkippedFallbackDir: '自选下载目录',
        /** 右键「复制下载直链」（0.6.2 第 3 条）。 */
        linkCopied: '已复制下载直链：{name}（链接有时效，尽快使用）',
        linkCopyFailed: '取下载直链失败：{detail}',
        // 传输
        transfers: '传输',
        transferCancel: '取消',
        transferCanceled: '已请求取消',
        transferRunning: '进行中',
        transferDone: '已完成',
        transferFailed: '失败',
        progressUnknown: '进行中',
        noTransfers: '还没有传输任务。',
        filesUnit: '个文件',
        confirmDownloadFolder: '「{name}」会由服务端打包成一个 zip 再下载，大目录可能要等一会儿。确定要下载整个文件夹吗？',
        downloadStarted: '已开始下载：{name}',
        downloadFolderStarted: '已开始下载文件夹：{name}',
        uploadStarted: '已开始上传：{name}',
        downloadDone: '已下载：{name}',
        uploadDone: '已上传：{name}',
        downloadFailed: '下载失败：{name}',
        uploadFailed: '上传失败：{name}',
        phasePrepare: '准备',
        phaseHash: '校验哈希',
        phaseCreate: '创建任务',
        phaseUpload: '上传中',
        phaseScan: '扫描目录',
        phaseArchive: '服务端打包中',
        phaseDownload: '下载中',
        phaseComplete: '已完成',
      }
      var EN = {
        nav: 'Mobile Cloud',
        title: 'China Mobile Cloud Drive',
        subtitle: 'Browse and authorize China Mobile Cloud Drive (yun.139.com)',
        refresh: 'Refresh',
        refreshFailed: 'Could not read status: {detail}',
        account: 'Account',
        expires: 'Authorized until',
        expiresShort: 'Expires: ',
        expired: 'Expired',
        quota: 'Storage',
        used: 'Used',
        free: 'Free space',
        total: 'Total',
        unauthorized: 'Not authorized yet',
        notAuthorized: 'Not authorized yet — paste the Authorization value above.',
        authorization: 'Authorization',
        quotaUnavailable: 'Storage: temporarily unavailable',
        save: 'Save and verify',
        saving: 'Verifying…',
        authOk: 'Authorization saved',
        // Sign-in page: password / manual authorization tabs
        loginTitle: 'Sign in to Mobile Cloud',
        tabLogin: 'Password sign-in',
        tabScan: 'Scan to sign in',
        scanIntro: 'Click “Show QR code”, then scan it with the China Mobile Cloud app. The QR code is shown right here — no browser window pops up.',
        scanStart: 'Show QR code',
        scanRetry: 'New QR code',
        scanLaunching: 'Creating the QR code…',
        scanWaiting: 'Scan the QR code with the China Mobile Cloud app',
        scanDone: 'Signed in',
        scanCancelled: 'Cancelled',
        scanFailed: 'Scan login failed',
        scanDoneHint: 'Signed in. The credential is saved and will refresh automatically — no need to scan again.',
        scanBrowserHint: 'In the app: Me → scan icon at the top right.',
        scanQrAlt: 'Login QR code',
        scanExpiresIn: 'QR code expires in {seconds}s',
        scanExpiredHint: 'The QR code expired. Generate a new one below.',
        scanRefreshQr: 'Refresh QR code',
        scanNoImage: 'The QR image could not be generated (the host is missing the QR component). Use password sign-in, or restart DSH and try again.',
        scanSecurityNote: 'Scan login never involves your password. The plugin only reads the credential after you sign in, and stores it encrypted locally.',
        loginAccount: 'Phone / email',
        loginAccountPlaceholder: 'Phone or email',
        loginPassword: 'Password',
        loginPasswordPlaceholder: 'Password',
        rememberPassword: 'Remember password',
        rememberPasswordHint: 'If checked the password is encrypted and stored locally; otherwise it is used once and discarded',
        loginSubmit: 'Sign in',
        loginBusy: 'Signing in…',
        loginOk: 'Signed in',
        loginSavedHint: 'Password saved, you can sign in directly',
        showPassword: 'Show password',
        hidePassword: 'Hide password',
        loginSecurityNote: 'Used only to obtain an access token; the password is never sent anywhere but the carrier',
        loginEmpty: 'Enter your phone/email and password',
        reauthorize: 'Re-authorize',
        reauthorizeShort: 'Auth',
        clearAuth: 'Clear authorization',
        clearAuthShort: 'Sign out',
        clearConfirm: 'Clear the stored Mobile Cloud authorization? You will need to paste the Authorization value again.',
        root: '/',
        // Display name for the root node (the id stays '/'). See 0.6.0 item 8.
        rootName: 'China Mobile Cloud',
        up: 'Up one level',
        newFolder: 'New folder',
        folderName: 'Folder name',
        create: 'Create',
        cancel: 'Cancel',
        rename: 'Rename',
        renamePrompt: 'Enter a new name',
        renameHint: 'Rename “{name}”',
        renameEmpty: 'The new name cannot be empty',
        renameDone: 'Renamed to “{name}”',
        renameFailed: 'Rename failed — see the message above',
        remove: 'Delete',
        removeConfirm: 'Delete "{name}"? This cannot be undone.',
        downloadLink: 'Get link',
        more: 'Load more',
        loading: 'Loading…',
        empty: 'This folder is empty',
        listFailed: 'Could not read this folder: {detail}',
        actFailed: 'Action failed: {detail}',
        moveFailed: 'Move failed (the item(s) were put back): {detail}',
        openFailed: 'Could not open the link: {detail}',
        host: 'Host',
        credentialFileName: 'Credential file',
        footerHint: 'Every request goes through the host route /api/dsh-mcloud.',
        error: 'Something went wrong',
        // Context menu
        menuOpen: 'Open',
        menuDownloadFolder: 'Download whole folder',
        menuDownloadLocal: 'Download to this machine',
        menuDownloadLink: 'Open download link',
        menuCopyLink: 'Copy download link',
        menuRename: 'Rename',
        menuRemove: 'Delete',
        menuNewFolder: 'New folder',
        menuRefresh: 'Refresh',
        menuUpload: 'Upload',
        menuUploadFile: 'Upload files',
        menuUploadFolder: 'Upload a folder',
        menuMove: 'Move to…',
        menuMultiMove: 'Move {count} selected item(s)…',
        menuMultiRemove: 'Delete {count} selected item(s)',
        multiRemoveConfirm: 'Delete the {count} selected item(s)? This cannot be undone.',
        multiRemoveDone: 'Deleted {count} item(s)',
        removeFailedRestored: 'Delete failed — the file is back in the list: {detail}',
        moveMultiSource: 'Move the {count} selected item(s) to:',
        moveHereMulti: 'Move {count} item(s) to "{name}"',
        moveDoubleClickHint: 'Single-click to select, double-click to open a folder; click any level above to jump back.',
        moveTreeHint: 'Single-click to select the target folder, double-click to expand/collapse; expanded levels stay visible.',
        menuCopyPath: 'Copy path',
        pathCopied: 'Copied: {path}',
        copyFailed: 'Copy failed, the path is: {path}',
        moveTitle: 'Move',
        moveSource: 'Move "{name}" to:',
        moveHere: 'Move to "{name}"',
        moveNoFolders: 'No subfolders here',
        moveSelf: 'Cannot move to the same location',
        moveInside: 'Cannot move into itself',
        menuTypePath: 'Type a path instead',
        // Download dir / upload
        downloadDir: 'Download folder',
        downloadDirShort: 'Save to',
        downloadDirHint: 'Files downloaded to this machine land in this folder; the path is on the machine running DSH.',
        downloadDirSaved: 'Download folder saved',
        chooseDir: 'Choose folder',
        resetDefault: 'Reset to default',
        save: 'Save',

        // ===== 0.3.0 explorer =====
        folders: 'Folders',
        currentPath: 'Current path: ',
        newFolderInTree: 'Create a subfolder inside this folder',
        selectedCount: '{count} selected',
        multiBtn: 'Select',
        multiEnter: 'Enter multi-select mode',
        multiExit: 'Exit multi-select mode',
        selectRow: 'Select this item (multi-select)',
        selectAll: 'Select all in this list',
        clearSelection: 'Clear selection',
        treeResizeHint: 'Drag to resize (double-click to reset)',
        expand: 'Expand',
        collapse: 'Collapse',
        toggleTree: 'Show/hide folder tree',
        colName: 'Name',
        colSize: 'Size',
        colModified: 'Modified',
        colResizeHint: 'Drag to resize column (double-click to reset)',
        search: 'Search',
        searchPlaceholder: 'Search files…',
        searchClear: 'Clear search',
        searching: 'Searching…',
        searchIn: 'Searching in {path} and its subfolders',
        searchNoResult: 'No matching files',
        searchCount: 'Found {count}',
        searchTruncated: 'Found {count} (truncated)',
        searchExit: 'Exit search',
        feedMoreHint: 'Scroll down to load more',

        // Transfer history
        history: 'Transfers',
        historyShort: 'Log',
        historyTitle: 'Transfer history',
        historyClear: 'Clear history',
        historyClearConfirm: 'Clear all transfer records?\n\nOnly the list is removed — files on the drive and on disk are untouched. Transfers still running are kept.',
        historyCleared: 'Cleared {count} record(s)',
        historyActive: 'In progress',
        historyDone: 'Completed',
        historyFailed: 'Failed',
        historyCancelled: 'Cancelled',
        historyEmpty: 'No transfers yet. Upload or download a file and it will show up here.',
        historyReveal: 'Locate',
        historyRevealDown: 'Reveal this file in the file manager',
        historyRevealUp: 'Jump to its folder on the drive',
        historyRevealMoving: 'Locating…',
        historyRevealMoved: 'Cannot locate: the file has been moved or deleted',
        historyRevealRemoteMoved: 'Cannot locate: it is no longer in that folder on the drive',
        historyTabUpload: 'Uploads',
        historyTabDownload: 'Downloads',
        historyCount: '{count} record(s)',
        historyLoadMore: 'Load more',
        historyLoadMoreBusy: 'Loading…',
        historyOpenFolder: 'Open the folder holding the records file',
        historyOpenFolderHint: 'Transfer records live on this machine and are never deleted automatically',
        historyOpenDownloadFolder: 'Open the downloads folder',
        historyOpenDownloadFolderHint: 'Open the current download directory (downloaded files live here)',
        openDownloadFolderDone: 'Downloads folder opened',
        openDownloadFolderFailed: 'Could not open the downloads folder: {detail}',
        historyClearTab: 'Delete all {family} records',
        historyClearTabConfirm: 'Delete all {count} {family} transfer record(s)?\n\nThe files on the drive and on disk are NOT deleted — only the records.\nTransfers still running are kept.',
        historyClearTabDone: 'Deleted {count} {family} record(s)',
        historyClearTabNone: 'No {family} records to delete',
        historyRemoveOne: 'Delete this record',
        historyRemoveOneConfirm: 'Delete the transfer record for "{name}"?\n\nOnly the record is deleted — the file is untouched.',
        historyRemoveOneDone: 'Record deleted',
        historyRemoveRunning: 'This transfer is still running — cancel it first.',
        historyFamilyUpload: 'upload',
        historyFamilyDownload: 'download',
        historyOpenFolderUnsupported: 'The running host is an older build — restart DeepSeek Harness to enable this.',
        historyPersisted: 'Records are stored on this machine',
        revealUploadDone: 'Switched to "{path}"',
        revealUploadHere: 'Already in this folder: {path}',
        revealUnavailable: 'This record has no location to show',
        jobDone: 'Done',
        jobFailed: 'Failed',
        jobCancelled: 'Cancelled',
        jobQueued: 'Queued',
        jobScanning: 'Scanning',
        jobRunning: 'Transferring',
        close: 'Close',
        transfersMore: '{count} more',
        transfersDone: '{count} transfer(s) completed',
        transfersFailed: '{count} transfer(s) failed',
        uploadBatchProgress: 'Uploading · {done}/{count} files · {percent}%',
        uploadBatchDone: '{count} file(s) uploaded',
        uploadBatchFailed: '{count} of {total} file(s) failed',
        upload: 'Upload',
        uploadPath: 'Absolute path on this machine, e.g. D:\\tmp\\a.zip',
        uploadPathHint: 'The path is on the machine running DSH, not the machine with the browser.',
        uploadToCurrent: 'Upload to current folder',
        // Picking local files / drag and drop
        pickFile: 'Choose files…',
        pickFolder: 'Choose folder…',
        pickWaiting: 'Waiting for selection…',
        pickCancelled: 'Selection cancelled',
        pickHint: 'Opens the native file dialog; uploads are read straight from disk, so a large file is not copied first.',
        uploadFolderStarted: 'Uploading folder: {name}',
        uploadFolderDone: 'Folder uploaded: {name} ({count} files)',
        uploadFolderFailed: 'Folder upload failed: {detail}',
        noFilesSelected: 'No files selected',
        dropZone: 'Drop files here to upload',
        dropActive: 'Release to upload',
        dropHint: 'Anything you drop goes to the folder that is open right now.',
        dropFolderHint: 'For a folder, use “Choose folder…” above.',
        listDropHere: 'Release to upload to the current folder',
        listDropHint: 'Anywhere in this area works (name / size / time columns and empty space).',
        listDropFolder: 'That was a folder — use “Upload a folder…” instead',
        listDropFolderQueued: 'Uploading {count} file(s) from that folder into “{path}” (keeping the folder structure)',
        listDropFolderEmpty: 'That folder had no uploadable files (empty, or its contents could not be read).',
        orTypePath: 'Or type a path',
        // ===== 0.6.0 explorer command bar =====
        cmdCut: 'Cut',
        cmdCopy: 'Copy',
        cmdPaste: 'Paste',
        cmdRename: 'Rename',
        cmdShare: 'Share',
        cmdDelete: 'Delete',
        cmdCutHint: 'Cut (Ctrl+X)',
        cmdCopyHint: 'Copy (Ctrl+C)',
        cmdPasteHint: 'Paste into the current folder (Ctrl+V)',
        cmdRenameHint: 'Rename the selected item (F2)',
        cmdShareHint: 'Create a share link',
        cmdDeleteHint: 'Delete the selected items (Delete)',
        cmdNewFolder: 'New folder',
        cmdAuth: 'Sign in',
        cmdLogout: 'Sign out',
        cmdHistory: 'Transfers',
        cmdRefresh: 'Refresh',
        clipboardEmpty: 'The clipboard is empty — select items and click Copy or Cut first.',
        clipboardCut: 'Cut {count} item(s) — open the target folder and click Paste',
        clipboardCopy: 'Copied {count} item(s) — open the target folder and click Paste',
        pasteBusy: 'Pasting…',
        pasteDone: 'Pasted {count} item(s)',
        pasteCutDone: 'Moved {count} item(s)',
        pasteFailed: 'Paste failed: {detail}',
        pasteSameDir: 'Already in that folder — switch to another folder before pasting.',
        copyPending: 'Copying… (can’t act on it until the copy finishes)',
        copyPendingTag: 'Copying',
        copySyncing: 'Copy done — waiting for the server listing to refresh (still not actionable)',
        copySyncingTag: 'Syncing',
        copyPendingBlocked: 'This item is still being copied. Try again once the copy finishes (usually a few seconds).',
        pasteStillRunning: 'Still copying… the list will refresh when it finishes (or refresh manually later).',
        pasteStillRunningLong: 'Still copying — a large folder can take several minutes. It keeps running in the background; a failure will be reported here.',
        copyTaskFailed: 'Copy failed: {detail}',
        needSelection: 'Select a file or folder first',
        needOneSelection: 'This action works on one file or folder at a time',
        cutPendingNote: 'The clipboard still holds {count} cut item(s); pasting will move them out of their current folder.',
        shareTitle: 'Share',
        shareSubtitle: 'Create a share link for “{name}”',
        shareCreate: 'Create share link',
        shareBusy: 'Creating…',
        shareWithPassword: 'Require an access code',
        shareValidFor: 'Valid for',
        shareLongTerm: 'No expiry',
        shareOneDay: '1 day',
        shareSevenDays: '7 days',
        shareLink: 'Share link',
        shareExtractCode: 'Access code',
        shareNoPassword: 'None (public link)',
        shareCopyLink: 'Copy link',
        shareCopyAll: 'Copy link + code',
        shareCopied: 'Copied',
        shareCreateFailed: 'Could not create the share link: {detail}',
        shareUnsupported: 'The running host is an older version. Restart DeepSeek Harness to enable sharing.',
        shareCancelHint: 'You can now view and cancel this share under “My shares” in this panel — no need to visit the web site.',
        shareMine: 'My shares',
        shareListTitle: 'My shares',
        shareListEmpty: 'You have not created any share links yet.',
        shareListEmptyIncoming: 'Nothing has been shared with you yet.',
        shareListMore: 'Load more ({shown} of {total})',
        shareListMoreBusy: 'Loading more…',
        shareListTotal: '{total} shares',
        shareCopyFailed: 'Copy failed: {detail}',
        shareCopyEmpty: 'This share has no link to copy.',
        shareListFailed: 'Could not read the share list: {detail}',
        shareListLoading: 'Loading shares…',
        shareListOutgoing: 'Shared by me',
        shareListIncoming: 'Shared with me',
        shareListRefresh: 'Refresh list',
        shareCancel: 'Cancel share',
        shareCancelConfirm: 'Cancel the share “{name}”? The link will stop working for everyone.',
        shareCancelBusy: 'Cancelling…',
        shareCancelDone: 'Share cancelled',
        shareCancelFailed: 'Could not cancel the share: {detail}',
        shareLongTermWarn: 'This share never expires. It stays valid until you cancel it here. Create it anyway?',
        shareExpired: 'Expired',
        shareInvalid: 'Revoked',
        shareNoExpiry: 'No expiry',
        shareExpiresAt: 'Expires: {time}',
        shareListUnsupported: 'The running host is an older version. Restart DeepSeek Harness to view the share list.',
        shareLinkInputLabel: 'Paste a share link to view it',
        shareLinkInputPlaceholder: 'Paste a share link here (extraction code allowed)',
        shareLinkView: 'View share',
        shareLinkViewing: 'Reading…',
        shareLinkEmpty: 'Paste a share link first',
        shareInfoFailed: 'Could not read the share: {detail}',
        shareInfoCount: '{count} item(s)',
        shareSaveTo: 'Save to: {path}',
        shareChooseFolder: 'Choose folder…',
        shareSaveSelected: 'Save',
        shareSaving: 'Saving…',
        shareSaveDone: 'Saved to the drive',
        shareSavePending: 'Transfer task submitted; progress will settle on the drive',
        shareSaveFailed: 'Save failed: {detail}',
        shareSaveNoSelection: 'Select at least one item',
        shareSaveHere: 'Save into this folder',
        shareFolderUp: 'Up one level',
        shareFolderEmpty: 'No sub-folders here',
        sharePickFolderTitle: 'Choose destination folder',
        sharePickFolderHint: 'Same as “Move”: single-click to select a folder, double-click to expand; expanded levels stay visible.',
        shareSaveHereIn: 'Save to “{name}”',
        credentialStorageWarning: 'Credential storage: {detail}',
        upOneLevel: 'Up one level',
        back: 'Back',
        forward: 'Forward',
        pathAddress: 'Current path',
        goPath: 'Go to this path',
        toggleFolderTree: 'Show/hide the folder tree',
        close: 'Close',
        urlUploading: 'Uploading {name} · {percent}%',
        urlUploadDone: 'Uploaded {name}',
        urlDownloading: 'Downloading {name} · {percent}%',
        urlDownloadDone: 'Downloaded {name}',
        urlUploadFailed: 'Upload failed: {detail}',
        lineQueued: 'queued',
        linePreparing: 'preparing',
        lineBrowserUp: 'browser → host',
        lineBrowserUpDone: 'handed to the host, uploading to the drive: {name}',
        lineDoneUp: 'uploaded',
        lineDoneDown: 'downloaded',
        lineFailed: 'failed',
        lineCancelled: 'cancelled',
        etaLeft: '{time} left',
        lineCancel: 'Stop',
        lineCancelHint: 'Stop this transfer (what was already transferred stays; use Delete to clear it)',
        lineCleanup: 'Delete',
        lineCleanupHint: 'Delete the unfinished local files from this transfer (drive files and finished downloads are untouched)',
        lineCancelRequested: 'Stopping: {name}',
        lineCancelTooLate: 'This transfer already finished',
        lineStopped: 'Stopped: {name}',
        lineCleanupDone: 'Deleted {count} unfinished file(s): {name}',
        lineCleanupNothing: 'Nothing left to delete',
        lineCleanupFailed: 'Could not delete the unfinished files: {detail}',
        lineCleanupSkipped: '{count} leftover file(s) were not deleted: they are outside the authorized download directory (a safety limit). They are probably in "{dirs}" — please remove them manually.',
        lineCleanupPartialSkipped: 'Deleted {removed} file(s); {count} leftover file(s) were not deleted because they are outside the authorized download directory. Check "{dirs}" and remove them manually.',
        lineCleanupSkippedNoDir: '{count} leftover file(s) were not deleted because they are outside the authorized download directory. Please remove them manually from the folder you chose for this download (file names look like xxx.part-xxxx).',
        lineCleanupSkippedFallbackDir: 'custom download folder',
        linkCopied: 'Download link copied: {name} (the link expires, use it soon)',
        linkCopyFailed: 'Could not get the download link: {detail}',
        // Transfers
        transfers: 'Transfers',
        transferCancel: 'Cancel',
        transferCanceled: 'Cancellation requested',
        transferRunning: 'Running',
        transferDone: 'Done',
        transferFailed: 'Failed',
        progressUnknown: 'in progress',
        noTransfers: 'No transfers yet.',
        filesUnit: 'files',
        confirmDownloadFolder: 'The whole folder "{name}" is packed into a zip on the server before download, so a large folder may take a while. Download it?',
        downloadStarted: 'Download started: {name}',
        downloadFolderStarted: 'Folder download started: {name}',
        uploadStarted: 'Upload started: {name}',
        downloadDone: 'Downloaded: {name}',
        uploadDone: 'Uploaded: {name}',
        downloadFailed: 'Download failed: {name}',
        uploadFailed: 'Upload failed: {name}',
        phasePrepare: 'preparing',
        phaseHash: 'hashing',
        phaseCreate: 'creating',
        phaseUpload: 'uploading',
        phaseScan: 'scanning',
        phaseArchive: 'packing on the server',
        phaseDownload: 'downloading',
        phaseComplete: 'complete',
      }

      /**
       * 字典取词。查不到就原样返回 key，方便看出哪个词条漏了。
       * 等价于 fallback `function (key) { return ZH[key] || key }`，另外支持 {name} 占位。
       */
      function translate(dict) {
        return function (key, params) {
          var template = dict[key] !== undefined ? dict[key] : key
          if (!params) return template
          return template.replace(/\{(\w+)\}/g, function (whole, name) {
            return name in params ? String(params[name]) : whole
          })
        }
      }

      // ---------------------------------------------------------------- 样式
      // 中性灰：优先用 Theme token，拿不到就退回在浅色/深色底上都能看的中性灰。
      var GREY_1 = 'var(--dsw-alias-label-primary,#1f2329)'
      var GREY_2 = 'var(--dsw-alias-label-secondary,#8a8f99)'
      var LINE = 'var(--dsw-alias-border-l2,rgba(127,127,127,.34))'
      var LAYER_1 = 'var(--dsw-alias-bg-layer-1,rgba(127,127,127,.06))'
      var LAYER_2 = 'var(--dsw-alias-bg-layer-2,rgba(127,127,127,.12))'
      /**
       * 选中行的背景色（0.4.8 引入，0.4.9 调淡）。
       *
       * 必须**明显区别于 hover**，否则就是用户报的那个现象：
       * 「点了是选中的，鼠标一移上去颜色又和没选一样了」。
       *
       * 但也不能太亮 —— 0.4.8 用了品牌色 16%，用户反馈「多选点完之后太亮了」
       * （一整列多选时尤其刺眼）。现在降到 8%：比 hover 的 0.12 灰还轻，
       * 但**色相不同**（偏蓝），所以一眼就能和悬停区分开，又不抢视觉。
       */
      /**
       * 选中行（0.6.0 第 8 条）—— 用户要求「改成图 2 那种点击样式」。
       *
       * 图 2 是 Windows 资源管理器的选中态：**浅灰底 + 一圈很细的灰边**
       * （深色主题下就是稍亮一点的灰），不像品牌蓝那么扎眼，也不像 hover 那么淡。
       *
       * 所以这里换成「中性灰底 + 1px 内描边」，并且**去掉原来那条品牌色左竖线** ——
       * 那条线是 0.4.x 自己加的，和资源管理器的观感不一样，用户明确说不要。
       *
       * ⚠️ 透明度刻意压在 0.10：0.4.8 用过品牌色 16% 被用户说「整列多选时太亮」。
       * 这里虽然是中性灰，但整列选中同样会显眼，所以保持低调 ——
       * 「图 2 那种点击样式」的辨识度主要靠**那圈 1px 细边**，不是靠底色深。
       */
      var SELECT_BG = 'var(--dsw-alias-bg-layer-3,rgba(127,127,127,.10))'
      var SELECT_ROW_BORDER = 'var(--dsw-alias-border-l1,rgba(127,127,127,.42))'
      var DANGER = 'var(--dsw-alias-state-error-primary,#d9534f)'

      var CSS_TEXT = [
        '.mc-root{box-sizing:border-box;height:100%;min-height:0;overflow-y:auto;display:flex;flex-direction:column;align-items:center;padding:24px clamp(16px,3vw,40px) 40px;gap:16px;color:' + GREY_1 + '}',
        '.mc-root>*{width:100%;max-width:960px}',
        '.mc-stack{display:flex;flex-direction:column;gap:16px}',
        '.mc-head{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;flex-wrap:wrap}',
        '.mc-title{font-size:20px;font-weight:600;line-height:28px;margin:0}',
        '.mc-subtitle{margin:4px 0 0;font-size:12px;line-height:18px;color:' + GREY_2 + '}',
        '.mc-headActions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
        '.mc-notice{font-size:12px;line-height:18px;color:' + GREY_2 + '}',
        '.mc-btn{appearance:none;font:inherit;font-size:13px;line-height:18px;cursor:pointer;display:inline-flex;align-items:center;gap:6px;border:0.5px solid ' + LINE + ';border-radius:8px;padding:6px 12px;background:transparent;color:' + GREY_1 + ';transition:background-color .14s ease,border-color .14s ease}',
        '.mc-btn:hover:not(:disabled){background:' + LAYER_2 + '}',
        '.mc-btn:disabled{opacity:.45;cursor:default}',
        '.mc-btnPrimary{border-color:transparent;background:' + LAYER_2 + ';font-weight:600}',
        '.mc-btnDanger{color:' + DANGER + ';border-color:' + DANGER + '}',
        '.mc-btnSmall{padding:3px 9px;font-size:12px;line-height:16px;border-radius:6px}',
        '.mc-card{border:0.5px solid ' + LINE + ';border-radius:12px;background:' + LAYER_1 + ';padding:16px 18px;display:flex;flex-direction:column;gap:12px}',
        '.mc-cardHead{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}',
        '.mc-cardTitle{font-size:14px;font-weight:600;line-height:22px;margin:0}',
        '.mc-cardActions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
        '.mc-hint{margin:0;font-size:12px;line-height:19px;color:' + GREY_2 + ';white-space:pre-wrap;word-break:break-word}',
        '.mc-field{display:flex;flex-direction:column;gap:5px}',
        '.mc-label{font-size:12px;line-height:17px;color:' + GREY_2 + '}',
        '.mc-input{box-sizing:border-box;width:100%;font:inherit;font-size:13px;line-height:18px;color:' + GREY_1 + ';background:transparent;border:0.5px solid ' + LINE + ';border-radius:8px;padding:7px 10px}',
        '.mc-input::placeholder{color:' + GREY_2 + '}',
        '.mc-inlineForm{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
        '.mc-inlineForm .mc-input{flex:1 1 220px;max-width:340px}',
        '.mc-banner{border:0.5px solid ' + LINE + ';border-radius:10px;padding:9px 12px;font-size:12px;line-height:18px;word-break:break-word;background:' + LAYER_2 + '}',
        '.mc-bannerErr{border-color:' + DANGER + ';color:' + DANGER + '}',
        '.mc-bannerOk{border-color:' + LINE + ';color:' + GREY_2 + '}',
        '.mc-kv{display:flex;align-items:baseline;gap:10px;font-size:12px;line-height:19px}',
        '.mc-kvLabel{flex:none;min-width:76px;color:' + GREY_2 + '}',
        '.mc-kvValue{min-width:0;word-break:break-all}',
        // 账号行：显示名 / 脱敏手机号 + 小铅笔
        '.mc-acctLine{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}',
        '.mc-acctText{min-width:0;word-break:break-all}',
        '.mc-acctSub{display:block;margin-top:2px;font-size:11px;line-height:16px;color:' + GREY_2 + '}',
        '.mc-acctForm{display:flex;flex-direction:column;gap:8px;margin-top:2px}',
        '.mc-acctWarn{display:block;margin-top:2px;font-size:11px;line-height:16px;color:' + DANGER + '}',
        '.mc-barWrap{display:flex;flex-direction:column;gap:6px}',
        '.mc-barText{font-size:12px;line-height:18px;color:' + GREY_2 + ';font-variant-numeric:tabular-nums}',
        '.mc-bar{position:relative;height:8px;border-radius:999px;overflow:hidden;background:' + LAYER_2 + '}',
        '.mc-barFill{height:100%;border-radius:999px;background:' + GREY_2 + ';transition:width .2s ease}',
        '.mc-crumbs{display:inline-flex;align-items:center;gap:4px;flex-wrap:wrap;min-width:0;max-width:100%;box-sizing:border-box;padding:0;border:0;background:transparent}',
        '.mc-crumb{appearance:none;display:inline-flex;align-items:center;box-sizing:border-box;border:0.5px solid ' + LINE + ';background:' + LAYER_1 + ';font:inherit;font-size:13px;font-weight:600;line-height:20px;color:' + GREY_1 + ';cursor:pointer;padding:3px 9px;border-radius:8px;max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.mc-crumb:hover{background:' + LAYER_2 + '}',
        '.mc-crumbSep{font-size:13px;line-height:20px;font-weight:600;color:' + GREY_2 + ';user-select:none}',
        '.mc-rows{display:flex;flex-direction:column}',
        '.mc-row{display:flex;align-items:center;gap:10px;padding:7px 4px;border-top:0.5px solid ' + LINE + ';font-size:13px;line-height:19px}',
        '.mc-row:first-child{border-top:0}',
        '.mc-rowIcon{flex:none;width:18px;text-align:center}',
        '.mc-rowName{min-width:0;flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.mc-rowNameBtn{appearance:none;border:0;background:transparent;font:inherit;color:inherit;text-align:left;padding:0;cursor:pointer;text-decoration:underline;text-decoration-color:' + LINE + '}',
        '.mc-rowMeta{flex:none;font-size:12px;color:' + GREY_2 + ';font-variant-numeric:tabular-nums}',
        '.mc-rowSize{min-width:72px;text-align:right}',
        '.mc-rowTime{min-width:118px;text-align:right}',
        '.mc-rowActions{flex:none;display:flex;align-items:center;gap:6px}',
        '.mc-loading,.mc-empty{padding:14px 0;font-size:12px;line-height:18px;color:' + GREY_2 + ';text-align:center}',
        // 列表区域要有最小高度，「空白处右键」才点得到。
        '.mc-listArea{display:flex;flex-direction:column;min-height:104px}',
        // 浮层菜单：fixed 定在光标处，颜色在浅色/深色底下都要看得清。
        '.mc-menu{position:fixed;z-index:80;box-sizing:border-box;min-width:176px;width:auto;max-width:min(280px,90vw);padding:4px;border:0.5px solid ' + LINE + ';border-radius:10px;background:var(--dsw-alias-bg-layer-3,#ffffff);box-shadow:0 10px 28px rgba(0,0,0,.22)}',
        '.mc-root>.mc-menu{width:auto;max-width:min(280px,90vw)}',
        '.mc-menuHead{padding:5px 10px 6px;font-size:11px;line-height:16px;color:' + GREY_2 + ';overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        /** 右键菜单里的一句说明（复制中的占位行用，0.6.1 问题 1）。 */
        '.mc-menuNote{padding:6px 10px 8px;font-size:12px;line-height:17px;color:' + GREY_2 + ';max-width:230px}',
        '.mc-menuItem{display:flex;box-sizing:border-box;width:100%;appearance:none;border:0;background:transparent;font:inherit;font-size:13px;line-height:18px;color:' + GREY_1 + ';text-align:left;padding:7px 10px;border-radius:7px;cursor:pointer}',
        '.mc-menuItem:hover{background:' + LAYER_2 + '}',
        '.mc-menuItem:focus-visible{background:' + LAYER_2 + ';outline:none}',
        '.mc-menuItemDanger{color:' + DANGER + '}',
        '.mc-menuSep{height:0;margin:4px 6px;border:0;border-top:0.5px solid ' + LINE + '}',
        // 传输任务
        '.mc-job{display:flex;flex-direction:column;gap:6px;padding:9px 0;border-top:0.5px solid ' + LINE + '}',
        '.mc-job:first-child{border-top:0;padding-top:2px}',
        '.mc-jobHead{display:flex;align-items:center;gap:8px}',
        '.mc-jobIcon{flex:none;width:18px;text-align:center}',
        '.mc-jobLabel{min-width:0;flex:1 1 auto;font-size:13px;line-height:19px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.mc-jobState{flex:none;font-size:12px;line-height:18px;color:' + GREY_2 + '}',
        '.mc-jobErr{font-size:12px;line-height:18px;color:' + DANGER + ';word-break:break-word}',
        '.mc-jobMeta{font-size:11px;line-height:16px;color:' + GREY_2 + ';word-break:break-all}',
        '.mc-barIndet .mc-barFill{width:34%;animation:mc-indet 1.15s ease-in-out infinite}',
        '@keyframes mc-indet{0%{margin-left:-34%}100%{margin-left:100%}}',
        // 上传卡：选择按钮 / 拖动上传按钮 / 「或直接填路径」折叠区；拖拽区本体在上传面板里
        '.mc-pickRow{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
        '.mc-sep{border:0;border-top:0.5px solid ' + LINE + ';height:0;margin:2px 0}',
        // 拖拽区：0.3.5 之后不再有上传面板里的虚线框，拖放直接在右侧文件区里做
        // （蒙层样式见下面 .mc-exDropLayer）。这里保留 .mc-drop 只给登录页等旧容器兜底。
        '.mc-drop{box-sizing:border-box;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:5px;min-height:96px;padding:16px 14px;border:1.5px dashed ' + LINE + ';border-radius:12px;background:transparent;text-align:center}',
        '.mc-dropActive{border-color:' + GREY_2 + ';background:' + LAYER_2 + '}',
        '.mc-dropText{font-size:13px;line-height:19px;color:' + GREY_2 + '}',
        '.mc-dropActive .mc-dropText{color:' + GREY_1 + '}',
        '.mc-dropHint{font-size:11px;line-height:16px;color:' + GREY_2 + '}',
        // 浮层：盖住整屏 + 居中面板。菜单的 z-index 是 80，这里必须更高。
        '.mc-overlay{position:fixed;inset:0;z-index:200;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(0,0,0,.42)}',
        '.mc-panel{box-sizing:border-box;display:flex;flex-direction:column;gap:12px;width:min(520px,100%);max-height:calc(100vh - 32px);overflow-y:auto;padding:18px 20px;border:0.5px solid ' + LINE + ';border-radius:14px;background:var(--dsw-alias-bg-layer-3,#ffffff);color:' + GREY_1 + ';box-shadow:0 18px 48px rgba(0,0,0,.30)}',
        '.mc-panelHead{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}',
        '.mc-panelTitle{min-width:0;font-size:15px;font-weight:600;line-height:22px;margin:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.mc-panelClose{flex:none;width:28px;height:28px;padding:0;justify-content:center}',
        '.mc-panelFoot{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
        // 面板里的拖拽区是主角：比卡片里那一版更高。
        '.mc-panel .mc-drop{min-height:150px}',
        '.mc-scanBox{display:flex;flex-direction:column;align-items:center;gap:10px;padding:22px 16px;border:0.5px dashed ' + LINE + ';border-radius:12px;background:' + LAYER_1 + '}',
        '.mc-scanSpinner{font-size:26px;line-height:1;color:' + GREY_2 + ';animation:mc-spin 1.4s linear infinite}',
        '@keyframes mc-spin{from{transform:rotate(0)}to{transform:rotate(360deg)}}',
        '.mc-scanText{font-size:13px;line-height:19px;color:' + GREY_1 + ';text-align:center}',
        // 二维码（0.6.0）：直接画在授权卡里，白底 + 一圈细边，手机扫得清楚
        '.mc-qrBox{display:flex;flex-direction:column;align-items:center;gap:8px;padding:14px 12px 12px;border:0.5px solid ' + LINE + ';border-radius:12px;background:' + LAYER_1 + '}',
        '.mc-qrImg{display:block;width:180px;height:180px;border-radius:8px;background:#fff;padding:6px;box-sizing:border-box;image-rendering:pixelated}',
        '.mc-qrHint{font-size:13px;line-height:19px;color:' + GREY_1 + ';text-align:center}',
        '.mc-qrMeta{font-size:11px;line-height:16px;color:' + GREY_2 + ';font-variant-numeric:tabular-nums}',
        '.mc-qrTip{margin:0;text-align:center}',
        '.mc-securityNote{margin:8px 0 0;font-size:11px;line-height:16px;color:' + GREY_2 + '}',
        '.mc-moveBar{display:flex;align-items:center;gap:8px;min-width:0}',
        '.mc-movePath{min-width:0;flex:1;font-size:12px;line-height:18px;color:' + GREY_2 + ';overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.mc-moveList{display:flex;flex-direction:column;gap:2px;max-height:280px;overflow-y:auto;overscroll-behavior:contain;padding:2px}',
        '.mc-moveRow{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;box-sizing:border-box;padding:8px 10px;border:0;border-radius:8px;background:transparent;color:inherit;font-size:13px;text-align:left;cursor:pointer}',
        '.mc-moveRow:hover{background:' + LAYER_2 + '}',
        '.mc-moveRowDisabled{opacity:.45;cursor:not-allowed}',
        '.mc-moveTag{flex:none;font-size:11px;color:' + DANGER + '}',
        // 0.4.5 转移面板：改成和左树一样的目录树
        '.mc-movePanel{width:min(520px,100%);display:flex;flex-direction:column;min-height:0}',
        '.mc-mvTreeWrap{display:flex;flex-direction:column;min-height:0;flex:1 1 auto;border:0.5px solid ' + LINE + ';border-radius:8px;overflow:hidden;background:' + LAYER_1 + '}',
        '.mc-mvTreeHead{flex:none;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 10px;border-bottom:0.5px solid ' + LINE + ';font-size:11px;line-height:16px;color:' + GREY_2 + '}',
        '.mc-mvTreeTarget{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:' + GREY_1 + ';font-weight:600}',
        '.mc-mvTreeScroll{flex:1 1 auto;min-height:0;max-height:min(46vh,340px);overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;padding:4px}',
        '.mc-mvNode{cursor:pointer;padding-top:2px;padding-bottom:2px}',
        '.mc-mvNodeDisabled{opacity:.45;cursor:not-allowed}',
        '.mc-moveFootHint{font-size:11px;line-height:16px;color:' + GREY_2 + ';margin:8px 0 0}',
        // 多选提示条（0.4.4 第 5 条）
        '.mc-exSelectBar{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
        '.mc-exSelectText{flex:1 1 auto;min-width:0;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        // 多选复选框列（0.4.5）：平时淡，鼠标移到行上或已选中时变明显
        // 多选复选框列（0.4.9）：默认宽度 0（完全不占位），
        // 打开多选模式时由 .mc-multiOn 把 --mc-check-w 改成 24px。
        '.mc-multiOn{--mc-check-w:24px}',
        /**
         * 列头容器（0.4.10）：按钮绝对定位，网格独占整行宽度。
         *
         * 🔴 0.4.9 的两个残留问题，这次一起收掉：
         *
         *   1. 「不点多选时名称还是被遮住，点了多选就不遮」
         *      —— 因为两档只差 24px，而按钮本身比预留的 66px 更宽。
         *      现在把「按钮占位」统一成一个 CSS 变量 --mc-multi-w，
         *      非多选 / 多选**都用它**（只额外加复选框那一列的宽度），
         *      并且给到 84px 的余量（按钮实测约 62px + 左边距 14px）。
         *
         *   2. 「点多选之后按钮变白、字看不见」
         *      —— 原来 ON 态是 `background:品牌色 + color:#fff`。
         *      一旦主题里 --dsw-alias-brand-primary 是浅色（或用户用浅色主题），
         *      就变成白底白字。现在**不再用白字**：ON 态用当前主题的前景/层色，
         *      靠「加粗 + 品牌色描边 + 淡底」来表达「已开启」，任何主题都读得出来。
         */
        /**
         * 🔴 0.4.11：这个位置改了四次，前三次全错，教训写死在这儿。
         *
         *   0.4.6 按钮塞进 grid 当第一个格子 → 占掉复选框列，名称被挤出视口
         *   0.4.8 外面包 flex              → 网格可用宽度变小，名称照样被挤
         *   0.4.9/10 绝对定位 + 手动 padding-left → 预留宽度永远算不准，
         *             **不点多选时名称被遮、点多选反而不遮**
         *
         * 三次错法的共同点：**用手算的宽度去跟浏览器的自动布局对抗** ——
         * 只要还在算 padding / 绝对定位，就一定会差几个像素。
         *
         * 现在换成根本不需要算：列头网格比行网格**多一个前置列**装按钮，
         * 宽度由网格自己分配，按钮列 / 复选框列 / 名称列永远不会重叠。
         */
        /**
         * 列头 / 行统一的 4 列布局（0.4.13 按用户要求重排）：
         *
         *   [ 名称 1fr ] [ 复选框+多选按钮 ] [ 大小 ] [ 修改时间 ]
         *                              ↑
         *                     紧贴「大小」左边线
         *
         * 用户要求：
         *   · 名称和下面的文件不要再贴着左边线 → 名称列给足左边距；
         *   · 复选框 + 多选按钮整体挪到「大小」列左边线的**左侧**。
         *
         * 关键：列头与行用**同一套 4 列模板**，格子数也**都是 4 个**，
         * 所以永远不会错位（0.4.12 的教训：格子少一个就整行错乱）。
         */
        /**
         * 多选那一列的回退宽度（第三轮 第 7 条收窄：92 → 58）。
         *
         * 真正的值由 renderExMain 按「有没有开多选」写成 inline 变量（--mc-multi-w），
         * 这里只是没拿到 inline 值时的兜底 —— 所以与 COL_MULTI_W_IDLE 保持一致，
         * 否则首帧（比如还没挂上 inline style）会先闪一下 92px 的宽列。
         */
        '.mc-exMain{--mc-multi-w:58px}',
        '.mc-multiOn{--mc-check-w:24px}',
        /**
         * 🔴 0.4.12：真正的根因不是宽度，是**子元素个数和网格列数不匹配**。
         *
         * 用户截图（图1，未开多选）：名称列头的字只剩一个「名」、文件行里名字整段消失、
         * 大小/时间整体右移、时间末尾被切。开多选（图2）却一切正常。
         *
         * 原因很朴素：
         *   · 行网格定义是 4 列 `check | 1fr | size | time`；
         *   · 但未开多选时，renderExRow **根本不渲染那个复选框格子**（返回 null）；
         *   · 于是这一行只有 3 个子元素 → 被依次塞进前 3 列：
         *       名称 → 第1列（--mc-check-w = 0px，直接被裁没）
         *       大小 → 第2列（1fr，右对齐，看起来跑到右边）
         *       时间 → 第3列（size 宽度，末尾被切）
         *   列头同理（checkCell 用了 display:none，一样从网格里消失）。
         *
         * 所以：**网格子元素必须永远和列一一对应**。
         * 未开多选时保留一个宽度为 0 的空格子（而不是 null / display:none），
         * 名称自然落回「名称列」。
         */
        /**
         * 第 2 列：复选框 + 多选按钮，**紧贴「大小」左边线**（用户要求）。
         *
         * 这一列宽度 = check + multi 两个变量之和。
         * 内容右对齐，所以按钮和多选框都贴着右边（也就是「大小」那条竖线）。
         */
        '.mc-exColsMultiCell{display:flex;align-items:center;justify-content:flex-end;gap:6px;min-width:0;padding-right:6px}',
        '.mc-exColsCheckCell{display:flex;align-items:center;justify-content:center;padding:0}',
        // ⚠️ 不要给复选框格子用 display:none —— 它一旦消失，后面的格子会整体错一列。
        // 宽度由网格列的 --mc-check-w（0px / 24px）控制，元素本身必须一直在。
        '.mc-exColsCheckHidden{display:flex}',
        // 「多选」开关按钮：放在「名称」左边
        /**
         * 多选按钮本体。
         *
         * 🔴 ON 态**不能用白字**。原来写的是 `background:品牌色 + color:#fff`，
         * 一旦 --dsw-alias-brand-primary 是浅色（或浅色主题下为白），
         * 就是白底白字 —— 用户看到的就是「点了多选按钮变成白色，字看不见了」。
         *
         * 现在 ON 态改成：
         *   · 底色：品牌色 14% 淡底（不刺眼，且和未选中态明显不同）
         *   · 文字：用主题的**主文字色**（永远和背景有对比度）
         *   · 再加粗 + 品牌色描边，三重信号表达「已开启」
         */
        '.mc-exMultiBtn{flex:none;appearance:none;display:inline-flex;align-items:center;gap:4px;border:0.5px solid ' + LINE + ';border-radius:6px;background:transparent;color:' + GREY_2 + ';font-size:11px;line-height:15px;padding:2px 7px;margin:0;cursor:pointer;transition:background-color .14s ease,color .14s ease,border-color .14s ease;white-space:nowrap}',
        '.mc-exMultiBtn:hover{background:' + LAYER_2 + ';color:' + GREY_1 + ';border-color:' + GREY_2 + '}',
        '.mc-exMultiBtnOn{background:rgba(79,140,255,.14);border-color:var(--dsw-alias-brand-primary,#4f8cff);color:' + GREY_1 + ';font-weight:600}',
        '.mc-exMultiBtnOn:hover{background:rgba(79,140,255,.2);border-color:var(--dsw-alias-brand-primary,#4f8cff);color:' + GREY_1 + '}',
        '.mc-exMultiIcon{flex:none;font-size:11px;line-height:1}',
        '.mc-exMultiLabel{flex:none;white-space:nowrap}',
        '@media (max-width:960px){.mc-exMultiLabel{display:none}}',
        // 行里的第 2 格：复选框（和多选按钮同一个位置，紧贴「大小」左边线）
        '.mc-exRowCheckCell{display:flex;align-items:center;justify-content:flex-end;gap:6px;padding:0 6px 0 0;min-width:0}',
        '.mc-exRowCheck{appearance:auto;width:13px;height:13px;margin:0;cursor:pointer;accent-color:var(--dsw-alias-brand-primary,#4f8cff);opacity:.35;transition:opacity .12s ease}',
        '.mc-exRow:hover .mc-exRowCheck,.mc-exRowSelected .mc-exRowCheck{opacity:1}',
        '.mc-exRowCheck:disabled{opacity:.2;cursor:default}',
        // 记录弹层内的定位失败提示（0.4.4 第 2 条）
        '.mc-exHistNotice{display:flex;align-items:flex-start;gap:8px;margin:0 0 8px;flex:none}',
        '.mc-exHistNoticeText{flex:1 1 auto;min-width:0;word-break:break-word}',
        '.mc-linkBtn{appearance:none;border:0;background:transparent;font:inherit;font-size:12px;line-height:18px;color:' + GREY_2 + ';cursor:pointer;padding:2px 4px;margin-left:-4px;border-radius:6px;align-self:flex-start;text-align:left}',
        '.mc-linkBtn:hover{background:' + LAYER_2 + ';color:' + GREY_1 + '}',
        // 浏览器 → Host 的逐文件上行进度
        '.mc-urlLines{display:flex;flex-direction:column;gap:7px}',
        '.mc-urlLine{display:flex;flex-direction:column;gap:4px}',
        '.mc-urlLineHead{display:flex;align-items:baseline;gap:8px;font-size:12px;line-height:17px;color:' + GREY_2 + '}',
        '.mc-urlLineName{min-width:0;flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.mc-urlLinePct{flex:none;font-variant-numeric:tabular-nums}',
        '.mc-urlLineErr{color:' + DANGER + '}',
        /**
         * 0.6.2 第 2 条：进度卡第二行「阶段 · 已传/总量 · 速率 · 剩余」。
         *
         * 一行小字、等宽数字、单行省略 —— 卡片只有 300px 宽，宁可截断也不能换行把卡撑高。
         */
        '.mc-urlLineMeta{font-size:11px;line-height:15px;color:' + GREY_2 + ';font-variant-numeric:tabular-nums;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.mc-urlLineMetaErr{color:' + DANGER + '}',
        /**
         * 0.6.3：进度行上的「中止 / 删除」按钮。
         *
         * 🔴 整张卡是 `pointer-events:none`（它浮在文件列表上，不能挡点击），
         * 所以按钮必须**单独**把指针事件打开 —— 否则按钮画出来了却点不动，
         * 用户会以为「这个按钮是装饰」。
         */
        '.mc-urlLineFoot{display:flex;align-items:center;gap:6px;margin-top:1px}',
        '.mc-urlLineBtn{appearance:none;font:inherit;font-size:11px;line-height:15px;display:inline-flex;align-items:center;gap:4px;border:0.5px solid ' + LINE + ';border-radius:6px;background:var(--dsw-alias-bg-layer-3,#fff);color:' + GREY_2 + ';padding:1px 8px;cursor:pointer;pointer-events:auto;transition:background-color .14s ease,color .14s ease,border-color .14s ease}',
        '.mc-urlLineBtn:hover:not(:disabled){background:' + LAYER_2 + ';color:' + GREY_1 + ';border-color:' + GREY_2 + '}',
        '.mc-urlLineBtn:disabled{opacity:.5;cursor:default}',
        '.mc-urlLineBtnDanger{color:' + DANGER + ';border-color:' + DANGER + '}',
        '.mc-urlLineBtnDanger:hover:not(:disabled){background:' + DANGER + ';color:#fff;border-color:' + DANGER + '}',
        '@media (prefers-color-scheme: dark){.mc-menu{background:var(--dsw-alias-bg-layer-3,#23262b)}.mc-panel{background:var(--dsw-alias-bg-layer-3,#23262b)}.mc-crumb{background:var(--dsw-alias-bg-layer-2,#1e2126)}}',
        '.mc-footer{font-size:11px;line-height:17px;color:' + GREY_2 + ';text-align:center}',
        // 登录页：标签栏 + 账号密码表单（只追加，不改上面任何一条）
        '.mc-tabs{display:flex;align-items:center;gap:4px;border-bottom:0.5px solid ' + LINE + ';margin:-2px 0 2px}',
        '.mc-tab{appearance:none;font:inherit;font-size:13px;line-height:19px;cursor:pointer;border:0;border-bottom:2px solid transparent;background:transparent;color:' + GREY_2 + ';padding:8px 12px;margin-bottom:-1px;border-radius:8px 8px 0 0;transition:color .14s ease,background-color .14s ease,border-color .14s ease}',
        '.mc-tab:hover{background:' + LAYER_2 + ';color:' + GREY_1 + '}',
        '.mc-tabActive{color:' + GREY_1 + ';font-weight:600;border-bottom-color:' + GREY_1 + '}',
        '.mc-tabActive:hover{background:' + LAYER_2 + ';color:' + GREY_1 + '}',
        '.mc-tabPanel{display:flex;flex-direction:column;gap:12px}',
        '.mc-pwWrap{position:relative;display:flex;align-items:center}',
        '.mc-pwWrap .mc-input{padding-right:40px}',
        '.mc-pwToggle{position:absolute;right:4px;top:50%;transform:translateY(-50%);appearance:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:6px;background:transparent;color:' + GREY_2 + ';font-size:14px;line-height:1;cursor:pointer}',
        '.mc-pwToggle:hover{background:' + LAYER_2 + ';color:' + GREY_1 + '}',
        '.mc-checkRow{display:flex;align-items:flex-start;gap:8px;font-size:12px;line-height:18px;color:' + GREY_1 + ';cursor:pointer}',
        '.mc-checkRow input{margin:2px 0 0;flex:none;accent-color:' + GREY_2 + '}',
        '.mc-checkText{min-width:0}',
        '.mc-formNote{font-size:11px;line-height:17px;color:' + GREY_2 + ';margin:0;word-break:break-word}',
        '.mc-submitRow{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
        '.mc-submit{justify-content:center;min-width:132px}',

        // ================================================================
        // 资源管理器布局（0.3.0）
        //
        // 目标：像 Windows 资源管理器那样「左边目录树 + 右边内容」，
        // 并且整块区域要**撑满**插件面板（不再是一条条卡片往下堆）。
        //
        // 高度链条很重要：外层 .mc-explorer 必须是 flex 列 + min-height:0，
        // 里面的滚动区才能正确收缩。任何一环忘了 min-height:0，
        // 滚动区就会把父元素顶高、整页出现双滚动条。
        // ================================================================
        // 整页不再居中、不再滚动：由内部各区域自己滚。
        /**
         * 🔴 0.6.4：外壳改成「绝对定位铺满可用区」，不再依赖父元素的确定高度。
         *
         * 以前写 `height:100%` + 由 JS 量一个像素高度写死。两个问题：
         *   · 父元素没有确定高度时 `100%` 静默失效（面板塌成内容高）；
         *   · 一旦 JS 量小了（0.3.0 的容器层级变了），面板就被永久钉成那个偏矮的高度
         *     —— 用户看到的就是「容量条下面空一大块」。
         *
         * 现在用 inset:0 铺满最近的定位祖先（JS 会确保它有 position），
         * 高度完全由 CSS 决定，换显示器 / 缩放 / 改窗口大小都自动跟着变。
         * `100dvh` 只是「祖先也没定位」时的兜底，让面板至少铺满一屏。
         */
        '.mc-root-ide{position:relative;display:flex;flex-direction:column;min-height:0;overflow:hidden;padding:0;align-items:stretch;gap:0}',
        '.mc-root-ide>*{max-width:none}',

        // 外壳：纵向 = 顶部栏 / 中间主体 / 底部传输条
        // --mc-right-w 是「右上角容量条」和「搜索框」共用的宽度：
        // 用同一个变量，两者永远同宽，右边缘也永远对齐；窗口变窄时一起缩，
        // 这样按钮 + 容量条才能塞进一行。
        // 🔴 flex:1 1 0 + min-height:0 是必须的：作为 .mc-root-ide（flex column）的子项，
        // 只写 height:100% 会被 flex 算法忽略，结果被内容撑开十倍、列表永远不滚。
        '.mc-explorer{position:relative;flex:1 1 0;display:flex;flex-direction:column;min-height:0;width:100%;box-sizing:border-box;overflow:hidden;--mc-right-w:240px}',
        '@media (max-width:1180px){.mc-explorer{--mc-right-w:190px}}',
        '@media (max-width:980px){.mc-explorer{--mc-right-w:150px}}',
        '.mc-root-ide .mc-explorer{max-width:none}',

        // ---- 顶部工具条 ----
        // 注意：这里**不要** border-bottom —— 底部那条线由容量条自己画。
        '.mc-exTop{flex:none;display:flex;flex-direction:column;gap:0}',

        /**
         * 账号条（0.6.0 第 7 条）：手机号 · 有效期 · 「下载到」。
         *
         * 用户要求：「把下载到按钮移动到有效期右侧」。
         * 所以这三个东西**同一行**、从左往右排；右边不再堆按钮 ——
         * 授权 / 退出 / 传输记录 / 刷新 已经挪到下面的命令栏里了（第 6 条）。
         */
        '.mc-exAcctRow{display:flex;align-items:center;gap:10px;padding:8px clamp(10px,1.6vw,18px) 6px;min-width:0;flex-wrap:nowrap}',
        // 账号 + 有效期：可收缩、不换行；右边「下载到」永远在同一行
        '.mc-exAcctRow .mc-exAcct{flex:1 1 0;min-width:0;flex-wrap:nowrap}',
        /**
         * 「退出」小按钮（第二轮 第 5 条）—— 紧跟在有效期后面。
         *
         * 🔴 第三轮 第 6 条：「退出按钮用框框住」。
         *
         * 0.6.0 做成了**无框小字**（border 是 transparent，只在 hover 时才显形），
         * 用户看截图后要求「用框框住」—— 也就是说它得一眼看出是个按钮，
         * 而不是和旁边的「有效期：2026-12-25」混成一行字。
         *
         * 现在给一个**常驻**的细边框 + 淡底色，观感对齐同排的「下载到」chip，
         * 只是尺寸更小、颜色更淡（它是低频且带破坏性的操作，不该抢戏）。
         * hover 时才转成危险色。
         */
        '.mc-exLogout{flex:none;appearance:none;font:inherit;font-size:11px;line-height:16px;padding:1px 8px;border:0.5px solid ' + LINE + ';border-radius:6px;background:' + LAYER_1 + ';color:' + GREY_2 + ';cursor:pointer;white-space:nowrap;transition:background-color .14s ease,color .14s ease,border-color .14s ease}',
        '.mc-exLogout:hover:not(:disabled){background:' + LAYER_2 + ';border-color:' + DANGER + ';color:' + DANGER + '}',
        '.mc-exLogout:disabled{opacity:.4;cursor:default}',
        '@media (max-width:760px){.mc-exAcctRow{flex-wrap:wrap}}',

        /**
         * 地址栏（0.6.0 第 7 条）：照资源管理器那一行做。
         *
         *   [←][→][↑][↻]  [ 当前路径 / 面包屑 ................................ ]  [ 搜索 ]
         *
         * 左边四个小按钮是「后退 / 前进 / 上一级 / 刷新」，
         * 中间是路径显示区（面包屑，点哪一级回哪一级），
         * 右边是搜索框 —— 和资源管理器一致。
         */
        /**
         * 🔴 第三轮 第 4 条：「左右箭头和上箭头刷新按钮那一行，要在上下两条横线之间居中」。
         *
         * 这一行的两条横线是：上面命令栏的 border-bottom，和下面 .mc-exBody 的 border-top。
         * 原来 padding 是 `0 … 8px` —— **上零下八**，于是 26px 的按钮贴着上横线，
         * 下面却空出 8px。实测（980px 面板）按钮竖直中心在 94px，
         * 而两条线之间的中心是 98px，整整偏上 4px，肉眼一看就是「没居中」。
         *
         * 现在改成上下各 4px 的对称内边距：这一行总高仍是 36px（内容 28 + 4 + 4），
         * 和改之前一样，不会把下面的列表挤走；但按钮与上下两条线等距。
         */
        '.mc-exAddr{display:flex;align-items:center;gap:6px;padding:4px clamp(10px,1.6vw,18px);flex-wrap:nowrap;min-width:0}',
        '.mc-exNavBtn{flex:none;appearance:none;display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:0.5px solid ' + LINE + ';border-radius:7px;background:transparent;color:' + GREY_1 + ';cursor:pointer;transition:background-color .14s ease,color .14s ease,border-color .14s ease}',
        '.mc-exNavBtn:hover:not(:disabled){background:' + LAYER_2 + ';border-color:' + GREY_2 + '}',
        '.mc-exNavBtn:disabled{opacity:.35;cursor:default}',
        '.mc-exAddrBox{flex:1 1 0;min-width:0;display:flex;align-items:center;gap:4px;box-sizing:border-box;height:28px;padding:0 8px;border:0.5px solid ' + LINE + ';border-radius:7px;background:' + LAYER_1 + ';overflow:hidden}',
        // 面包屑在地址框里：去掉外层 padding，让它贴着框
        '.mc-exAddrBox .mc-crumbs{flex-wrap:nowrap;overflow:hidden}',
        '.mc-exAddrBox .mc-crumb{max-width:160px;background:transparent;border-color:transparent}',
        '.mc-exAddrBox .mc-crumb:hover{background:' + LAYER_2 + ';border-color:' + LINE + '}',

        /**
         * 命令栏（0.6.0 第 6 条）—— 照资源管理器「新建 … 详细信息」那一行。
         *
         * 用户原话：「划两条横线然后把东西放这里面」——
         * 所以这一行的上、下各有一条 0.5px 的分隔线，按钮平铺在中间。
         *
         * 顺序按用户指定：
         *   新建 | 剪切 | 复制 | 粘贴 | 重命名 | 分享 | 删除 ‖ 授权 退出 传输记录 刷新
         *
         * 图标一律用 SVG（和资源管理器一样是细线图标）：
         *   · 新建 = 文件夹 + 加号；
         *   · 剪切 = 剪刀；
         *   · 复制 = 两张纸；
         *   · 粘贴 = 剪贴板；
         *   · 重命名 = 铅笔 / A；
         *   · 分享 = 一个节点连出三条线；
         *   · 删除 = 垃圾桶；
         *   · 传输记录 = 上箭头 + 下箭头（用户要求）。
         */
        '.mc-exCmd{flex:none;display:flex;align-items:center;gap:2px;flex-wrap:nowrap;padding:3px clamp(8px,1.2vw,14px);border-top:0.5px solid ' + LINE + ';border-bottom:0.5px solid ' + LINE + ';min-width:0;overflow:hidden}',
        '.mc-cmdBtn{flex:none;appearance:none;font:inherit;display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 9px;border:0.5px solid transparent;border-radius:6px;background:transparent;color:' + GREY_1 + ';font-size:12px;line-height:16px;cursor:pointer;white-space:nowrap;transition:background-color .14s ease,border-color .14s ease,color .14s ease}',
        '.mc-cmdBtn:hover:not(:disabled){background:' + LAYER_2 + ';border-color:' + LINE + '}',
        '.mc-cmdBtn:disabled{opacity:.38;cursor:default}',
        '.mc-cmdBtn:focus-visible{outline:none;border-color:' + GREY_2 + ';background:' + LAYER_2 + '}',
        '.mc-cmdBtnDanger:hover:not(:disabled){color:' + DANGER + ';border-color:' + DANGER + '}',
        '.mc-cmdIcon{flex:none;display:inline-block;width:14px;height:14px;color:currentColor}',
        '.mc-cmdIcon svg{display:block;width:14px;height:14px}',
        '.mc-cmdLabel{flex:none}',
        // 窄屏只留图标（资源管理器窄了也是这样）
        '@media (max-width:820px){.mc-cmdLabel{display:none}.mc-cmdBtn{padding:0 6px}}',
        '.mc-cmdSep{flex:none;width:1px;height:16px;margin:0 4px;background:' + LINE + '}',
        '.mc-cmdGap{flex:1 1 auto;min-width:0}',
        // 「有剪贴内容」时粘贴按钮亮一点，让用户知道可以粘了
        '.mc-cmdBtnArmed{color:var(--dsw-alias-brand-primary,#4f8cff);border-color:var(--dsw-alias-brand-primary,#4f8cff)}',

        // 容量条：0.6.0 挪到**最下面**（用户第 7 条），所以它成为外壳的最后一格
        /**
         * 🔴 第三轮 第 5 条：「最下面的容量条可以稍微小一点点」。
         *
         * 26px → 24px：只收两像素，仍是能清楚读出「37.3 GB / 93.1 GB · 40.0%」的
         * 高度（0.5.2 从 15px 加高到 26px 是因为当时太细看不清），
         * 但不再像一条独立的大色带那么抢眼。字不缩 —— 缩字反而更难读。
         */
        '.mc-exQuotaLine{position:relative;flex:none;height:24px;overflow:hidden;background:' + LAYER_2 + '}',
        '.mc-exQuotaLineFill{position:absolute;left:0;top:0;bottom:0;background:var(--dsw-alias-brand-primary,#4f8cff);transition:width .35s ease}',
        '.mc-exQuotaLineText{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;padding:0 10px;font-size:12px;line-height:1;font-weight:600;letter-spacing:.3px;color:#fff;text-shadow:0 1px 2px rgba(0,0,0,.72),0 0 3px rgba(0,0,0,.55);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;pointer-events:none;font-variant-numeric:tabular-nums}',
        // 第一行：账号 / 按钮 / 容量条 三者同一水平线（align-items:center = 同高对齐）。
        // 塞得下的关键：左边账号区允许收缩（flex:1 1 0 + min-width:0），
        // 右边按钮组和容量条都是 flex:none —— 空间不够时压账号区，绝不折行。
        '.mc-exTopRow{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:9px clamp(10px,1.6vw,18px);flex-wrap:nowrap;min-width:0}',
        // 账号区：纵向两行（① 手机号 + 有效期 ② 下载目录按钮）
        '.mc-exTopLeft{display:flex;flex-direction:column;gap:6px;flex:1 1 0;min-width:0;overflow:hidden}',
        // 右上：按钮 + 容量条横向一排，不换行、不收缩
        '.mc-exTopRight{display:flex;align-items:center;gap:6px;flex:0 0 auto;flex-wrap:nowrap;min-width:0;align-self:flex-start}',
        '.mc-exTopRight .mc-btn{flex:none;white-space:nowrap}',
        // 真的挤不下时才折行（很窄的窗口）
        '@media (max-width:720px){.mc-exTopRow{flex-wrap:wrap}.mc-exTopRight{width:100%;justify-content:flex-start}}',
        // 容量条：和搜索框同宽（240px），不再居中、不再占满

        // 账号行（0.5.2）：`手机号  有效期` 一行，不再有铅笔按钮
        '.mc-exAcct{display:flex;align-items:baseline;gap:8px;min-width:0;font-size:13px;line-height:19px;font-weight:600;flex-wrap:wrap}',
        '.mc-exAcctName{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-variant-numeric:tabular-nums;letter-spacing:.4px}',
        // 有效期挪到手机号右边（0.5.2）：同一行、不换行、小字
        '.mc-exExpiry{display:flex;align-items:baseline;gap:4px;min-width:0;font-size:11px;line-height:16px;font-weight:400;color:' + GREY_2 + ';font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
        '.mc-exExpiryWarn{color:' + DANGER + '}',
        // 下载目录按钮（0.5.2 放大）：原来是 11px 的小 chip，用户要求「扩大」。
        // 现在给了更大的左右内边距 + 13px 字 + 更高的一行，仍然限宽不撑破布局。
        '.mc-exChip{appearance:none;font:inherit;display:inline-flex;align-items:center;gap:7px;box-sizing:border-box;border:0.5px solid ' + LINE + ';border-radius:8px;background:' + LAYER_1 + ';color:' + GREY_2 + ';font-size:13px;line-height:18px;padding:6px 12px;cursor:pointer;max-width:min(100%,420px);min-width:0;align-self:flex-start;transition:background-color .14s ease,color .14s ease,border-color .14s ease}',
        '.mc-exChip:hover{background:' + LAYER_2 + ';color:' + GREY_1 + ';border-color:' + GREY_2 + '}',
        '.mc-exChipIcon{flex:none;font-size:13px;line-height:1;opacity:.9}',
        '.mc-exChipLabel{flex:none;font-weight:600}',
        '.mc-exChipValue{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;direction:rtl;text-align:left;font-variant-numeric:tabular-nums}',

        // 容量条（顶部居中）

        // 第二行：工具条（返回 / 路径 / 搜索 / 新建）
        // 第二行工具条：不换行（换行会把搜索框挤到第三行）
        /**
         * ⚠️ 第三轮 第 4 条：这一条**必须和 .mc-exAddr 的内边距保持一致**。
         *
         * 地址栏那一行同时挂着 mc-exAddr 和 mc-exTools 两个类，两条规则的
         * padding 会互相覆盖 —— 谁的优先级/顺序靠后谁赢。0.6.0 改的是
         * .mc-exAddr（改成上下各 4px 的对称内边距），但真正生效的是这条，
         * 所以这里必须同步改，否则改了等于没改（这一版就踩了一次）。
         */
        '.mc-exTools{display:flex;align-items:center;gap:6px;flex-wrap:nowrap;padding:4px clamp(10px,1.6vw,18px)}',
        '.mc-exToolsGrow{flex:1 1 0;min-width:0;overflow:hidden}',
        // 「当前路径：」标签（0.4.4 第 4 条占位；0.4.5 调大）
        '.mc-exPathLabel{flex:none;font-size:13px;line-height:20px;font-weight:500;color:' + GREY_1 + ';white-space:nowrap;user-select:none}',

        // 搜索框
        // 搜索框：固定 240px —— 和上一行的容量条严格同宽，
        // 这样两者的右边缘能对齐（一个在上、一个在下）。
        '.mc-exSearch{position:relative;display:flex;align-items:center;gap:0;flex:0 0 var(--mc-right-w);width:var(--mc-right-w);min-width:0}',
        '@media (max-width:720px){.mc-exSearch{flex:1 1 100%;width:auto}}',
        '.mc-exSearchInput{box-sizing:border-box;width:100%;font:inherit;font-size:12px;line-height:17px;color:' + GREY_1 + ';background:transparent;border:0.5px solid ' + LINE + ';border-radius:7px;padding:4px 26px 4px 8px}',
        '.mc-exSearchInput::placeholder{color:' + GREY_2 + '}',
        '.mc-exSearchClear{position:absolute;right:2px;top:50%;transform:translateY(-50%);appearance:none;display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;padding:0;border:0;border-radius:5px;background:transparent;color:' + GREY_2 + ';font-size:13px;line-height:1;cursor:pointer}',
        '.mc-exSearchClear:hover{background:' + LAYER_2 + ';color:' + GREY_1 + '}',

        // ---- 中部主体：左树 + 右列表 ----
        /**
         * 把「表头高度」定义在**共同祖先**上（第二轮 第 2 条）。
         *
         * ⚠️ 必须放在 .mc-exBody，不能放在 .mc-exMain ——
         * 左树（.mc-exTreeHead）和右列表（.mc-exCols）是**兄弟**关系，
         * 各自在各自的子树里；变量只在后代里可见，放在 mc-exMain 上树读不到。
         * 放这里，两边都继承同一个值，横线自然对齐。
         */
        '.mc-exBody{flex:1 1 0;display:flex;min-height:0;overflow:hidden;--mc-head-h:32px;border-top:0.5px solid ' + LINE + '}',
        // 左树
        // 左树：宽度由 CSS 自适应，拖过之后由 inline style 固定
        '.mc-exTree{flex:none;display:flex;flex-direction:column;min-height:0;width:clamp(150px,19vw,240px);border-right:0.5px solid ' + LINE + '}',
        // 拖动中的分隔条：6px 热区 + 中间 2px 竖线
        // 热区给到 14px：6px 太窄，鼠标很难精确落在上面（用户反馈要拖到边上去才生效）。
        // 视觉上仍然是中间那条 1px 的线，只是可抓取范围宽了。
        '.mc-exSplitter{flex:none;position:relative;width:14px;margin-left:-7px;margin-right:-7px;cursor:col-resize;z-index:6;display:flex;align-items:center;justify-content:center;touch-action:none}',
        '.mc-exSplitterBar{width:1px;height:100%;background:' + LINE + ';opacity:0;border-radius:1px;transition:opacity .12s ease,background-color .12s ease,width .12s ease}',
        // 悬停时才显形，平时不打扰
        '.mc-exSplitter:hover .mc-exSplitterBar{opacity:1;width:2px;background:' + GREY_2 + '}',
        '.mc-exSplitterActive .mc-exSplitterBar{opacity:1;width:2px;background:' + GREY_1 + '}',
        // 拖动时禁掉整页选中（否则会拖出一片蓝色选区）
        '.mc-exResizing,.mc-exResizing *{user-select:none !important;cursor:col-resize !important}',
        // 窄屏时收起左树（靠 localStorage 记住用户选择）
        '.mc-exTreeHidden{display:none}',
        /**
         * 树头高度必须和右侧列头**逐像素相等**（第二轮 第 2 条）。
         *
         * 用户报：「文件夹下的横线和右边名称的横线对齐」——
         * 当时树头是 32px、列头是 29px，于是左边那条横线比右边低 3px，
         * 两边的表格看起来是错开的。
         *
         * 用一个 CSS 变量把高度钉死在一处，两边都引用它：
         * 以后谁想调，改 --mc-head-h 就两边一起动，不会再各调各的。
         */
        '.mc-exTreeHead{flex:none;display:flex;align-items:center;justify-content:space-between;gap:6px;height:var(--mc-head-h);box-sizing:border-box;padding:0 10px;font-size:11px;line-height:16px;color:' + GREY_2 + ';border-bottom:0.5px solid ' + LINE + '}',
        // ⚠️ 0.6.0 第 8 条把树头的「新建文件夹」按钮删了，.mc-exTreeAdd 样式一并移除 ——
        // 留着死样式会让下一个人以为这个按钮还在、只是被藏了。
        // overscroll-behavior:contain —— 滚到底别把滚动传给外层对话页
        '.mc-exTreeScroll{flex:1 1 0;min-height:0;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;padding:4px 4px 10px}',
        '.mc-exTreeNode{display:flex;align-items:center;gap:3px;min-width:0;border-radius:6px}',
        '.mc-exTreeNode:hover{background:' + LAYER_2 + '}',
        // 🔴 选中态必须压过 hover，否则鼠标一移上去就「看起来没选中」了
        '.mc-exTreeNodeActive,.mc-exTreeNodeActive:hover{background:' + SELECT_BG + ';box-shadow:inset 0 0 0 1px ' + SELECT_ROW_BORDER + '}',
        // 箭头格子：宽度恒定 14px，任何状态都不变，所以行不会跳
        '.mc-exTreeToggle{flex:none;appearance:none;display:inline-flex;align-items:center;justify-content:center;width:14px;min-width:14px;height:20px;padding:0;border:0;background:transparent;color:' + GREY_2 + ';cursor:pointer;border-radius:4px}',
        '.mc-exTreeToggle:hover:not(:disabled){color:' + GREY_1 + ';background:' + LAYER_2 + '}',
        '.mc-exTreeToggle:disabled{cursor:default;opacity:.5}',
        '.mc-exCaretSlot{display:inline-flex;align-items:center;justify-content:center;width:10px;height:10px;flex:none}',
        // SVG 折角：收起指向右，展开转 90°，带过渡。
        // 颜色比普通文字淡一档，但悬停整行会变亮 —— 平时不抢戏，需要时看得见。
        '.mc-exCaret{display:block;color:' + GREY_2 + ';opacity:1;transition:transform .16s cubic-bezier(.4,0,.2,1),color .12s ease}',
        '.mc-exCaretOpen{transform:rotate(90deg)}',
        '.mc-exTreeNode:hover .mc-exCaret,.mc-exTreeToggle:hover .mc-exCaret{color:' + GREY_1 + '}',
        // 加载中的小转圈（和箭头同尺寸，不撑开布局）
        '.mc-exTreeSpinner{display:block;width:9px;height:9px;box-sizing:border-box;border:1.2px solid currentColor;border-top-color:transparent;border-radius:50%;opacity:.6;animation:mc-exSpin .7s linear infinite}',
        '@keyframes mc-exSpin{to{transform:rotate(360deg)}}',
        // 三角标「后出现」时淡入一下，避免从一个空格子里硬跳出来。
        // 注意：这里只管透明度过渡，不引入任何「未知占位」元素。
        '.mc-exCaret{animation:mc-caretIn .12s ease-out}',
        '@keyframes mc-caretIn{from{opacity:0}to{opacity:1}}',
        // 子节点容器：展开时淡入，避免"啪"一下出现
        '.mc-exTreeKids{animation:mc-exTreeIn .14s ease-out}',
        '@keyframes mc-exTreeIn{from{opacity:0}to{opacity:1}}',
        '.mc-exTreeLabel{flex:1 1 auto;min-width:0;appearance:none;display:flex;align-items:center;gap:5px;border:0;background:transparent;font:inherit;font-size:12px;line-height:18px;color:' + GREY_1 + ';text-align:left;padding:3px 4px;border-radius:5px;cursor:pointer;overflow:hidden}',
        '.mc-exTreeIcon{flex:none;font-size:12px;line-height:1}',
        '.mc-exTreeName{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.mc-exTreeLoading{flex:none;font-size:10px;color:' + GREY_2 + '}',
        // 树里的「继续加载」：比正常节点淡，明确是占位而不是真目录

        // 右列表
        // position:relative 是给「拖放蒙层」和「逐文件进度卡」用的绝对定位锚点
        '.mc-exMain{position:relative;flex:1 1 0;display:flex;flex-direction:column;min-width:0;min-height:0;overflow:hidden}',
        // 列头（像资源管理器那样）
        /**
         * 列头网格（0.4.11）：**多给一列专门放「多选」按钮**。
         *
         * 🔴 这已经是第四次改这个位置了，前三次全错，把教训写死在这儿：
         *
         *   0.4.6 按钮塞进 grid 当第一个格子 → 占掉复选框列，名称被挤出视口
         *   0.4.8 外面包 flex → 网格可用宽度变小，名称照样被挤
         *   0.4.9/10 按钮绝对定位浮着 + 给名称加 padding-left
         *            → 预留宽度永远算不准（66px 不够、84px 又太挤），
         *              **不点多选时名称被遮、点多选反而不遮**
         *
         * 三次错法的共同点：**手动算宽度跟自动布局对抗**。
         * 只要还在用手算的 padding / 绝对定位，就一定会差几个像素。
         *
         * 现在换成根本不需要算的办法：
         *   · 列头网格比行的网格**多一个前置列** `var(--mc-multi-w)`，专门装按钮；
         *   · 按钮就是这个列的普通格子（不 absolute、不 padding 补偿）；
         *   · 网格自己保证「按钮列 + 复选框列 + 名称列」互不重叠 ——
         *     浏览器排版，宽度永远不会算错；
         *   · 行的网格不变（仍然只有 复选框/名称/大小/时间 四列），
         *     所以行和列头的「大小 / 时间」两条竖线依然严格对齐。
         */
        /**
         * 列头网格（0.4.12）：先复选框、再「多选」按钮，最后名称。
         *
         * 用户要求：「一键选择按钮和多选换个位置」→ 复选框在前、多选按钮在后。
         *
         * 关键点：列头比行**多一个按钮列**（--mc-multi-w）。为了让「名称 / 大小 / 时间」
         * 三条竖线仍然和行对齐，行这边用同一个变量做 padding-left：
         *
         *   列头： [check] [multi] [name 1fr] [size] [time]      ← 网格自己分配
         *   行  ： padding-left = (check + multi) 后接 [name 1fr] [size] [time]
         *
         * 两边「名称列左边距」都等于 check + multi，所以永远对齐；
         * 而且用的是**同一个 CSS 变量**，不是手敲的数字，不会再差几像素。
         */
        /**
         * 🔴 0.6.0 追加要求：「文件夹，名称，大小，修改时间上面也要加一个水平的直线」。
         *
         * 注意这句话点名了 **文件夹**（左树）和**名称/大小/修改时间**（右列表）——
         * 所以用户要的是**一条横贯整个面板、压在表头上面**的线，
         * 而不是只压在列头上的一段。表头下面那条线本来就有（树头 / 列头的 border-bottom）。
         *
         * 所以把上横线画在 .mc-exBody 上：它是左树和右列表的**共同父节点**，
         * 一条 border-top 就横跨两边，天然连续、不会在树和列表的接缝处断开。
         * 两边表头高度都是 --mc-head-h，于是上下两条线严格平行。
         */
        '.mc-exCols{border-top:0}',
        '.mc-exCols{position:relative;flex:none;display:grid;grid-template-columns:minmax(120px,1fr) calc(var(--mc-check-w,0px) + var(--mc-multi-w,58px)) var(--mc-col-size,84px) var(--mc-col-time,132px);align-items:stretch;gap:0;height:var(--mc-head-h);padding:0;box-sizing:border-box;border-bottom:0.5px solid ' + LINE + ';font-size:11px;line-height:16px;color:' + GREY_2 + ';user-select:none}',
        // ⚠️ 用「面板自身宽度」而不是视口宽度判断：对话区可能很窄，但整个浏览器窗口很宽，
        // 媒体查询（基于视口）在这种布局下会失效，三列直接挤成一团。
        // 这里由 JS 量 .mc-exMain 的宽度挂上 mc-narrow 类。
        '.mc-exMain.mc-narrow .mc-exCols{grid-template-columns:minmax(120px,1fr) calc(var(--mc-check-w,0px) + var(--mc-multi-w,58px)) var(--mc-col-size,72px)}',
        '.mc-exMain.mc-narrow .mc-exColsTime{display:none}',
        '.mc-exMain.mc-narrow .mc-exColHandleTime{display:none}',
        // 名称列：不再贴左边线（用户要求），给足左边距
        '.mc-exColsName{display:flex;align-items:center;min-width:0;padding:0 8px 0 clamp(12px,1.8vw,20px);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        // 「大小」左右两条竖线（用户要求），同时也是拖动把手的视觉落点
        '.mc-exColsSize{display:flex;align-items:center;justify-content:flex-end;padding:0 8px;border-left:0.5px solid ' + LINE + ';border-right:0.5px solid ' + LINE + ';overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.mc-exColsTime{display:flex;align-items:center;justify-content:flex-end;padding:0 clamp(8px,1.2vw,14px) 0 8px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        // 滚动列表：撑满剩余高度，自己滚
        /**
         * 🔴 第二轮 第 7 条（「一块黑色区域遮住文件」）：
         *
         * 真正的原因不是「宽度算错」，而是**名称列可以被压到 0**：
         * 网格第 1 列以前是 `minmax(0,1fr)`，而第 2 列（多选）是固定 92px 且不收缩。
         * 名称列一缩到 0，多选那一格就压到它头上 —— 看着就是一块深色块盖住文件名。
         *
         * 现在第 1 列改为 `minmax(120px,1fr)`（见 .mc-exRow / .mc-exCols）：
         * 名称列永远至少 120px，按钮再也不可能压上来。
         * 窗口窄到装不下时，多出来的部分被裁在右边（时间列少显示一点），
         * 而**不会**变成「列与列重叠」。
         *
         * 所以这里保持 overflow-x:hidden —— 不加横向滚动条，
         * 因为列头是 .mc-exScroll 的**兄弟节点**（不是子节点），
         * 一旦出现横向滚动，列头不会跟着动，反而会造成「列头和行错位」。
         */
        '.mc-exScroll{flex:1 1 0;min-height:0;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;padding:0 0 6px}',
        '.mc-exRows{display:flex;flex-direction:column}',
        // 行：网格列对齐列头。
        // 不要边框 —— 资源管理器里行是「无框」的，靠整行背景色区分 hover / 选中，
        // 加边框会让列表看着像一堆小方块，又碎又脏。
        // 列宽拖动把手：热区 12px，视觉上是一条悬停才亮起来的竖线
        '.mc-exColHandle{position:absolute;top:0;bottom:0;width:12px;margin-left:-6px;cursor:col-resize;z-index:4;display:flex;align-items:center;justify-content:center;touch-action:none}',
        '.mc-exColHandleBar{width:1px;height:55%;background:transparent;border-radius:1px;transition:background-color .12s ease,height .12s ease,width .12s ease}',
        '.mc-exColHandle:hover .mc-exColHandleBar{width:2px;height:100%;background:' + GREY_2 + '}',
        '.mc-exColHandleActive .mc-exColHandleBar{width:2px;height:100%;background:' + GREY_1 + '}',
        // 拖动时禁掉列头的文字选中，避免拖出一片蓝
        '.mc-exColsResizing{user-select:none;cursor:col-resize}',
        /**
         * 行网格：**保留复选框列**（宽度 0 / 24px 由变量控制），
         * 这样行的第一格永远是复选框格子，名称绝不会被顶到第 1 列去。
         *
         * 列头在复选框列之后还多一个「多选按钮列」，所以这边用 padding-left 补上，
         * 让名称列起点和列头一致：
         *   列头： [check] [multi] [name...]
         *   行  ： padding-left(multi) 后接 [check] [name...]
         *          ↑ 注意顺序不同：行的 check 在 padding 之后
         *
         * 更简单也更不容易错的做法在下面：行也**不渲染** check 列，
         * 直接用 padding-left 让出 check+multi 两列的总宽。
         */
        /**
         * 网格：`[名称 1fr][多选 multi][大小 size][时间 time]`
         *
         * 🔴 第二轮 第 7 条：名称列必须还能塞下「名称」两个字 + 一点文件名。
         * 1fr 在内容不足时会缩到 0 —— 那样多选按钮（固定 92px，不收缩）就会
         * 压到名称列的位置上，看起来是一块深色块把文件名盖住了。
         * 所以给名称列一个**硬下限** minmax(120px, 1fr)：
         * 空间不够时整行会出现横向滚动，而不是让按钮盖住文件。
         */
        '.mc-exRow{display:grid;grid-template-columns:minmax(120px,1fr) calc(var(--mc-check-w,0px) + var(--mc-multi-w,58px)) var(--mc-col-size,84px) var(--mc-col-time,132px);align-items:stretch;gap:0;min-height:29px;padding:0;box-sizing:border-box;font-size:13px;line-height:19px;cursor:default;position:relative}',
        '.mc-exMain.mc-narrow .mc-exRow{grid-template-columns:minmax(120px,1fr) calc(var(--mc-check-w,0px) + var(--mc-multi-w,58px)) var(--mc-col-size,72px)}',
        '.mc-exMain.mc-narrow .mc-exRowTime{display:none}',
        /**
         * 行的背景：hover 与 selected 的层级必须**选中 > 悬停**，否则会「选着选着变浅了」。
         *
         * 🔴 0.4.8 用户反馈：「点击所选文件就高亮，但鼠标移上去怎么又和未选择的一样了」。
         *
         * 原因就是这里：原来 hover 用 LAYER_1（0.06）、selected 用 LAYER_2（0.12），
         * 而 CSS 里 `:hover` 写在 `.mc-exRowSelected` 前面，看起来像是重叠了 ——
         * 但两者真正打架的地方在**树节点**（下面 .mc-exTreeNode 那一段）：
         * 那里 hover 的 LAYER_1 优先级更高、把选中态的 LAYER_2 盖掉了。
         *
         * 现在统一成：hover = LAYER_2（0.12），selected = 独立的「选中色」，
         * 并且显式写出 `.mc-exRowSelected:hover` 保持选中色不变深也不变浅。
         */
        '.mc-exRow:hover{background:' + LAYER_2 + '}',
        /**
         * 选中态（0.6.0 第 8 条）＝ 资源管理器那种「浅灰底 + 细灰边」。
         *
         * 用户截图（图 2）里 Config 文件夹被点中：底色只比周围深一点点，
         * 外面包了一圈 1px 的细边 —— 一眼看得出「这一行被选中」，
         * 又不会像品牌蓝那样整行发蓝。
         *
         * 所以：
         *   · 背景用中性灰（深色主题下也不会发白）；
         *   · 描边用 inset box-shadow 而不是 border —— **border 会改变行高**，
         *     一旦选中就把整行撑高 2px，列表会跳；
         *   · 去掉 0.4.x 那条品牌色左竖线（用户明确不要那个样式）；
         *   · 显式写 `.mc-exRowSelected:hover`，保证悬停时选中态不被盖掉（0.4.8 的坑）。
         */
        '.mc-exRowSelected,.mc-exRowSelected:hover{background:' + SELECT_BG + ';box-shadow:inset 0 0 0 1px ' + SELECT_ROW_BORDER + ';border-radius:4px}',
        '.mc-exRowSelected .mc-exRowSize{border-left-color:transparent;border-right-color:transparent}',
'.mc-exRowName{display:flex;align-items:center;gap:7px;min-width:0;padding:0 8px 0 clamp(12px,1.8vw,20px);overflow:hidden}',
        '.mc-exRowIcon{flex:none;font-size:13px;line-height:1}',
        '.mc-exRowText{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.mc-exRowTextBtn{appearance:none;border:0;background:transparent;font:inherit;color:inherit;text-align:left;padding:0;cursor:pointer;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        /**
         * 复制中的占位行（0.6.1 问题 1）。
         *
         * 0.6.0 的预置行长得和普通行一模一样，用户根本分不出「这一行还没落地」，
         * 于是很自然地对它点了右键 / 双击 —— 而那时它的 id 还是源文件 id
         * （或者现在这个占位 id）。所以这里显式做低饱和 + 一个小标签。
         */
        '.mc-exRowPending{opacity:.62}',
        '.mc-exRowPending:hover{opacity:.8}',
        '.mc-exRowPendingTag{flex:none;font-size:11px;line-height:15px;padding:0 6px;border-radius:6px;background:' + LAYER_2 + ';color:' + GREY_2 + '}',
        // 左右竖线要贯穿整列：列头有，每一行也必须有，否则只有表头那一段有线
        '.mc-exRowSize{display:flex;align-items:center;justify-content:flex-end;font-size:12px;color:' + GREY_2 + ';font-variant-numeric:tabular-nums;padding:0 8px;border-left:0.5px solid ' + LINE + ';border-right:0.5px solid ' + LINE + ';overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.mc-exRowTime{display:flex;align-items:center;justify-content:flex-end;font-size:12px;color:' + GREY_2 + ';font-variant-numeric:tabular-nums;padding:0 clamp(8px,1.2vw,14px) 0 8px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        // 提示条 / 空态 / 加载
        '.mc-exBanner{flex:none;margin:6px clamp(8px,1.2vw,14px) 0;border-radius:8px;padding:6px 10px;font-size:12px;line-height:17px;background:' + LAYER_1 + ';word-break:break-word}',
        '.mc-exBannerErr{color:' + DANGER + '}',
        '.mc-exBannerWarn{color:var(--dsw-alias-state-warning-primary,#b8860b)}',
        '.mc-exEmpty{padding:22px 12px;font-size:12px;line-height:18px;color:' + GREY_2 + ';text-align:center}',
        '.mc-exSearchHint{flex:none;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:5px clamp(8px,1.2vw,14px);font-size:11px;line-height:16px;color:' + GREY_2 + '}',
        '.mc-exSearchHit{font-weight:600;color:' + GREY_1 + '}',
        // 触底自动加载：底部只给一行极小的小字，不用按钮
        '.mc-exFeedFoot{display:flex;align-items:center;justify-content:center;gap:6px;padding:10px 0 4px;font-size:11px;line-height:16px;color:' + GREY_2 + ';opacity:.75}',
        '.mc-exFeedDot{width:4px;height:4px;border-radius:50%;background:currentColor;animation:mc-exFeedPulse 1.1s ease-in-out infinite}',
        '@keyframes mc-exFeedPulse{0%,100%{opacity:.25}50%{opacity:1}}',

        // ---- 底部传输条 ----
        // 平时完全隐形（就是一条和背景同色的细条）；
        // 有任务时进度填充出现颜色，跑满后停留 5 秒再淡出。
        // 高度会随「有没有任务」在 3px / 5px 之间切换：只改 CSS 变量不影响布局链条。
        // 传输条浮层：绝对定位钉在面板底部，任何视图/滚动位置都看得见。
        // 空闲时 pointer-events:none，不挡下面的点击。
        '.mc-exTransDock{position:absolute;left:0;right:0;bottom:0;z-index:20;pointer-events:none}',
        '.mc-exTransDockActive{pointer-events:auto}',
        // 空闲时也留一条极淡的底线 —— 不然用户根本不知道进度条在哪儿
        '.mc-exTrans{flex:none;position:relative;height:6px;background:' + LINE + ';transition:height .18s ease,background-color .25s ease}',
        '.mc-exTransActive{height:8px;background:transparent}',
        '.mc-exTransTrack{position:absolute;inset:0;overflow:hidden;background:transparent}',
        // 褪色要慢一点：1.5s 让颜色缓缓溶进背景，而不是「唰」一下没了
        '.mc-exTransFill{position:absolute;left:0;top:0;bottom:0;width:0;border-radius:0 3px 3px 0;background:transparent;transition:width .28s ease,background-color .3s ease,opacity 1.5s ease}',
        '.mc-exTransDraw{background:var(--dsw-alias-brand-primary,#4f8cff)}',
        '.mc-exTransDone{background:var(--dsw-alias-state-success-primary,#2ea043)}',
        '.mc-exTransErr{background:' + DANGER + '}',
        // 不确定进度（还不知道总量）：一小段来回跑，别让用户以为卡住了
        '.mc-exTransIndet{animation:mc-exTransIndet 1.2s ease-in-out infinite}',
        '@keyframes mc-exTransIndet{0%{width:8%;margin-left:0}50%{width:26%;margin-left:37%}100%{width:8%;margin-left:92%}}',
        '.mc-exTransBar{flex:none;display:flex;align-items:center;justify-content:space-between;gap:10px;padding:5px clamp(10px,1.6vw,18px);border-top:0.5px solid ' + LINE + ';background:var(--dsw-alias-bg-layer-3,#ffffff);box-shadow:0 -4px 14px rgba(0,0,0,.10);font-size:11px;line-height:16px;color:' + GREY_2 + ';font-variant-numeric:tabular-nums;transition:opacity 1.5s ease}',
        '.mc-exTransBarFade{opacity:0}',
        '.mc-exTransSummary{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.mc-exTransActions{flex:none;display:flex;align-items:center;gap:6px}',

        // ---- 右侧文件区 = 拖放上传区 ----
        // 用户要求：不再有「拖动上传」这个菜单项和上传面板，直接把文件拖到
        // 「名称列的竖线右边、容量条下面」这一整块，松手就传到当前目录。
        // 所以这里铺一层蒙层，拖拽悬停时给整块区域高亮 + 一句提示。
        '.mc-exDropLayer{position:absolute;inset:0;z-index:30;display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box;pointer-events:none;background:rgba(127,127,127,.10);border:2px dashed ' + GREY_2 + ';border-radius:10px;margin:4px}',
        '.mc-exDropCard{display:flex;flex-direction:column;align-items:center;gap:6px;max-width:min(420px,100%);padding:16px 20px;border-radius:12px;background:var(--dsw-alias-bg-layer-3,#ffffff);box-shadow:0 8px 26px rgba(0,0,0,.22);text-align:center}',
        '.mc-exDropIcon{font-size:22px;line-height:1}',
        '.mc-exDropTitle{font-size:13px;line-height:19px;font-weight:600;color:' + GREY_1 + '}',
        '.mc-exDropPath{max-width:100%;font-size:11px;line-height:16px;color:' + GREY_2 + ';overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        // 逐文件进度卡：钉在右侧文件区右上角，传完自动消失（不用开面板）
        '.mc-exDropProgress{position:absolute;right:10px;top:34px;z-index:25;width:min(300px,calc(100% - 20px));box-sizing:border-box;display:flex;flex-direction:column;gap:6px;padding:9px 11px;border:0.5px solid ' + LINE + ';border-radius:10px;background:var(--dsw-alias-bg-layer-3,#ffffff);box-shadow:0 6px 20px rgba(0,0,0,.16);pointer-events:none}',
        '.mc-exDropProgressTitle{font-size:11px;line-height:16px;color:' + GREY_2 + ';font-weight:600}',

        // ---- 弹层（下载目录 / 选择目录）----
        '.mc-exModalHead{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}',
        '.mc-exModalTitle{font-size:14px;font-weight:600;line-height:21px;margin:0}',
        '.mc-exModalRow{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
        '.mc-exModalRow .mc-input{flex:1 1 200px;min-width:0}',
        '.mc-exModalNote{font-size:11px;line-height:17px;color:' + GREY_2 + ';margin:0;word-break:break-word}',

        // ---- 传输记录 ----
        // 按钮上只有文字（不再放时钟图标），所以**任何宽度都不能把文字藏掉**，
        // 否则窄屏会变成一个空白按钮。窄屏时改成更短的词。
        '.mc-exHistoryBtn{display:inline-flex;align-items:center;gap:5px;position:relative}',
        '.mc-exHistoryLabel{display:inline}',
        '.mc-exHistoryLabelShort{display:none}',
        '@media (max-width:960px){.mc-exHistoryLabel{display:none}.mc-exHistoryLabelShort{display:inline}}',
        // 有任务在跑时按钮上一个小圆点
        '.mc-exHistoryDot{width:5px;height:5px;border-radius:50%;background:var(--dsw-alias-brand-primary,#4f8cff);animation:mc-exFeedPulse 1.1s ease-in-out infinite}',
        // 弹层自身不滚，让里面的列表滚 —— 否则内外两层都能滚，滚动手感很怪
        '.mc-exHistPanel{width:min(560px,100%);overflow:hidden}',
        // 列表区自己滚：flex:1 + min-height:0 才能在高面板里正确收缩
        '.mc-exHistBody{display:flex;flex-direction:column;gap:14px;flex:1 1 auto;min-height:0;max-height:min(62vh,470px);overflow-y:auto;overscroll-behavior:contain;padding-right:4px}',
        // 细一点的滚动条，别抢视觉
        '.mc-exHistBody::-webkit-scrollbar{width:8px}',
        '.mc-exHistBody::-webkit-scrollbar-thumb{background:' + LAYER_2 + ';border-radius:4px}',
        '.mc-exHistBody::-webkit-scrollbar-thumb:hover{background:' + GREY_2 + '}',
        '.mc-exHistBody::-webkit-scrollbar-track{background:transparent}',
        '.mc-exHistEmpty{padding:26px 12px;font-size:12px;line-height:18px;color:' + GREY_2 + ';text-align:center}',
        '.mc-exHistSection{display:flex;flex-direction:column;gap:2px}',
        '.mc-exHistSectionHead{font-size:11px;line-height:16px;color:' + GREY_2 + ';font-weight:600;padding:0 0 4px}',
        // 0.4.0：上传 / 下载两个页签（跟登录页那套 tab 同款视觉，但不要下边框挤在弹层头下面）
        '.mc-exHistTabs{margin:0 0 8px;flex:none}',
        '.mc-exHistMore{display:flex;justify-content:center;padding:6px 0 2px}',
        '.mc-exHistItem{display:flex;flex-direction:column;gap:3px;padding:7px 8px;border-radius:7px}',
        '.mc-exHistItem:hover{background:' + LAYER_1 + '}',
        '.mc-exHistRow{display:flex;align-items:center;gap:7px;min-width:0}',
        // 图标：上传绿、下载蓝，一眼分清方向
        '.mc-exHistIcon{flex:none;display:inline-flex;align-items:center;justify-content:center;width:12px;height:14px;font-size:11px;line-height:1;color:' + GREY_2 + '}',
        '.mc-exHistIconUp{color:var(--dsw-alias-state-success-primary,#2ea043)}',
        '.mc-exHistIconDown{color:var(--dsw-alias-brand-primary,#4f8cff)}',
        '.mc-exHistName{flex:1 1 auto;min-width:0;font-size:12px;line-height:18px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.mc-exHistState{flex:none;font-size:11px;line-height:16px;color:' + GREY_2 + '}',
        '.mc-exHistStateOk{color:var(--dsw-alias-state-success-primary,#2ea043)}',
        '.mc-exHistStateErr{color:' + DANGER + '}',
        '.mc-exHistMeta{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11px;line-height:15px;color:' + GREY_2 + ';font-variant-numeric:tabular-nums}',
        '.mc-exHistBar{position:relative;height:3px;border-radius:999px;overflow:hidden;background:' + LAYER_2 + '}',
        '.mc-exHistBarFill{height:100%;border-radius:999px;background:var(--dsw-alias-brand-primary,#4f8cff);transition:width .25s ease}',
        '.mc-exHistErr{font-size:11px;line-height:15px;color:' + DANGER + ';overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        // 「定位」按钮：跟在每条记录右下角，只对已完成 / 有位置的记录出现
        '.mc-exHistFoot{display:flex;align-items:center;justify-content:flex-end;gap:6px;margin-top:1px}',
        // 记录行里的「删除这条记录」（0.4.7）：和定位同款外形，危险色
        '.mc-exHistRemove{appearance:none;font:inherit;font-size:11px;line-height:15px;display:inline-flex;align-items:center;gap:4px;border:0.5px solid ' + LINE + ';border-radius:6px;background:transparent;color:' + GREY_2 + ';padding:2px 8px;cursor:pointer;transition:background-color .14s ease,color .14s ease,border-color .14s ease}',
        '.mc-exHistRemove:hover:not(:disabled){background:' + LAYER_2 + ';color:' + DANGER + ';border-color:' + DANGER + '}',
        '.mc-exHistRemove:disabled{opacity:.5;cursor:default}',
        // 弹层底栏：左边「一键删除」，右边「打开文件夹 / 刷新」
        '.mc-exHistFoot2{display:flex;align-items:center;gap:6px}',
        '.mc-exHistFootGap{flex:1 1 auto}',
        '.mc-exHistReveal{appearance:none;font:inherit;font-size:11px;line-height:15px;display:inline-flex;align-items:center;gap:4px;border:0.5px solid ' + LINE + ';border-radius:6px;background:transparent;color:' + GREY_2 + ';padding:2px 8px;cursor:pointer;transition:background-color .14s ease,color .14s ease,border-color .14s ease}',
        '.mc-exHistReveal:hover:not(:disabled){background:' + LAYER_2 + ';color:' + GREY_1 + ';border-color:' + GREY_2 + '}',
        '.mc-exHistReveal:disabled{opacity:.5;cursor:default}',
        '.mc-exHistRevealIcon{flex:none;display:inline-flex;align-items:center;justify-content:center;width:9px;height:9px}',

        // 分享弹层（0.6.0）：设置 + 结果两块
        '.mc-shareSettings{display:flex;flex-direction:column;gap:10px;padding:10px 12px;border:0.5px solid ' + LINE + ';border-radius:10px;background:' + LAYER_1 + '}',
        '.mc-shareField{display:flex;flex-direction:column;gap:5px;min-width:0}',
        '.mc-shareOptions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
        '.mc-shareOption{appearance:none;font:inherit;font-size:12px;line-height:17px;padding:4px 12px;border:0.5px solid ' + LINE + ';border-radius:7px;background:transparent;color:' + GREY_1 + ';cursor:pointer}',
        '.mc-shareOption:hover{background:' + LAYER_2 + '}',
        '.mc-shareOptionOn{background:' + LAYER_2 + ';font-weight:600;border-color:' + GREY_2 + '}',
        '.mc-shareResult{display:flex;flex-direction:column;gap:10px;padding:10px 12px;border:0.5px solid ' + LINE + ';border-radius:10px;background:' + LAYER_1 + '}',
        '.mc-shareCopyRow{display:flex;align-items:center;gap:6px;min-width:0}',
        '.mc-shareCopyRow .mc-input{flex:1 1 auto;min-width:0;font-variant-numeric:tabular-nums}',
        // 0.6.5 问题 8：「我的分享」列表每条一行（名字 / 链接 / 提取码+有效期 / 操作）
        '.mc-shareListRow{display:flex;flex-direction:column;gap:6px;padding:8px 0;border-bottom:0.5px solid ' + LINE + '}',
        '.mc-shareListRow:last-child{border-bottom:0}',
        '.mc-shareListHead{display:flex;align-items:center;gap:6px;min-width:0}',
        '.mc-shareListName{font-size:12px;line-height:17px;color:' + GREY_1 + ';overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.mc-shareListMeta{font-size:11px;line-height:16px;color:' + GREY_2 + ';overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.mc-shareListActions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
        // 0.6.6：列表长了在弹层内部滚，不把底栏刷新/关闭顶出屏幕
        '.mc-shareListScroll{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain}',
        '.mc-shareListMore{display:flex;justify-content:center;flex:none}',
        // 极窄屏：左树会让列表没地方放，直接收起来（用户可用顶栏 ◀ 手动开）
        '@media (max-width:520px){.mc-exTree{width:132px}}',
        // 高 DPI / 小高度：顶部栏压缩一点，给列表让高度
        // 矮窗口收紧一点内边距；⚠️ 第三轮 第 4 条：仍然保持上下对称，否则又会偏心
        '@media (max-height:520px){.mc-exTopRow{padding:5px clamp(8px,1.2vw,12px)}.mc-exAddr,.mc-exTools{padding:3px clamp(8px,1.2vw,12px)}.mc-exTransBar{padding:2px clamp(8px,1.2vw,12px)}}',
      ].join('')
      var CSS_ID = 'dsh-mcloud/panel.css'
      function ensureStyle() {
        try {
          if (typeof document === 'undefined' || !document.head) return
          if (document.getElementById(CSS_ID) !== null) return
          if (document.querySelector('style[data-plugin-css=' + JSON.stringify(CSS_ID) + ']') !== null) return
          var tag = document.createElement('style')
          tag.id = CSS_ID
          tag.dataset.plugin = 'dsh-mcloud'
          tag.dataset.pluginCss = CSS_ID
          tag.textContent = CSS_TEXT
          document.head.appendChild(tag)
        } catch (failure) {
          logWarn('style injection failed', failure)
        }
      }

      // ---------------------------------------------------------------- 格式化
      /** B / KB / MB / GB / TB，1 位小数。 */
      function formatBytes(value) {
        var n = Number(value)
        if (!isFinite(n) || n <= 0) return '0 B'
        var units = ['B', 'KB', 'MB', 'GB', 'TB']
        var index = 0
        var size = n
        while (size >= 1024 && index < units.length - 1) {
          size = size / 1024
          index += 1
        }
        if (index === 0) return Math.round(size) + ' B'
        return size.toFixed(1) + ' ' + units[index]
      }

      /**
       * 速率：`formatBytes` 加个 /s。
       *
       * 0.6.2 第 2 条：右上角进度卡要和传输记录页一样给真实情况，光有百分比不够 ——
       * 用户要知道「现在到底跑多快、还要多久」。0 或算不出来时返回空串（不显示），
       * 免得出现「0 B/s」这种看着像卡死的字样。
       */
      function formatSpeed(value) {
        var n = Number(value)
        if (!isFinite(n) || n <= 0) return ''
        return formatBytes(n) + '/s'
      }

      /**
       * 剩余时间：小于 1 分钟给「N 秒」，1 小时以内给「N 分 M 秒」，再往上给「N 小时 M 分」。
       * 算不出来 / 太大（超过 99 小时）一律返回空串 —— 与其显示「剩余 3 天」不如不显示。
       */
      function formatEta(seconds) {
        var n = Number(seconds)
        if (!isFinite(n) || n <= 0) return ''
        if (n > 99 * 3600) return ''
        var total = Math.round(n)
        if (total < 60) return total + ' 秒'
        if (total < 3600) {
          var minutes = Math.floor(total / 60)
          var restSeconds = total % 60
          return restSeconds > 0 ? minutes + ' 分 ' + restSeconds + ' 秒' : minutes + ' 分'
        }
        var hours = Math.floor(total / 3600)
        var restMinutes = Math.round((total % 3600) / 60)
        return restMinutes > 0 ? hours + ' 小时 ' + restMinutes + ' 分' : hours + ' 小时'
      }

      function pad2(value) {
        return String(value).padStart(2, '0')
      }

      /**
       * 面板可用高度 = 可视区底边 − 面板顶边（0.6.4）。
       *
       * 抽成纯函数是为了能测：这是「容量条到底在不在最下面」的唯一算式，
       * 以前它埋在 effect 里、还乘了个 0.72 的拍脑袋系数，测试碰不到。
       *
       * 参数：
       *   top            面板顶边（getBoundingClientRect().top）
       *   viewportHeight 可视区高度（visualViewport.height 或 innerHeight）
       *
       * 返回：
       *   > 0 可用像素；<= 0 表示「量不出来」，调用方应当**不要**去设高度，
       *   交给 CSS 的 inset:0 兜底 —— 而不是塞一个猜出来的值把面板压矮。
       */
      function availablePanelHeight(top, viewportHeight) {
        var t = Number(top)
        var vh = Number(viewportHeight)
        if (!isFinite(t) || !isFinite(vh) || vh <= 0) return 0
        var avail = Math.floor(vh - Math.max(0, t))
        return avail > 0 ? avail : 0
      }

      /** 本地时间 YYYY-MM-DD HH:mm；认不出来就原样显示。 */
      function formatDateTime(value) {
        if (value === null || value === undefined || value === '') return '—'
        var date = new Date(value)
        if (isNaN(date.getTime())) return String(value)
        return (
          date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate()) +
          ' ' + pad2(date.getHours()) + ':' + pad2(date.getMinutes())
        )
      }

      function messageOf(failure) {
        if (!failure) return 'unknown error'
        if (failure.message) return String(failure.message)
        return String(failure)
      }

      // ---------------------------------------------------------------- 本机路径
      /**
       * 目录 + 名字 → 本机路径。
       *
       * 目录里出现 `\`（或者像 `D:` 这样的盘符）就按 Windows 拼 `\`，否则按 POSIX 拼 `/`；
       * 先剪掉尾部分隔符，免得拼出 `D:\tmp\\a.zip`。目录为空就只回名字，
       * 由 Host 自己决定相对路径落在哪。
       */
      function joinPath(dir, name) {
        var base = dir === null || dir === undefined ? '' : String(dir).trim()
        base = base.replace(/[\\/]+$/, '')
        if (base === '') return String(name)
        var windows = base.indexOf('\\') >= 0 || /^[A-Za-z]:/.test(base)
        return base + (windows ? '\\' : '/') + String(name)
      }

      /** 路径最后一段（`D:\tmp\a.zip` → `a.zip`），只用来给提示起个好听的名字。 */
      function baseName(value) {
        var text = String(value === null || value === undefined ? '' : value)
        var cut = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\'))
        return cut >= 0 ? text.slice(cut + 1) : text
      }

      var DOWNLOAD_DIR_KEY = 'dsh-mcloud/downloadDir'

      // 🔴 0.5.2：`dsh-mcloud/displayName` 那套（DISPLAY_NAME_KEY + 三个读写函数）
      // 已经整体删掉 —— 见 createPanel 里那段说明（编辑 UI 从未渲染过，按钮已移除）。

      /** 下载目录存在 localStorage 里；拿不到（隐私模式/没 window）就给空串。 */
      function readDownloadDir() {
        try {
          if (typeof window === 'undefined' || !window.localStorage) return ''
          var stored = window.localStorage.getItem(DOWNLOAD_DIR_KEY)
          return typeof stored === 'string' ? stored : ''
        } catch (failure) {
          logWarn('read download dir failed', failure)
          return ''
        }
      }

      function writeDownloadDir(value) {
        try {
          if (typeof window === 'undefined' || !window.localStorage) return
          window.localStorage.setItem(DOWNLOAD_DIR_KEY, String(value))
        } catch (failure) {
          logWarn('write download dir failed', failure)
        }
      }

      // ---------------------------------------------------------------- 传输
      /** 有任务在跑时 1s 拉一次 /transfers；没有就停表，绝不留一个空转的 interval。 */
      var TRANSFER_POLL_MS = 1000
      /**
       * 轮询时一次取多少条。
       *
       * 记录永不删除（0.4.0），所以不能像以前那样「全取 20 条当全部」——
       * 这里只取最近一小批用来驱动轮询和底部进度条；完整历史由弹层分页拉。
       */
      var TRANSFER_POLL_LIMIT = 30
      /** 传输记录弹层每页多少条。 */
      var TRANSFER_PAGE_SIZE = 30
      /** 拖拽上传：那条「浏览器 → Host」进度行成功后还留几秒再消失。 */
      var URL_LINE_LINGER_MS = 4000
      /**
       * 失败的行留久一点（0.6.2）。
       *
       * 成功 4 秒够了 —— 用户只需要知道「传完了」。失败不一样：卡上那句原因
       * （比如「分片上传失败 HTTP 403」）是用户唯一能看到的线索，4 秒根本读不完。
       */
      var URL_LINE_ERR_LINGER_MS = 12000
      /** 拖拽上传时最多同时显示几条进度行。 */
      var URL_LINE_VISIBLE = 8

      var PHASE_KEYS = {
        prepare: 'phasePrepare',
        hash: 'phaseHash',
        create: 'phaseCreate',
        upload: 'phaseUpload',
        scan: 'phaseScan',
        archive: 'phaseArchive',
        download: 'phaseDownload',
        complete: 'phaseComplete',
      }


      // ---------------------------------------------------------------- HTTP
      /** 非 2xx 与 { ok:false, error } 都转成 Error 抛出去；响应体不是 JSON 也当失败。 */
      function readJsonResponse(res) {
        return res.text().then(function (text) {
          var doc = null
          if (text) {
            try {
              doc = JSON.parse(text)
            } catch (parseFailure) {
              doc = null
            }
          }
          if (!res.ok || !doc || doc.ok === false) {
            var serverMessage = (doc && doc.error) || ('HTTP ' + res.status)
            /**
             * 0.6.7：宿主重启后令牌轮换 → 旧页面所有请求 401。
             * 本地明明有令牌却还被拒，唯一可执行的下一步就是刷新页面。
             */
            if (isPluginTokenFailure(res.status, serverMessage)) {
              throw new Error(readHttpToken() ? tokenRotatedMessage() : tokenMissingMessage())
            }
            throw new Error(serverMessage)
          }
          return doc
        })
      }

      /**
       * 统一出口：GET 不带自定义头，POST 一律 content-type + x-dsh-mcloud。
       * 非 2xx 与 { ok:false, error } 都转成 Error 抛出去。
       */
      /**
       * 客户端请求超时（比宿主的 25s 稍长，让宿主先报错）。
       *
       * 没有超时的话，一旦某个请求挂住（浏览器层面卡死、代理断了），
       * `listLoading` 会永久停在 true —— 而「加载更多」的守卫是
       * `if (listLoading) return`，于是列表从此再也不会续加载，
       * 用户滚到底就彻底卡住。大目录最容易撞上这个。
       */
      var CLIENT_TIMEOUT_MS = 30 * 1000

      function requestJson(method, path, body) {
        var token = readHttpToken()
        if (!token) {
          return Promise.reject(new Error(tokenMissingMessage()))
        }
        var init = {
          method: method,
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { [HTTP_TOKEN_HEADER]: token },
        }
        if (method === 'POST') {
          init.headers['content-type'] = 'application/json'
          init.headers['x-dsh-mcloud'] = '1'
          init.body = JSON.stringify(body || {})
        }
        try {
          if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
            init.signal = AbortSignal.timeout(CLIENT_TIMEOUT_MS)
          }
        } catch (failure) {
          /* 老浏览器没有 AbortSignal.timeout，退化成不超时 */
        }
        return fetch(BASE + path, init).then(readJsonResponse).catch(function (failure) {
          /**
           * 有些环境（反代 / 旧宿主）会回 401 但响应体不是 JSON 或没有 error 字段，
           * readJsonResponse 退化成 "HTTP 401" —— 这里再兜一层，仍然给刷新提示。
           */
          var message = messageOf(failure)
          if (/^HTTP 401\b/.test(message)) {
            throw new Error(readHttpToken() ? tokenRotatedMessage() : tokenMissingMessage())
          }
          throw failure
        })
      }

      var api = {
        status: function () {
          return requestJson('GET', '/status')
        },
        auth: function (authorization, userDomainId) {
          return requestJson('POST', '/auth', { authorization: authorization, userDomainId: userDomainId })
        },
        /** 账号密码登录：密码只在这一跳里出现，Host 回 { ok, accountMasked, quota, quotaError, rememberPassword }。 */
        login: function (account, password, rememberPassword) {
          return requestJson('POST', '/login', {
            account: account,
            password: password,
            rememberPassword: rememberPassword === true,
          })
        },
        /** 本机是否存过密码（密码本身永远不回传，只回脱敏账号）。 */
        loginSaved: function () {
          return requestJson('GET', '/login/saved')
        },
        /** 扫码登录：开始 / 查进度 / 取消。 */
        scanStart: function () {
          return requestJson('POST', '/scan/start', {})
        },
        scanStatus: function () {
          return requestJson('GET', '/scan/status')
        },
        scanCancel: function () {
          return requestJson('POST', '/scan/cancel', {})
        },
        clearAuth: function () {
          return requestJson('POST', '/auth/clear', {})
        },
        list: function (parentFileId, cursor, pageSize, options) {
          var opts = options || {}
          var query =
            '/list?parentFileId=' + encodeURIComponent(parentFileId || '/') +
            '&cursor=' + encodeURIComponent(cursor || '')
          // 「这个目录有没有子文件夹」的探测用 pageSize，越大一次看得越全。
          if (pageSize) query += '&pageSize=' + encodeURIComponent(String(pageSize))
          /**
           * 宿主默认不吃缓存（见 Host /list 的注释）；只有明确要「回访秒开」才传 cache=1。
           *
           * `refresh=1` 是**给老版本宿主**用的：0.3.x 的 /list 只有看到 refresh=1
           * 才会绕过它那层 60 秒 LRU。带上它对 0.4.x 无害（新宿主只认 cache=1）。
           * 这样即使宿主进程还是旧代码，用户点刷新 / 上传完成后也能看到新内容 ——
           * 不至于「插件和宿主版本错开」时功能就废掉。
           */
          if (opts.force) query += '&refresh=1'
          else if (opts.cache) query += '&cache=1'
          return requestJson('GET', query)
        },
        /** 按文件名搜索：Host 端会从 parentFileId 往下走若干层。 */
        search: function (options) {
          var opts = options || {}
          return requestJson(
            'GET',
            '/search?keyword=' + encodeURIComponent(opts.keyword || '') +
              '&parentFileId=' + encodeURIComponent(opts.parentFileId || '/')
          )
        },
        /** 弹宿主机的系统「选择文件夹」对话框（选下载目录用）。 */
        pickDir: function () {
          return requestJson('POST', '/pick-dir', {})
        },
        mkdir: function (parentFileId, name) {
          return requestJson('POST', '/mkdir', { parentFileId: parentFileId, name: name })
        },
        /**
         * 「上传文件夹」专用：按相对路径把远端目录逐层建出来（Host 端会复用已存在的同名目录），
         * 回 { ok:true, fileId } —— fileId 是 path 最末一层那个目录的 id。
         */
        mkdirPath: function (parentFileId, path) {
          return requestJson('POST', '/mkdir-path', { parentFileId: parentFileId, path: path })
        },
        rename: function (fileId, name) {
          return requestJson('POST', '/rename', { fileId: fileId, name: name })
        },
        move: function (fileIds, toParentFileId) {
          return requestJson('POST', '/move', { fileIds: fileIds, toParentFileId: toParentFileId })
        },
        /** 复制（0.6.0 命令栏）：服务端是异步任务，宿主会等它到 Succeed 才回。 */
        copy: function (fileIds, toParentFileId) {
          return requestJson('POST', '/copy', { fileIds: fileIds, toParentFileId: toParentFileId })
        },
        /**
         * 查一次复制任务状态（0.6.1 问题 2）。
         *
         * 大文件夹复制会超过宿主那 15 秒等待，`/copy` 会回 `{ settled:false, taskId }`。
         * 界面必须接着问这条，直到 status 是 Succeed / Failed —— 超时不等于成功。
         */
        copyStatus: function (taskId) {
          return requestJson('POST', '/copy/status', { taskId: taskId })
        },
        /** 创建分享链接（0.6.0）：回 { url, code, withPassword, periodDays }。 */
        share: function (fileId, name, type, options) {
          var opts = options || {}
          return requestJson('POST', '/share', {
            fileId: fileId,
            name: name,
            type: type,
            withPassword: opts.withPassword !== false,
            periodDays: Number(opts.periodDays) || 0,
          })
        },
        /** 0.6.5 问题 8：列「我的分享」（我分享的 / 分享给我的）。 */
        shareList: function (qryType, offset, limit) {
          var query = '/share/list?qryType=' + encodeURIComponent(String(qryType || 1)) +
            '&offset=' + encodeURIComponent(String(offset || 0)) +
            '&limit=' + encodeURIComponent(String(limit || 50))
          return requestJson('GET', query)
        },
        /** 0.6.5 问题 8：取消分享（按 linkId）。 */
        shareCancel: function (linkIds) {
          var ids = Array.isArray(linkIds) ? linkIds : [linkIds]
          return requestJson('POST', '/share/cancel', { linkIds: ids })
        },
        /** 0.6.8 新功能：查看分享内容（粘贴链接 → 列出文件/文件夹）。 */
        shareInfo: function (link, passwd, pCaID) {
          var query = '/share/info?link=' + encodeURIComponent(String(link || '')) +
            '&passwd=' + encodeURIComponent(String(passwd || '')) +
            '&pCaID=' + encodeURIComponent(String(pCaID || 'root'))
          return requestJson('GET', query)
        },
        /** 0.6.8 新功能：把分享里选中的项转存到 toParentFileId。 */
        shareSave: function (payload) {
          var body = payload || {}
          return requestJson('POST', '/share/save', {
            link: String(body.link || ''),
            passwd: String(body.passwd || ''),
            ownerAccount: String(body.ownerAccount || ''),
            needPassword: body.needPassword === true,
            name: String(body.name || ''),
            toParentFileId: String(body.toParentFileId || '/'),
            contentIds: Array.isArray(body.contentIds) ? body.contentIds : [],
            catalogIds: Array.isArray(body.catalogIds) ? body.catalogIds : [],
          })
        },
        /** 让宿主打开「下载文件所在文件夹」（第 3 条）。只发目录，不发任何本机绝对路径之外的字段。 */
        /**
         * 让宿主在资源管理器里打开「下载文件所在文件夹」（第 3 条）。
         *
         * 🔴 路径是 `reveal-download-folder`，**不是** `download-folder` ——
         * 后者 0.3.x 起就是「把网盘里的文件夹下载到本地」，同名会把那条吃掉。
         */
        openDownloadFolder: function (dir) {
          return requestJson('POST', '/reveal-download-folder', { dir: dir || '' })
        },
        remove: function (fileIds) {
          return requestJson('POST', '/remove', { fileIds: fileIds })
        },
        link: function (fileId) {
          return requestJson('POST', '/link', { fileId: fileId })
        },
        /**
         * 下面三个传输接口都是「200 + jobId」的异步任务：失败（含没授权）也会先回 200，
         * 之后才在任务里变成 state:'error' —— 所以真正的错误提示在传输面板上，不在 catch 里。
         */
        upload: function (localPath, parentFileId, name, parentPath) {
          var body = { localPath: localPath, parentFileId: parentFileId }
          if (name) body.name = name
          // 展示用路径：只为「传输记录 → 定位」时给面包屑提供那一级的名字。
          if (parentPath) body.parentPath = parentPath
          return requestJson('POST', '/upload', body)
        },
        /** 整个本机文件夹交给 Host 扫描上传（POST /upload-folder → jobId）。 */
        uploadFolder: function (localPath, parentFileId, parentPath) {
          var body = { localPath: localPath, parentFileId: parentFileId }
          if (parentPath) body.parentPath = parentPath
          return requestJson('POST', '/upload-folder', body)
        },
        /**
         * 拖拽上传：body 是文件原始字节，不是 JSON —— 所以只能用 XMLHttpRequest
         * （fetch 拿不到「浏览器 → Host」这一段的上行进度）。
         * 成功 = HTTP 200 + { ok:true, jobId, name }；失败按 { ok:false, error } 抛出去。
         */
        uploadBody: function (file, parentFileId, onProgress, parentPath, onAbortReady) {
          return new Promise(function (resolve, reject) {
            // 0.6.5：没令牌就不发请求（宿主会 401，但没必要白跑一趟）
            var token = readHttpToken()
            if (!token) {
              reject(new Error(tokenMissingMessage()))
              return
            }
            var name = file && file.name ? String(file.name) : 'upload.bin'
            var url = BASE + '/upload-body?name=' + encodeURIComponent(name) +
              '&parentFileId=' + encodeURIComponent(parentFileId || '/')
            if (parentPath) url += '&parentPath=' + encodeURIComponent(parentPath)
            try {
              var xhr = new XMLHttpRequest()
              xhr.open('POST', url)
              xhr.setRequestHeader('content-type', 'application/octet-stream')
              xhr.setRequestHeader('x-dsh-mcloud', '1')
              xhr.setRequestHeader(HTTP_TOKEN_HEADER, token)
              /**
               * 0.6.3：把「中止这一发 XHR」的办法交出去。
               *
               * 「浏览器 → 宿主」这一段还没挂上宿主任务，所以进度卡上的「中止」
               * 没有 jobId 可发 —— 只能直接 abort 这个 XHR。谁起的这一行谁负责
               * 拿到这个函数（见 uploadDroppedFile 里的 abortRef）。
               */
              if (typeof onAbortReady === 'function') {
                try {
                  onAbortReady(function () {
                    try {
                      xhr.abort()
                    } catch (failure) {
                      logWarn('abort upload xhr failed', failure)
                    }
                  })
                } catch (failure) {
                  logWarn('register upload abort failed', failure)
                }
              }
              if (xhr.upload && typeof onProgress === 'function') {
                xhr.upload.onprogress = function (event) {
                  if (!event || !event.lengthComputable) return
                  var total = Number(event.total) || 0
                  if (total <= 0) return
                  var loaded = Math.max(0, Number(event.loaded) || 0)
                  var percent = Math.min(100, Math.max(0, (loaded / total) * 100))
                  try {
                    // 0.6.2：把真实字节一起给出去 —— 进度卡要显示「x MB / y MB · 速率」
                    onProgress(percent, loaded, total)
                  } catch (failure) {
                    logWarn('upload progress handler failed', failure)
                  }
                }
              }
              xhr.onload = function () {
                var doc = null
                try {
                  doc = JSON.parse(xhr.responseText)
                } catch (parseFailure) {
                  doc = null
                }
                if (xhr.status !== 200 || !doc || doc.ok === false) {
                  var serverMessage = (doc && doc.error) || ('HTTP ' + xhr.status)
                  if (isPluginTokenFailure(xhr.status, serverMessage)) {
                    reject(new Error(readHttpToken() ? tokenRotatedMessage() : tokenMissingMessage()))
                    return
                  }
                  reject(new Error(serverMessage))
                  return
                }
                resolve(doc)
              }
              xhr.onerror = function () {
                reject(new Error('network error'))
              }
              xhr.onabort = function () {
                reject(new Error('upload aborted'))
              }
              xhr.send(file)
            } catch (failure) {
              reject(failure instanceof Error ? failure : new Error(messageOf(failure)))
            }
          })
        },
        download: function (fileId, localPath, name) {
          var body = { fileId: fileId, localPath: localPath }
          if (name) body.name = name
          return requestJson('POST', '/download', body)
        },
        downloadFolder: function (folderId, localPath, name, mode) {
          var body = { folderId: folderId, localPath: localPath }
          if (name) body.name = name
          if (mode) body.mode = mode
          return requestJson('POST', '/download-folder', body)
        },
        cancelTransfer: function (jobId) {
          return requestJson('POST', '/transfer/cancel', { jobId: jobId })
        },
        /**
         * 删掉一条任务写到一半的残留（0.6.3）。
         *
         * 分两条路由，因为动的东西不一样：
         *   · `/transfer/cleanup`        只删本地 `.part-xxxx` 临时文件；
         *   · `/transfer/cleanup-remote` 删网盘上没传完的半截文件（会改云端内容）。
         *
         * 界面上是同一个「删除」按钮，点一次两条都走 —— 用户的心智是
         * 「把这半次传输清干净」，不该逼他分两次点。
         */
        cleanupTransfer: function (jobId) {
          return requestJson('POST', '/transfer/cleanup', { jobId: jobId })
        },
        cleanupTransferRemote: function (jobId) {
          return requestJson('POST', '/transfer/cleanup-remote', { jobId: jobId })
        },
        /**
         * 「传输记录 → 定位」：让宿主在系统资源管理器里选中那条记录对应的本机文件。
         * 传 jobId 就够了（宿主拿任务里记下的 localPath），也允许直接传 localPath。
         *
         * 0.4.0：宿主会先复核「这个文件还在不在原位」，不在就回 400 + 明确的错误文案 ——
         * 这正是用户要的「移动了位置就显示无法定位」。
         */
        reveal: function (jobId, localPath) {
          var body = {}
          if (jobId) body.jobId = jobId
          if (localPath) body.localPath = localPath
          return requestJson('POST', '/reveal', body)
        },
        /**
         * 传输记录列表。
         *
         * 0.4.0 起按「上传 / 下载」分家 + 分页（记录永不删除，可能几百条）。
         * options: { family:'upload'|'download', offset, limit }
         */
        transfers: function (options) {
          var opts = options || {}
          var query = '/transfers'
          var parts = []
          if (opts.family) parts.push('family=' + encodeURIComponent(opts.family))
          if (opts.offset) parts.push('offset=' + encodeURIComponent(String(opts.offset)))
          if (opts.limit) parts.push('limit=' + encodeURIComponent(String(opts.limit)))
          if (parts.length) query += '?' + parts.join('&')
          return requestJson('GET', query)
        },
        transfer: function (jobId) {
          return requestJson('GET', '/transfers?jobId=' + encodeURIComponent(jobId))
        },
        /** 让宿主复核「这条记录还能不能定位」（文件是否被移动/删除）。 */
        checkLocatable: function (jobId) {
          return requestJson('GET', '/transfers/check?jobId=' + encodeURIComponent(jobId))
        },
        /** 让宿主打开「传输记录文件」所在文件夹（记录永不删除，用户自己管理）。 */
        openTransfersFolder: function () {
          return requestJson('POST', '/transfers/open-folder', {})
        },
        /**
         * 删掉一条传输记录（0.4.7）。
         *
         * 🔴 只删记录，**不删文件** —— 网盘上的和本机下载下来的都不动。
         */
        removeTransfer: function (jobId) {
          return requestJson('POST', '/transfers/remove', { jobId: jobId })
        },
        /** 一键删掉一批记录（按 family 分），同样只删记录不删文件。 */
        clearTransfers: function (family) {
          return requestJson('POST', '/transfers/clear', { family: family || '' })
        },
      }

      /**
       * 宿主是不是「老版本」（没有 0.4.0 才有的那几条路由）。
       *
       * 🔴 为什么需要这个：插件的客户端 bundle 和宿主进程是**分开更新**的 ——
       * 换掉 node_modules 里的文件之后，前端会立刻用上新代码，
       * 而宿主进程要重启才会加载新的 index.js。这个窗口里，新客户端会去调
       * /transfers/check、/transfers/open-folder 这些旧宿主根本没有的路由，
       * 落到 DSH 的默认处理器上，用户看到的就是一句 HTTP 404。
       *
       * 所以这里探测一次并记住：老宿主就降级到「能用的那条路」，
       * 而不是把 404 糊到用户脸上。等用户重启 DSH 就自动恢复全部功能。
       */
      var hostCapabilities = { checked: false, locatable: true, recordsFolder: true, share: true, copy: true }

      function detectHostCapabilities() {
        if (hostCapabilities.checked) return Promise.resolve(hostCapabilities)
        hostCapabilities.checked = true
        return api
          .checkLocatable('__probe__')
          .then(function () {
            // 能回来（哪怕是 404 job not found 的 JSON）就说明路由存在。
            return hostCapabilities
          })
          .catch(function (failure) {
            var message = messageOf(failure)
            // 「HTTP 404」是 DSH 默认处理器回的，说明这条路由压根没注册。
            if (/HTTP 404|HTTP 401/.test(message)) {
              hostCapabilities.locatable = false
              hostCapabilities.recordsFolder = false
              // 0.6.0 的两条新路由同样可能缺席（新前端 + 旧宿主）
              hostCapabilities.share = false
              hostCapabilities.copy = false
              logWarn('host is older than 0.4.0, degrading', message)
            }
            return hostCapabilities
          })
      }

      /**
       * 0.6.0 的三条新路由在「新前端 + 旧宿主」窗口里会 404。
       *
       * 这里不是靠 detectHostCapabilities 提前探（那要多打两次请求），
       * 而是**撞到 404 就地降级**：第一次失败就把能力标记成 false，
       * 之后按钮直接给出「重启 DSH 后可用」，不再让用户反复看到 HTTP 404。
       *
       * 为什么值得单独写一个：分享 / 复制是这一版的卖点，撞 404 时用户
       * 百分之百会以为是功能坏了，而不是「你还没重启」。
       */
      function noteHostGap(kind, failure) {
        var message = messageOf(failure)
        if (!/HTTP 404|HTTP 401|not found/.test(message)) return false
        if (kind === 'share') hostCapabilities.share = false
        else if (kind === 'copy') hostCapabilities.copy = false
        logWarn('host route missing, degrading: ' + kind, message)
        return true
      }

      // ---------------------------------------------------------------- 小组件
      function KeyValue(props) {
        return h('div', { className: 'mc-kv' },
          h('span', { className: 'mc-kvLabel' }, props.label),
          h('span', { className: 'mc-kvValue' }, props.value)
        )
      }

      // ---------------------------------------------------------------- 面板
      function createPanel(t) {
        /** 客户端目录缓存的有效期：比 Host 端（60s）宽松一点，因为这里只负责「秒开」。 */
        var LISTING_CACHE_TTL_MS = 5 * 60 * 1000
        /**
         * 0.6.7：跨标签页保留的「面板级」缓存与状态快照。
         *
         * DSH 的 conversation.view 槽位只渲染当前选中的页签，切到别的页签再切回来
         * 组件会卸载重挂 —— 以前所有 React.useRef / 闭包变量都跟着清零，于是：
         *   · 左树每个文件夹的「有没有下级」要重新探测一遍（箭头慢慢才出来）；
         *   · 右侧目录列表与子目录缓存没了，回访要重新等一次网络；
         *   · status 初值又是 null，先闪一段「加载中…」才去等 /status 的远程往返。
         *
         * 把这几样提升到 createPanel 这一层（factory 只执行一次，随页面存活）：
         *   · 只放「非敏感」的目录列表 / 折叠结论 / status 快照（不含凭据、不含令牌）；
         *   · 清除授权、检出未授权、401 令牌轮换、切换账号时统一清空，不串号。
         */
        var sharedPanel = {
          listingCache: {},
          folderChildrenCache: {},
          folderChildrenInflight: {},
          kidProbeCache: Object.create(null),
          kidProbeInflight: Object.create(null),
          lastStatus: null,
        }

        function clearSharedPanelCaches() {
          sharedPanel.listingCache = {}
          sharedPanel.folderChildrenCache = {}
          sharedPanel.folderChildrenInflight = {}
          sharedPanel.kidProbeCache = Object.create(null)
          sharedPanel.kidProbeInflight = Object.create(null)
        }

        function clearSharedPanelAll() {
          sharedPanel.lastStatus = null
          clearSharedPanelCaches()
        }

        return function MobileCloudPanel() {
          // 状态卡
          var statusState = React.useState(function () {
            return sharedPanel.lastStatus ? sharedPanel.lastStatus : null
          })
          var status = statusState[0]
          var setStatusRaw = statusState[1]
          /** 所有 status 更新都走这里；跨标签快照在下面的 effect 里按最终 status 同步。 */
          var setStatus = setStatusRaw;
          React.useEffect(function () {
            // 只保留已授权状态；退出 / 未授权 / 401 立即清掉，绝不把旧账号状态留给下一次挂载
            sharedPanel.lastStatus = status && status.authorized ? status : null
          }, [status])
          var statusErrorState = React.useState('')
          var statusError = statusErrorState[0]
          var setStatusError = statusErrorState[1]
          var statusLoadingState = React.useState(function () {
            return !(sharedPanel.lastStatus && sharedPanel.lastStatus.authorized)
          })
          var statusLoading = statusLoadingState[0]
          var setStatusLoading = statusLoadingState[1]
          /**
           * 🔴 第三轮 第 3 / 7 条的真凶：`authorized` 被**声明在使用之后**。
           *
           * 这个组件函数体里 declared 的是 `var authorized = ...`（在 3372 行附近，
           * 也就是所有 hook 都排完之后）。而 `useEffect` 的依赖数组 `[authorized]`
           * 在 3272 行就求值了 —— 那时 `var` 声明还没执行到，值是 `undefined`。
           *
           * 后果：这个 effect 的依赖**永远是 undefined**，所以：
           *   · 首次渲染 `authorized` 还是 false（status 没回来），effect 早退；
           *   · status 回来、`authorized` 变成 true，依赖数组比较 `[undefined]` vs `[undefined]`
           *     —— 没变化，effect **再也不会重跑**。
           *
           * 于是 `mainNarrow` 永远停在 false，`mc-narrow` 从来没被挂上过：
           * 窄面板里「修改时间」列不收起，四列硬挤在 377px 里，
           * 名称列被压到 120px、时间列整段溢出到面板外 ——
           * 用户看到的就是「大小右边那条竖线挡住时间」「多选右边的线压住文件名」。
           *
           * 修法：把「已授权」提到最前面，紧跟 status 状态声明。
           * 这样同名的 `var` 声明（后面那行）变成一次无害的重复赋值，
           * 而所有 effect 在求值依赖数组时拿到的都是**当前这一帧的真值**。
           */
          var authorized = !!(status && status.authorized)
          // 授权表单
          var authValueState = React.useState('')
          var authValue = authValueState[0]
          var setAuthValue = authValueState[1]
          var udValueState = React.useState('')
          var udValue = udValueState[0]
          var setUdValue = udValueState[1]
          var authBusyState = React.useState(false)
          var authBusy = authBusyState[0]
          var setAuthBusy = authBusyState[1]
          var authErrorState = React.useState('')
          var authError = authErrorState[0]
          var setAuthError = authErrorState[1]
          var authNoticeState = React.useState('')
          var authNotice = authNoticeState[0]
          var setAuthNotice = authNoticeState[1]
          var reauthOpenState = React.useState(false)
          var reauthOpen = reauthOpenState[0]
          var setReauthOpen = reauthOpenState[1]
          // 登录页：'scan' = 扫码登录，'login' = 账号密码
          var authTabState = React.useState('scan')
          var authTab = authTabState[0]
          var setAuthTab = authTabState[1]
          var loginAccountState = React.useState('')
          var loginAccount = loginAccountState[0]
          var setLoginAccount = loginAccountState[1]
          var loginPasswordState = React.useState('')
          var loginPassword = loginPasswordState[0]
          var setLoginPassword = loginPasswordState[1]
          var rememberPasswordState = React.useState(false)
          var rememberPassword = rememberPasswordState[0] // 默认不勾：密码只在登录时用一次
          var setRememberPassword = rememberPasswordState[1]
          var loginBusyState = React.useState(false)
          var loginBusy = loginBusyState[0]
          var setLoginBusy = loginBusyState[1]
          var loginErrorState = React.useState('')
          var loginError = loginErrorState[0]
          var setLoginError = loginErrorState[1]
          var loginNoticeState = React.useState('')
          var loginNotice = loginNoticeState[0]
          var setLoginNotice = loginNoticeState[1]
          var showPasswordState = React.useState(false)
          var showPassword = showPasswordState[0]
          var setShowPassword = showPasswordState[1]
          var savedHintState = React.useState('')
          var savedHint = savedHintState[0]
          var setSavedHint = savedHintState[1]

          // ------------------------------------------------------ 扫码登录状态
          // idle = 没开始；launching/waiting = 进行中；done = 成功；error/cancelled = 结束
          var scanStateState = React.useState({ state: 'idle', phase: 'idle', message: '' })
          var scanState = scanStateState[0]
          var setScanState = scanStateState[1]
          var scanTimerRef = React.useRef(null)

          /** 停止轮询扫码进度。 */
          function stopScanPolling() {
            if (scanTimerRef.current !== null) {
              try {
                clearInterval(scanTimerRef.current)
              } catch (failure) {
                /* 已经清过 */
              }
              scanTimerRef.current = null
            }
          }

          /** 轮询 /scan/status，直到结束态。 */
          function startScanPolling() {
            stopScanPolling()
            var tick = function () {
              api.scanStatus()
                .then(function (doc) {
                  if (!doc || doc.ok !== true) return
                  setScanState({
                    state: doc.state || 'idle',
                    phase: doc.phase || 'idle',
                    message: doc.message || '',
                    // 二维码图片由宿主出（宿主里才有二维码编码库），前端只负责画
                    qrDataUrl: typeof doc.qrDataUrl === 'string' ? doc.qrDataUrl : '',
                    expiresAt: Number(doc.expiresAt) || 0,
                  })
                  if (doc.state === 'done') {
                    stopScanPolling()
                    // 扫码成功后刷新整个面板：状态、容量、文件列表
                    loadStatus().then(function () { reload() })
                  } else if (doc.state === 'error' || doc.state === 'cancelled' || doc.state === 'expired') {
                    stopScanPolling()
                  }
                })
                .catch(function (failure) {
                  logWarn('scan status failed', failure)
                })
            }
            tick()
            // 1 秒一刷：宿主那边是 2 秒问一次上游，这里比它快一点，
            // 界面上的「已扫码 / 还剩 N 秒」才不会一顿一顿的。
            scanTimerRef.current = setInterval(tick, 1000)
          }

          /** 开始扫码登录（0.6.0：宿主自己开二维码会话，不拉浏览器）。 */
          function beginScan() {
            setLoginError('')
            setLoginNotice('')
            setScanState({ state: 'starting', phase: 'starting', message: '', qrDataUrl: '', expiresAt: 0 })
            api.scanStart()
              .then(function (doc) {
                if (doc && doc.ok === false) {
                  setScanState({ state: 'error', phase: 'error', message: doc.error || '', qrDataUrl: '', expiresAt: 0 })
                  setLoginError(doc.error || '')
                  return
                }
                // 宿主已经开跑：先把它这一次的回包画上去，再开始轮询
                if (doc && doc.state) {
                  setScanState({
                    state: doc.state || 'starting',
                    phase: doc.phase || 'starting',
                    message: doc.message || '',
                    qrDataUrl: typeof doc.qrDataUrl === 'string' ? doc.qrDataUrl : '',
                    expiresAt: Number(doc.expiresAt) || 0,
                  })
                }
                startScanPolling()
              })
              .catch(function (failure) {
                const detail = messageOf(failure)
                setScanState({ state: 'error', phase: 'error', message: detail, qrDataUrl: '', expiresAt: 0 })
                setLoginError(t('actFailed', { detail: detail }))
                logWarn('scan start failed', failure)
              })
          }

          /** 取消扫码（同时让宿主把会话收掉，别留一个还在轮询的定时器）。 */
          function cancelScan() {
            api.scanCancel()
              .then(function () {
                setScanState({ state: 'cancelled', phase: 'cancelled', message: '', qrDataUrl: '', expiresAt: 0 })
              })
              .catch(function () { /* 忽略 */ })
            stopScanPolling()
          }

          // 面板卸载时别留下定时器
          React.useEffect(function () {
            return function () { stopScanPolling() }
          }, [])

          // ================================================================
          // 0.6.0 命令栏：剪贴板（剪切 / 复制 / 粘贴）+ 浏览历史（← →）
          // ================================================================
          /**
           * 剪贴板：`{ mode:'copy'|'cut', items:[{id,name,type}], fromDir }`。
           *
           * 🔴 只说「剪贴板」，不提「系统剪贴板」——这里存的是网盘里的 fileId，
           * 和操作系统的文件复制粘贴完全不是一回事。所以：
           *   · 不写 navigator.clipboard（那会把 fileId 塞进用户的系统剪贴板，很怪）；
           *   · 换目录不会清空（这正是「复制 → 去别处粘贴」要的）；
           *   · 剪切是**延迟执行**的：粘贴成功后才把源删掉，粘贴失败源还在。
           */
          var clipboardState = React.useState(null)
          var clipboard = clipboardState[0]
          var setClipboard = clipboardState[1]

          /** 后退 / 前进的历史栈，存的是**整个目录栈快照**（网盘只能按 id 定位）。 */
          var navHistoryRef = React.useRef([])
          var navFutureRef = React.useRef([])
          /** 让「历史变了」能触发一次重渲染（ref 本身不会触发）。 */
          var navTickState = React.useState(0)
          var setNavTick = navTickState[1]

          /**
           * 把「当前目录栈」推入历史。
           *
           * 所有会改变 parentId 的操作都要先调一次（进文件夹 / 点面包屑 / 上一级），
           * 这样 ← 才能退回到刚才那个目录。
           */
          function pushNavHistory() {
            var snapshot = stack.map(function (entry) { return { id: entry.id, name: entry.name } })
            navHistoryRef.current.push(snapshot)
            if (navHistoryRef.current.length > 50) navHistoryRef.current.shift()
            navFutureRef.current = []
            setNavTick(function (previous) { return previous + 1 })
          }

          function goBack() {
            if (!navHistoryRef.current.length) return
            var previous = navHistoryRef.current.pop()
            var current = stack.map(function (entry) { return { id: entry.id, name: entry.name } })
            navFutureRef.current.push(current)
            setStack(previous)
            setNavTick(function (n) { return n + 1 })
          }

          function goForward() {
            if (!navFutureRef.current.length) return
            var next = navFutureRef.current.pop()
            var current = stack.map(function (entry) { return { id: entry.id, name: entry.name } })
            navHistoryRef.current.push(current)
            setStack(next)
            setNavTick(function (n) { return n + 1 })
          }

          /**
           * 把当前选中放进剪贴板。mode: 'copy' | 'cut'
           *
           * 只记 `{id, name, type}` —— 粘贴时按 id 操作，名字只用来做提示。
           * （选中的项由下面的 selectedItems() 统一算，和右键菜单用的是同一个函数。）
           */
          function setClipboardFromSelection(mode) {
            var picked = selectedItems()
            if (!picked.length) {
              showNotice(t('needSelection'), NOTICE_LINGER_MS)
              return
            }
            // 复制中的占位行不能进剪贴板：它的 id 不是真实文件 id，剪了也操作不到
            if (blockPendingRows(picked)) return
            setClipboard({
              mode: mode === 'cut' ? 'cut' : 'copy',
              items: picked.map(function (row) {
                return { id: String(row.id), name: String(row.name || ''), type: row.type === 'folder' ? 'folder' : 'file' }
              }),
              fromDir: String(parentId || '/'),
            })
            showNotice(
              t(mode === 'cut' ? 'clipboardCut' : 'clipboardCopy', { count: picked.length }),
              NOTICE_LINGER_MS,
            )
          }

          /**
           * 粘贴到当前目录。
           *
           * 两条路：
           *   · copy → POST /copy（服务端 batchCopy，宿主等到 Succeed 才回）；
           *   · cut  → POST /move（挪过去），成功后把源从剪贴板里去掉。
           *
           * 失败时**不动剪贴板**，用户可以换个目录再粘。
           *
           * 🔴 0.6.1 问题 1：复制的预置行**不能复用源文件 id**。
           *
           * 0.6.0 把源行原样（同一个 id、同一个名字）预置进目标目录，还登记进
           * optimisticMovedRef；但服务端 batchCopy 生成的副本是新 id。于是粘贴后
           * 8 秒内对那一行点重命名 / 删除 / 移动 / 分享，操作的全是**原文件**；
           * 同目录复制时那行还会被按 id 去重，看起来像没粘上。
           *
           * 现在改成占位 id（`copy-pending-…`）：
           *   · 占位行是不可操作的（见 isPendingRow / 各操作的入口守卫）；
           *   · 服务端任务 Succeed 后，用服务端列表里的**真实副本行**替换占位行，
           *     所以列表回来后那行的 id 就是服务端副本的 id；
           *   · 同目录复制也不会被去重（占位 id 是唯一的）。
           *
           * 🔴 0.6.1 问题 2：`settled:false` 不再当成功。
           *
           * 宿主最多等 15 秒；大文件夹复制会超时返回 `{ settled:false, taskId }`。
           * 这时界面显示「仍在复制中」，并接着用 /copy/status 轮询到终态：
           * 只有 Succeed 才说「已粘贴」，Failed 明确报错并撤掉占位行。
           */
          function pasteClipboard() {
            var clip = clipboard
            if (!clip || !Array.isArray(clip.items) || !clip.items.length) {
              showNotice(t('clipboardEmpty'), NOTICE_LINGER_MS)
              return
            }
            var target = String(parentId || '/')
            // 同一个目录粘贴：复制没必要（等于原地建副本），剪切更是空操作
            if (clip.mode === 'cut' && clip.fromDir === target) {
              showNotice(t('pasteSameDir'), NOTICE_LINGER_MS)
              return
            }
            var ids = clip.items.map(function (row) { return row.id })
            setBusy(true)
            setListError('')
            showNotice(t('pasteBusy'), 0)

            /**
             * 🔴 第二轮 第 3 条：「剪切到另一个文件夹需要手动点击刷新才能显示」。
             *
             * 根因和 0.5.4 那批 bug 是同一个：139 的**索引滞后** ——
             * /move 返回之后马上 /list，很可能还是移动前的数据。
             * 上一版这里只做了「作废缓存 + reload()」，于是：
             *   · 服务端还没跟上 → reload 拿回旧列表 → 用户看到的还是原样；
             *   · 必须再点一次刷新（几十秒后索引好了）才显示。
             *
             * 现在照 0.5.5 转移面板那套**乐观更新**来：
             *   ① 请求发出**之前**就把源行摘掉、把行预置进目标目录缓存；
             *   ② 8 秒抑制窗口内，任何拉回来的列表都要再过滤/并入一遍
             *      （复制用的占位行不受这个窗口限制，见 mergeOptimisticallyMoved）；
             *   ③ 失败则整批放回原位并报错。
             *
             * 注意「剪切」是移动语义（源要消失）；「复制」只往目标目录加一份。
             */
            var sources = clip.items.map(function (row) {
              return {
                id: row.id,
                name: row.name,
                type: row.type === 'folder' ? 'folder' : 'file',
              }
            })
            var previousRows = sources.slice()
            /** 复制用的占位行（id 是 copy-pending-…，不是源 id）。 */
            var placeholderRows = sources.map(function (row) {
              return {
                id: COPY_PENDING_PREFIX + nextCopyPendingId(),
                name: row.name,
                type: row.type,
                pending: true,
                sourceId: row.id,
              }
            })
            var placeholderIds = placeholderRows.map(function (row) { return row.id })
            /** 复制前目标目录已知的 id（用来事后认领服务端生成的副本行）。 */
            var knownBefore = clip.mode === 'cut' ? null : knownRowIdsIn(target)

            // ① 先动本地（不等网络）
            if (clip.mode === 'cut') {
              // 剪切：源目录里立刻消失，目标目录里立刻出现
              dropMovedFromLocalLists(ids, target, previousRows)
            } else {
              // 复制：源不动，只把**占位行**预置进目标目录
              mergeRowsIntoLocalCache(target, placeholderRows)
            }

            var request = clip.mode === 'cut'
              ? api.move(ids, target)
              : api.copy(ids, target)
            request
              .then(function (doc) {
                setBusy(false)
                // 剪切粘贴成功之后，剪贴板就该空了（源已经不在原位）
                if (clip.mode === 'cut') {
                  setClipboard(null)
                  /**
                   * ⚠️ 成功后**不再** reload()。
                   *
                   * 界面已经是最终状态了；再拉一次只会：多一次往返、
                   * 并且可能因为索引滞后把旧数据拉回来、让列表闪一下。
                   * 目标目录的缓存已经在上面预置好了，点进去就是对的。
                   */
                  invalidateTreeKnowledge()
                  loadStatus()
                  showNotice(t('pasteCutDone', { count: ids.length }), NOTICE_LINGER_MS)
                  return
                }
                // 复制：宿主没等到终态 → 还在跑，**绝不能报「已粘贴」**
                if (doc && doc.settled === false && doc.taskId) {
                  showNotice(t('pasteStillRunning'), 0)
                  watchCopyTask(String(doc.taskId), {
                    target: target,
                    placeholderIds: placeholderIds,
                    knownBefore: knownBefore,
                    count: ids.length,
                  })
                  return
                }
                // 已经 Succeed：用服务端列表里的真实副本行替换占位行
                finishCopySuccess(target, placeholderIds, knownBefore, ids.length)
              })
              .catch(function (failure) {
                setBusy(false)
                // 复制粘贴只有「复制」那条路依赖 0.6.0 的新路由 /copy；
                // 剪切走的是 /move（老宿主也有）。所以只对 copy 做降级提示。
                if (clip.mode !== 'cut' && noteHostGap('copy', failure)) {
                  setListError(t('shareUnsupported'))
                  showNotice('')
                  restorePastedLocally(placeholderIds, target, placeholderRows, 'copy')
                  return
                }
                setListError(t('pasteFailed', { detail: messageOf(failure) }))
                showNotice('')
                // ③ 失败回滚（复制回滚的是占位行；剪切回滚的是源行）
                restorePastedLocally(
                  clip.mode === 'cut' ? ids : placeholderIds,
                  target,
                  clip.mode === 'cut' ? previousRows : placeholderRows,
                  clip.mode,
                )
                logWarn('paste failed', failure)
              })
          }

          /**
           * 复制成功：把占位行换成服务端列表里的**真实副本行**。
           *
           * 为什么不能直接 reload 了事：139 有索引滞后，刚 Succeed 时 /list
           * 可能还没有那几行；这时如果先把占位行摘掉，用户会觉得「粘贴的东西没了」。
           *
           * 所以分两步：
           *   ① 前几轮拉得勤（800ms ×5），列表一出现新 id 就换掉占位行；
           *   ② 还没出现就把占位行标成「同步中」（仍然不可操作，id 还是假的），
           *      退到 3 秒一轮接着等；最多等约 1 分钟。
           * 一直等不到才摘掉占位行 + 以服务端为准 —— 绝不留一个永远假的行。
           */
          function finishCopySuccess(target, placeholderIds, knownBefore, count) {
            /** 等下一轮：前 5 轮 800ms（快），之后 3 秒（省请求）。 */
            function nextDelay(round) {
              return round < 4 ? 800 : COPY_SYNC_INTERVAL_MS
            }
            function done(rows, nextCursor) {
              invalidateTreeKnowledge()
              loadStatus()
              showNotice(t('pasteDone', { count: count }), NOTICE_LINGER_MS)
              /**
               * 0.6.5：顺手把目标目录的展示缓存写对。
               *
               * 以前这里只 showNotice，列表改写靠 attempt() 里那一行 applyServerListing；
               * 但缓存里还混着 `pending:true` 的占位行被 mergeOptimisticallyMoved 并回去
               * （那个函数只按 id 去重、不按 pending 过滤），只要有一轮刷新赶在
               * restorePastedLocally 之前读到了这份缓存，界面就会把占位行又画回来 ——
               * 表现是「已粘贴」了但列表里那行还是「复制中」。
               * 现在 done 统一再写一次干净的服务端行，并且把「刚移进去」的登记摘掉。
               */
              if (Array.isArray(rows)) {
                var dest = String(target || '/')
                var bucket = optimisticMovedRef.current[dest]
                if (bucket && Array.isArray(bucket.rows)) {
                  var keep = {}
                  for (var i = 0; i < rows.length; i += 1) {
                    if (rows[i] && rows[i].id) keep[String(rows[i].id)] = true
                  }
                  bucket.rows = bucket.rows.filter(function (row) {
                    return row && row.id && keep[String(row.id)]
                  })
                  if (!bucket.rows.length) delete optimisticMovedRef.current[dest]
                }
                applyServerListing(dest, rows, nextCursor || null)
              }
            }
            function attempt(round) {
              return api.list(target, '', undefined, { force: true })
                .then(function (doc) {
                  var items = Array.isArray(doc && doc.items) ? doc.items : []
                  var fresh = freshRowsIn(items, knownBefore)
                  if (fresh.length) {
                    // 服务端已经列出副本行：用真实 id 替换占位行
                    restorePastedLocally(placeholderIds, target, null, 'copy')
                    done(items, doc && doc.nextCursor)
                    return null
                  }
                  if (round + 1 >= COPY_SYNC_MAX_ROUNDS) {
                    // 索引一直没跟上：摘掉占位行（不能留假行），以服务端为准
                    restorePastedLocally(placeholderIds, target, null, 'copy')
                    refreshDir(target)
                    done()
                    return null
                  }
                  // 第一轮之后标记「同步中」：复制本身已经成功，只是在等索引
                  if (round === 0) markPendingRows(placeholderIds, 'syncing')
                  return new Promise(function (resolve) {
                    var timer = setTimeout(function () {
                      resolve(attempt(round + 1))
                    }, nextDelay(round))
                    copyTimersRef.current.push(timer)
                  })
                })
                .catch(function (failure) {
                  logWarn('copy sync failed', failure)
                  if (round + 1 >= COPY_SYNC_MAX_ROUNDS) {
                    restorePastedLocally(placeholderIds, target, null, 'copy')
                    refreshDir(target)
                    done()
                    return null
                  }
                  return new Promise(function (resolve) {
                    var timer = setTimeout(function () {
                      resolve(attempt(round + 1))
                    }, COPY_SYNC_INTERVAL_MS)
                    copyTimersRef.current.push(timer)
                  })
                })
            }
            return attempt(0)
          }

          /** 列表里「复制前没有的」新行（排除占位 id）。 */
          function freshRowsIn(items, knownBefore) {
            var known = knownBefore || Object.create(null)
            return (Array.isArray(items) ? items : []).filter(function (row) {
              if (!row || !row.id) return false
              if (isPendingRowId(row.id)) return false
              return !known[String(row.id)]
            })
          }

          /** 把占位行标成某个阶段（'copying' / 'syncing'），只影响展示。 */
          function markPendingRows(ids, phase) {
            var wanted = {}
            for (var i = 0; i < ids.length; i += 1) wanted[String(ids[i])] = true
            var buckets = optimisticMovedRef.current
            for (var dir in buckets) {
              if (!Object.prototype.hasOwnProperty.call(buckets, dir)) continue
              var bucket = buckets[dir]
              if (!bucket || !Array.isArray(bucket.rows)) continue
              bucket.rows = bucket.rows.map(function (row) {
                if (!row || !wanted[String(row.id)]) return row
                return Object.assign({}, row, { pending: true, phase: phase })
              })
            }
            setItems(function (previous) {
              var list = Array.isArray(previous) ? previous : []
              return list.map(function (row) {
                if (!row || !wanted[String(row.id)]) return row
                return Object.assign({}, row, { pending: true, phase: phase })
              })
            })
          }

          /** 复制失败（含服务端任务最终 Failed）：撤掉占位行并明确报错。 */
          function failCopyTask(target, placeholderIds, detail) {
            restorePastedLocally(placeholderIds, target, null, 'copy')
            setListError(t('copyTaskFailed', { detail: detail || '服务端复制任务失败' }))
            showNotice('')
            logWarn('copy task failed: ' + String(detail || ''))
          }

          /**
           * 接着轮询一个还在跑的复制任务，直到 Succeed / Failed。
           *
           * 3 秒一次，最多 6 分钟（大文件夹足够）。中途网络错误不算失败，
           * 继续问；实在问不出来就停在「仍在复制中」，让用户自己刷新。
           */
          function watchCopyTask(taskId, info) {
            var attempts = 0
            var maxAttempts = 120
            function schedule() {
              var timer = setTimeout(tick, COPY_STATUS_INTERVAL_MS)
              copyTimersRef.current.push(timer)
              return timer
            }
            function tick() {
              attempts += 1
              api.copyStatus(taskId)
                .then(function (doc) {
                  var status = String((doc && doc.status) || '')
                  if (status === 'Succeed') {
                    finishCopySuccess(info.target, info.placeholderIds, info.knownBefore, info.count)
                    return
                  }
                  if (status === 'Failed') {
                    failCopyTask(info.target, info.placeholderIds, doc && doc.message)
                    return
                  }
                  if (attempts >= maxAttempts) {
                    showNotice(t('pasteStillRunningLong'), 0)
                    return
                  }
                  schedule()
                })
                .catch(function (failure) {
                  if (attempts >= maxAttempts) {
                    showNotice(t('pasteStillRunningLong'), 0)
                    logWarn('copy status polling gave up', failure)
                    return
                  }
                  schedule()
                })
            }
            schedule()
          }

          /** 把一批服务端行落到界面上（目标目录正开着就立刻换掉列表）。 */
          function applyServerListing(target, items, nextCursor) {
            var dest = String(target || '/')
            var rows = (Array.isArray(items) ? items : []).filter(function (row) {
              return row && String(row.id || '').indexOf(COPY_PENDING_PREFIX) !== 0
            })
            writeListingCache(dest, '', { items: rows, nextCursor: nextCursor || null })
            rememberListing(dest, rows)
            writeFolderChildren(dest, rows, nextCursor || null)
            if (dest === String(parentId || '/')) {
              setItems(rows)
              setNextCursor(nextCursor || null)
              setListLoading(false)
              setListError('')
            }
          }

          /** 当前目录之外的目标目录：作废缓存，等用户点进去时以服务端为准。 */
          function refreshDir(target) {
            var dest = String(target || '/')
            if (dest === String(parentId || '/')) return reload()
            delete listingCacheRef.current[cacheKeyOf(dest, '')]
            delete folderChildrenCacheRef.current[dest]
            return Promise.resolve(null)
          }

          /**
           * 目标目录里「已经在界面上 / 缓存里」的 id 集合。
           * 复制前记一份，事后用来分辨哪些行是服务端刚生成的副本。
           */
          function knownRowIdsIn(dir) {
            var dest = String(dir || '/')
            var known = Object.create(null)
            var key = cacheKeyOf(dest, '')
            var hit = listingCacheRef.current[key]
            var list = hit && hit.value && Array.isArray(hit.value.items) ? hit.value.items : null
            if (!list && dest === String(parentId || '/')) list = items
            if (Array.isArray(list)) {
              for (var i = 0; i < list.length; i += 1) {
                if (list[i] && list[i].id) known[String(list[i].id)] = true
              }
            }
            return known
          }

          /**
           * 把几行「预置」进某个目录的客户端缓存（复制粘贴用）。
           *
           * 和 dropMovedFromLocalLists 的差别：那个还要处理「源目录摘掉」，
           * 这个只往目标目录加副本。
           */
          /**
           * 把几行「预置」进某个目录的客户端缓存（复制粘贴用）。
           *
           * 和 dropMovedFromLocalLists 的差别：那个还要处理「源目录摘掉」，
           * 这个只往目标目录加副本。
           *
           * 🔴 0.6.1：复制用的行是**占位行**（`copy-pending-…`），必须原样保留
           * `pending` / `sourceId` 两个标记 —— 渲染靠它画「复制中」、操作入口靠它拒绝。
           */
          function mergeRowsIntoLocalCache(targetId, rows) {
            if (!rows || !rows.length) return
            var dest = String(targetId || '/')
            var normalised = rows.map(function (row) {
              var out = {
                id: row.id,
                name: row.name,
                size: Number(row.size) || 0,
                type: row.type === 'folder' ? 'folder' : 'file',
                updatedAt: row.updatedAt || new Date().toISOString(),
              }
              if (row.pending) out.pending = true
              if (row.sourceId) out.sourceId = String(row.sourceId)
              return out
            })
            // 8 秒内任何 /list 结果都要把这几行并回去（服务端索引滞后）；
            // 占位行不随窗口过期（见 mergeOptimisticallyMoved 的说明）
            var bucket = optimisticMovedRef.current[dest]
            var merged = bucket && Array.isArray(bucket.rows) ? bucket.rows.slice() : []
            var have = {}
            for (var i = 0; i < merged.length; i += 1) if (merged[i] && merged[i].id) have[String(merged[i].id)] = true
            for (var j = 0; j < normalised.length; j += 1) {
              if (!have[String(normalised[j].id)]) merged.push(normalised[j])
            }
            optimisticMovedRef.current[dest] = { at: Date.now(), rows: merged }

            var destKey = cacheKeyOf(dest, '')
            var hit = listingCacheRef.current[destKey]
            if (hit && hit.value && Array.isArray(hit.value.items)) {
              var seen = {}
              var items = hit.value.items.filter(function (row) {
                return !(row && row.id && seen[String(row.id)])
              })
              for (var k = 0; k < normalised.length; k += 1) {
                if (!items.some(function (row) { return row && String(row.id) === String(normalised[k].id) })) {
                  items.unshift(normalised[k])
                }
              }
              listingCacheRef.current[destKey] = {
                at: Date.now(),
                value: { items: items, nextCursor: hit.value.nextCursor || null },
              }
            }
            // 如果用户此刻正站在目标目录：直接把新行插到列表最前面
            if (dest === String(parentId || '/')) {
              setItems(function (previous) {
                var list = Array.isArray(previous) ? previous : []
                var exist = {}
                for (var m = 0; m < list.length; m += 1) if (list[m] && list[m].id) exist[String(list[m].id)] = true
                var add = normalised.filter(function (row) { return !exist[String(row.id)] })
                return add.length ? add.concat(list) : list
              })
            }
          }

          /**
           * 粘贴失败的回滚：把乐观改动撤掉。
           *
           * 剪切失败 → 源应该回来（清抑制窗口 + 从目标目录缓存里摘掉）；
           * 复制失败 → 目标目录里那份副本要摘掉。
           */
          function restorePastedLocally(ids, targetId, rows, mode) {
            var dest = String(targetId || '/')
            // 不管哪种模式，目标目录的「刚移进去」登记都要撤掉
            var bucket = optimisticMovedRef.current[dest]
            if (bucket && Array.isArray(bucket.rows)) {
              var drop = {}
              for (var i = 0; i < ids.length; i += 1) drop[String(ids[i])] = true
              bucket.rows = bucket.rows.filter(function (row) {
                return !(row && row.id && drop[String(row.id)])
              })
              if (!bucket.rows.length) delete optimisticMovedRef.current[dest]
            }
            // 目标目录的展示缓存也摘掉这几行（否则点进去还会看到）
            var destKey = cacheKeyOf(dest, '')
            var hit = listingCacheRef.current[destKey]
            if (hit && hit.value && Array.isArray(hit.value.items)) {
              var drop2 = {}
              for (var j = 0; j < ids.length; j += 1) drop2[String(ids[j])] = true
              listingCacheRef.current[destKey] = {
                at: Date.now(),
                value: {
                  items: hit.value.items.filter(function (row) {
                    return !(row && row.id && drop2[String(row.id)])
                  }),
                  nextCursor: hit.value.nextCursor || null,
                },
              }
            }
            if (mode === 'cut') {
              // 剪切失败：源目录那几行要回来
              restoreMovedLocally(ids)
              return
            }
            // 复制失败：目标目录里如果正开着，把刚插进去的摘掉
            if (dest === String(parentId || '/')) {
              setItems(function (previous) {
                var list = Array.isArray(previous) ? previous : []
                var drop3 = {}
                for (var k = 0; k < ids.length; k += 1) drop3[String(ids[k])] = true
                return list.filter(function (row) {
                  return !(row && row.id && drop3[String(row.id)])
                })
              })
            }
          }

          /**
           * 分享弹层状态。
           *
           * `shareTarget` 为 null = 弹层关着。打开时只记目标项；
           * 链接 / 提取码是点「创建」之后才有的（shareResult）。
           */
          var shareTargetState = React.useState(null)
          var shareTarget = shareTargetState[0]
          var setShareTarget = shareTargetState[1]
          var shareResultState = React.useState(null)
          var shareResult = shareResultState[0]
          var setShareResult = shareResultState[1]
          var shareErrorState = React.useState('')
          var shareError = shareErrorState[0]
          var setShareError = shareErrorState[1]
          var shareBusyState = React.useState(false)
          var shareBusy = shareBusyState[0]
          var setShareBusy = shareBusyState[1]
          /** 分享设置：默认带提取码、7 天有效（和网页端默认一致） */
          var shareWithPwdState = React.useState(true)
          var shareWithPwd = shareWithPwdState[0]
          var setShareWithPwd = shareWithPwdState[1]
          var shareDaysState = React.useState(7)
          var shareDays = shareDaysState[0]
          var setShareDays = shareDaysState[1]

          function openShare(item) {
            if (!item || !item.id) {
              showNotice(t('needSelection'), NOTICE_LINGER_MS)
              return
            }
            // 复制中的占位行不能分享：它的 id 不是服务端真实副本的 id
            if (blockPendingRows([item])) return
            setShareTarget(item)
            setShareResult(null)
            setShareError('')
            setShareBusy(false)
          }

          function closeShare() {
            setShareTarget(null)
            setShareResult(null)
            setShareError('')
            setShareBusy(false)
          }

          function submitShare() {
            var item = shareTarget
            if (!item || !item.id || shareBusy) return
            /**
             * 0.6.5 问题 8：长期分享（periodDays=0）发出后一直有效，直到手动取消。
             * 以前创建时没有任何提醒；现在多一次确认（取消按钮已经在「我的分享」里）。
             */
            if (!(Number(shareDays) > 0)) {
              if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
                if (!window.confirm(t('shareLongTermWarn'))) return
              }
            }
            setShareBusy(true)
            setShareError('')
            setShareResult(null)
            api.share(item.id, item.name, item.type, {
              withPassword: shareWithPwd === true,
              periodDays: Number(shareDays) || 0,
            })
              .then(function (doc) {
                setShareBusy(false)
                setShareResult(doc || {})
              })
              .catch(function (failure) {
                setShareBusy(false)
                // 新前端 + 旧宿主：路由 404 → 明确说「重启后可用」，而不是糊一句 HTTP 404
                if (noteHostGap('share', failure)) {
                  setShareError(t('shareUnsupported'))
                  return
                }
                setShareError(t('shareCreateFailed', { detail: messageOf(failure) }))
                logWarn('share failed', failure)
              })
          }

          /** 把「链接」或「链接 + 提取码」复制到系统剪贴板（这里才是真该进的剪贴板）。 */
          function copyShareText(withCode) {
            var result = shareResult || {}
            var url = String(result.url || '')
            if (!url) return
            var text = withCode && result.code
              ? url + '\n' + t('shareExtractCode') + '：' + result.code
              : url
            copyTextToClipboard(text).then(function () {
              showNotice(t('shareCopied'), NOTICE_LINGER_MS)
            }, function () {
              setListError(t('copyFailed', { path: text }))
            })
          }

          /**
           * 0.6.5 问题 8：「我的分享」列表 + 取消。
           *
           * 之前插件里只能创建分享，查不到也撤不了 —— 长期分享一旦发出去就只能
           * 去 139 网页端删。现在宿主提供 `/share/list` 与 `/share/cancel`，
           * 这里给一个独立弹层：列出链接 / 提取码 / 有效期 / 状态，逐条取消。
           */
          var shareListOpenState = React.useState(false)
          var shareListOpen = shareListOpenState[0]
          var setShareListOpen = shareListOpenState[1]
          var shareListRowsState = React.useState([])
          var shareListRows = shareListRowsState[0]
          var setShareListRows = shareListRowsState[1]
          var shareListTotalState = React.useState(0)
          var shareListTotal = shareListTotalState[0]
          var setShareListTotal = shareListTotalState[1]
          var shareListBusyState = React.useState(false)
          var shareListBusy = shareListBusyState[0]
          var setShareListBusy = shareListBusyState[1]
          /** 正在「加载更多」（区别于首次打开 / 刷新）：只用来给底部按钮换文案。 */
          var shareListAppendingState = React.useState(false)
          var shareListAppending = shareListAppendingState[0]
          var setShareListAppending = shareListAppendingState[1]
          var shareListErrorState = React.useState('')
          var shareListError = shareListErrorState[0]
          var setShareListError = shareListErrorState[1]
          var shareListNoticeState = React.useState('')
          var shareListNotice = shareListNoticeState[0]
          var setShareListNotice = shareListNoticeState[1]
          var shareListTypeState = React.useState(1)
          var shareListType = shareListTypeState[0]
          var setShareListType = shareListTypeState[1]
          var shareCancelBusyState = React.useState('')
          var shareCancelBusy = shareCancelBusyState[0]
          var setShareCancelBusy = shareCancelBusyState[1]
          /** 已从服务端拉取的原始条数（翻页偏移用，见 loadShareList 里的说明）。 */
          var shareListLoadedRef = React.useRef(0)
          /** 请求序号：切页签 / 刷新 / 关闭弹层后，迟到的旧响应一律丢弃（0.6.6）。 */
          var shareListSeqRef = React.useRef(0)

          /** 拉一次分享列表。失败就把原因摆在弹层里，绝不显示成"空列表"。 */
          function loadShareList(qryType, append) {
            var type = qryType === 2 ? 2 : 1
            var adding = append === true
            // 同一时刻只允许一个列表请求：「加载更多」进行中时再点刷新 / 切页签直接忽略，
            // 否则两个响应按到达顺序互相覆盖（旧的先回、新的后回，或反过来）。
            if (shareListBusy) return
            var seq = Number(shareListSeqRef.current || 0) + 1
            shareListSeqRef.current = seq
            /**
             * 🔴 翻页起点必须是**累计条数**，不能是当前行数（0.6.6）。
             *
             * 服务端返回的最后一页可能和已有行有重叠（期间有新分享插入），按 linkId 去重后
             * 行数会小于「已拉取的偏移量」。如果拿行数当偏移，再翻下一页永远卡在同一段。
             * 所以单独记一个 `shareListLoaded`（本次列表已从服务端拉了多少条原始记录）。
             */
            var offset = adding ? (Number(shareListLoadedRef.current) || 0) : 0
            setShareListType(type)
            setShareListBusy(true)
            setShareListAppending(adding)
            setShareListError('')
            setShareListNotice('')
            api.shareList(type, offset, 50)
              .then(function (doc) {
                if (seq !== shareListSeqRef.current) return
                setShareListBusy(false)
                setShareListAppending(false)
                var rows = doc && Array.isArray(doc.shares) ? doc.shares : []
                shareListLoadedRef.current = (adding ? offset : 0) + rows.length
                setShareListRows(function (previous) {
                  if (!adding) return rows
                  // 追加下一页：按 linkId 去重（翻页期间有新分享时服务端可能把同一条挤到下一页）
                  var seen = {}
                  var merged = []
                  ;(Array.isArray(previous) ? previous : []).concat(rows).forEach(function (row) {
                    var id = row && row.linkId ? String(row.linkId) : ''
                    if (id && seen[id]) return
                    if (id) seen[id] = true
                    merged.push(row)
                  })
                  return merged
                })
                var reported = doc ? Number(doc.total) : 0
                setShareListTotal(Number.isFinite(reported) && reported > 0 ? reported : (adding ? Number(shareListLoadedRef.current) || 0 : rows.length))
              })
              .catch(function (failure) {
                if (seq !== shareListSeqRef.current) return
                setShareListBusy(false)
                setShareListAppending(false)
                if (!adding) {
                  setShareListRows([])
                  setShareListTotal(0)
                  shareListLoadedRef.current = 0
                }
                if (noteHostGap('share', failure)) {
                  setShareListError(t('shareListUnsupported'))
                  return
                }
                setShareListError(t('shareListFailed', { detail: messageOf(failure) }))
                logWarn('share list failed', failure)
              })
          }

          function openShareList() {
            setShareListOpen(true)
            resetShareView()
            setShareListRows([])
            setShareListTotal(0)
            shareListLoadedRef.current = 0
            // 打开时总是重新拉：分享可能在网页端刚被删掉
            loadShareList(shareListType === 2 ? 2 : 1)
          }

          function closeShareList() {
            shareListSeqRef.current = Number(shareListSeqRef.current || 0) + 1
            // 若正开着「选择保存到的文件夹」树面板（分享转存用），一并关掉，避免留下孤儿浮层
            if (movePurpose === 'share-save' && moveOpen) closeMovePicker()
            resetShareView()
            setShareListOpen(false)
            setShareListRows([])
            setShareListTotal(0)
            shareListLoadedRef.current = 0
            setShareListBusy(false)
            setShareListAppending(false)
            setShareListError('')
            setShareListNotice('')
            setShareCancelBusy('')
          }

          /**
           * 取消一条分享。
           *
           * 🔴 只有服务端确认成功才从列表里摘掉那一行；失败就留着并报错 ——
           * 这里的直觉和「删除文件」一致：用户看到的那一行必须是真的。
           */
          function cancelShareRow(row) {
            if (!row || !row.linkId || shareCancelBusy) return
            if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
              if (!window.confirm(t('shareCancelConfirm', { name: row.name || row.linkId }))) return
            }
            setShareCancelBusy(row.linkId)
            setShareListNotice('')
            setShareListError('')
            api.shareCancel([row.linkId])
              .then(function () {
                setShareCancelBusy('')
                setShareListRows(function (previous) {
                  return (previous || []).filter(function (item) {
                    return !item || item.linkId !== row.linkId
                  })
                })
                setShareListTotal(function (previous) {
                  var n = Number(previous) || 0
                  return n > 0 ? n - 1 : n
                })
                setShareListNotice(t('shareCancelDone'))
              })
              .catch(function (failure) {
                setShareCancelBusy('')
                setShareListError(t('shareCancelFailed', { detail: messageOf(failure) }))
                logWarn('share cancel failed', failure)
              })
          }

          /** 有效期展示：长期 / 到期时间 / 已过期 / 已失效。 */
          function shareExpiryText(row) {
            if (!row) return ''
            if (row.invalid) return t('shareInvalid')
            if (!row.expireAtMs) return t('shareNoExpiry')
            var when = new Date(Number(row.expireAtMs))
            if (Number.isNaN(when.getTime())) return t('shareNoExpiry')
            if (row.expired) return t('shareExpired')
            var pad = function (n) { return String(n).padStart(2, '0') }
            var text = when.getFullYear() + '-' + pad(when.getMonth() + 1) + '-' + pad(when.getDate()) +
              ' ' + pad(when.getHours()) + ':' + pad(when.getMinutes())
            return t('shareExpiresAt', { time: text })
          }
          // ---- 0.6.8 新功能：粘贴分享链接查看 / 转存 ----
          var shareLinkInputState = React.useState('')
          var shareLinkInput = shareLinkInputState[0]
          var setShareLinkInput = shareLinkInputState[1]
          var shareViewBusyState = React.useState(false)
          var shareViewBusy = shareViewBusyState[0]
          var setShareViewBusy = shareViewBusyState[1]
          var shareViewErrorState = React.useState('')
          var shareViewError = shareViewErrorState[0]
          var setShareViewError = shareViewErrorState[1]
          var shareInfoState = React.useState(null)
          var shareInfo = shareInfoState[0]
          var setShareInfo = shareInfoState[1]
          var shareSelectionState = React.useState({})
          var shareSelection = shareSelectionState[0]
          var setShareSelection = shareSelectionState[1]
          var shareSaveBusyState = React.useState(false)
          var shareSaveBusy = shareSaveBusyState[0]
          var setShareSaveBusy = shareSaveBusyState[1]
          var shareSaveErrorState = React.useState('')
          var shareSaveError = shareSaveErrorState[0]
          var setShareSaveError = shareSaveErrorState[1]
          var shareSaveNoticeState = React.useState('')
          var shareSaveNotice = shareSaveNoticeState[0]
          var setShareSaveNotice = shareSaveNoticeState[1]
          var shareSaveTargetIdState = React.useState('/')
          var shareSaveTargetId = shareSaveTargetIdState[0]
          var setShareSaveTargetId = shareSaveTargetIdState[1]
          var shareSaveTargetNameState = React.useState('/')
          var shareSaveTargetName = shareSaveTargetNameState[0]
          var setShareSaveTargetName = shareSaveTargetNameState[1]

          function resetShareView() {
            setShareLinkInput('')
            setShareViewBusy(false)
            setShareViewError('')
            setShareInfo(null)
            setShareSelection({})
            setShareSaveBusy(false)
            setShareSaveError('')
            setShareSaveNotice('')
            setShareSaveTargetId('/')
            setShareSaveTargetName(t('rootName'))
          }

          function viewShareLink() {
            var link = String(shareLinkInput || '').trim()
            if (!link) {
              setShareViewError(t('shareLinkEmpty'))
              return
            }
            if (shareViewBusy) return
            setShareViewBusy(true)
            setShareViewError('')
            setShareInfo(null)
            setShareSaveNotice('')
            setShareSaveError('')
            api.shareInfo(link, '')
              .then(function (doc) {
                setShareViewBusy(false)
                if (!doc || doc.ok === false) {
                  setShareViewError(t('shareInfoFailed', { detail: (doc && doc.error) || 'unknown' }))
                  return
                }
                setShareInfo(doc)
                var sel = {}
                ;(Array.isArray(doc.entries) ? doc.entries : []).forEach(function (entry) {
                  if (entry && entry.id) sel[entry.id] = true
                })
                setShareSelection(sel)
              })
              .catch(function (failure) {
                setShareViewBusy(false)
                if (noteHostGap('share', failure)) {
                  setShareViewError(t('shareListUnsupported'))
                  return
                }
                setShareViewError(t('shareInfoFailed', { detail: messageOf(failure) }))
                logWarn('share info failed', failure)
              })
          }

          function toggleShareEntry(id) {
            if (!id) return
            setShareSelection(function (previous) {
              var next = Object.assign({}, previous || {})
              next[id] = !next[id]
              return next
            })
          }

          function submitShareSave() {
            if (!shareInfo || shareSaveBusy) return
            var contentIds = []
            var catalogIds = []
            ;(Array.isArray(shareInfo.entries) ? shareInfo.entries : []).forEach(function (entry) {
              if (!entry || !entry.id || shareSelection[entry.id] !== true) return
              if (entry.type === 'folder') catalogIds.push(entry.id)
              else contentIds.push(entry.id)
            })
            if (!contentIds.length && !catalogIds.length) {
              setShareSaveError(t('shareSaveNoSelection'))
              return
            }
            setShareSaveBusy(true)
            setShareSaveError('')
            setShareSaveNotice('')
            api.shareSave({
              link: shareLinkInput,
              passwd: (shareInfo && shareInfo.passwd) || '',
              ownerAccount: (shareInfo && shareInfo.ownerAccount) || '',
              needPassword: Boolean(shareInfo && shareInfo.needPassword),
              name: (shareInfo && shareInfo.name) || '',
              toParentFileId: shareSaveTargetId || '/',
              contentIds: contentIds,
              catalogIds: catalogIds,
            })
              .then(function (doc) {
                setShareSaveBusy(false)
                if (doc && doc.settled === false) setShareSaveNotice(t('shareSavePending'))
                else setShareSaveNotice(t('shareSaveDone'))
              })
              .catch(function (failure) {
                setShareSaveBusy(false)
                if (noteHostGap('share', failure)) {
                  setShareSaveError(t('shareListUnsupported'))
                  return
                }
                setShareSaveError(t('shareSaveFailed', { detail: messageOf(failure) }))
                logWarn('share save failed', failure)
              })
          }
          // 文件浏览
          var stackState = React.useState([])
          var stack = stackState[0]
          var setStack = stackState[1]
          /**
           * 0.6.7：有跨标签快照时，首屏文件列表也直接从面板级缓存预热
           * （第一帧就有内容，不用等挂载后的 /list 往返）。
           */
          var itemsState = React.useState(function () {
            if (!sharedPanel.lastStatus || !sharedPanel.lastStatus.authorized) return []
            var hit = readListingCache('/', '')
            return hit && Array.isArray(hit.items) ? hit.items : []
          })
          var items = itemsState[0]
          var setItems = itemsState[1]
          var cursorState = React.useState(function () {
            if (!sharedPanel.lastStatus || !sharedPanel.lastStatus.authorized) return null
            var hit = readListingCache('/', '')
            return hit ? (hit.nextCursor || null) : null
          })
          var nextCursor = cursorState[0]
          var setNextCursor = cursorState[1]
          var listLoadingState = React.useState(false)
          var listLoading = listLoadingState[0]
          var setListLoading = listLoadingState[1]
          var listErrorState = React.useState('')
          var listError = listErrorState[0]
          var setListError = listErrorState[1]
          var busyState = React.useState(false)
          var busy = busyState[0]
          var setBusy = busyState[1]
          var folderOpenState = React.useState(false)
          var folderOpen = folderOpenState[0]
          var setFolderOpen = folderOpenState[1]
          var folderNameState = React.useState('')
          var folderName = folderNameState[0]
          var setFolderName = folderNameState[1]
          var linkBusyState = React.useState('')
          var linkBusy = linkBusyState[0]
          var setLinkBusy = linkBusyState[1]
          // 下载目录 / 上传
          var downloadDirState = React.useState('')
          var downloadDir = downloadDirState[0]
          var setDownloadDir = downloadDirState[1]
          var uploadPathState = React.useState('')
          var uploadPath = uploadPathState[0]
          var setUploadPath = uploadPathState[1]
          // 🔴 0.5.2：删掉了「账号显示名」这一整套（displayName / displayNameEdit /
          // displayNameDraft / displayNameError 四个 useState + localStorage 读写）。
          //
          // 原因：它唯一的重入点是账号行右边那个 ✎ 按钮，而**编辑 UI 从来没被渲染过** ——
          // openDisplayNameEdit() 只是把 state 置 true，没有任何地方按这个 state 画输入框。
          // 用户点它当然「没效果」。按用户要求直接把这个按钮删了，于是这套状态也成了死代码。
          // 现在账号行只显示脱敏手机号（Host 侧已脱敏成只留后 4 位）。
          // 选择本机文件 / 文件夹（POST /pick）与拖拽上传
          var pickingState = React.useState(false)
          var picking = pickingState[0] // 系统对话框还开着，等用户作答
          var setPicking = pickingState[1]
          var dragOverState = React.useState(false)
          var dragOver = dragOverState[0]
          var setDragOver = dragOverState[1]
          var urlItemsState = React.useState([])
          var urlItems = urlItemsState[0] // 拖拽上传的逐文件上行进度
          var setUrlItems = urlItemsState[1]
          /**
           * 多文件上传的**整批**进度（0.5.2 用户第 6 条）。
           *
           * 用户原话：「最下面的传输任务进度条在传输多文件时不要不停的显示每一个文件的进度，
           * 而是显示整个多文件的进度」。
           *
           * 之前底部那条进度条读的是 jobs（宿主任务表），而**多文件拖拽上传**是一条链：
           * 一个文件一个 job，前一个 done 之后下一个才 running —— 于是进度条会
           * 「0→100% 好几次」，每换一个文件就从头来一遍，看起来一直在跳。
           *
           * 现在用一个批次对象统一算：
           *   { total: 文件数, done: 已完成数, bytes, doneBytes, failed }
           * 进度 = 整批已完成字节 / 整批总字节（拿不到字节就退化用文件数）。
           */
          var uploadBatchState = React.useState(null)
          var uploadBatch = uploadBatchState[0]
          var setUploadBatch = uploadBatchState[1]
          /** 批次里的文件清单（累加总字节用，不参与渲染）。 */
          var uploadBatchRef = React.useRef(null)
          var dropNoteState = React.useState('')
          var dropNote = dropNoteState[0] // 拖到文件夹时的一句提示
          var setDropNote = dropNoteState[1]
          var jobBusyState = React.useState('')
          var jobBusy = jobBusyState[0] // 正在起任务的按钮：'' / item.id / 'upload'
          var setJobBusy = jobBusyState[1]
          var noticeState = React.useState('')
          var notice = noticeState[0] // 文件区的一行成功提示
          var setNotice = noticeState[1]
          /** 提示自动消失的定时器（同一时刻只留一个，新提示覆盖旧提示）。 */
          var noticeTimerRef = React.useRef(null)
          /**
           * 正在「跟踪落地」的那一次传输。
           *
           * 用户要求：点开始 → 显示「已开始下载：xxx」；下载好 → 就地换成
           * 「已下载：xxx」，**5 秒后自己消失**。所以这里记下任务的 id 和两条文案，
           * 轮询到 state 变成 done 的那一刻再换成完成文案 + 5s 定时清除。
           */
          var pendingNoticeRef = React.useRef(null)
          /**
           * 复制任务的后台定时器（0.6.1 问题 2）。
           *
           * 大文件夹复制会超过宿主那 15 秒等待，前端要接着轮询 `/copy/status`；
           * 这些 setTimeout 必须能随组件卸载一起清掉，否则会往已卸载的组件里 setState。
           */
          var copyTimersRef = React.useRef([])
          // 传输面板
          var jobsState = React.useState([])
          var jobs = jobsState[0]
          var setJobs = jobsState[1]
          var cancelBusyState = React.useState('')
          var cancelBusy = cancelBusyState[0]
          var setCancelBusy = cancelBusyState[1]
          // 右键菜单：{ x, y, item|null, placed }，同一时刻最多一个
          var menuState = React.useState(null)
          var menu = menuState[0]
          var setMenu = menuState[1]
          var moveOpenState = React.useState(false)
          var moveSourceState = React.useState(null)
          var moveSourcesState = React.useState([])
          /**
           * 转移面板的目录树（0.4.5 第 3 条）。
           *
           * 结构 `{ id, name, open, loading, loaded, children, hasKids }`，
           * 和左树（treeRoot）**完全同一套** —— 用户要求「做成首页左侧文件夹那样的样式」，
           * 那就干脆用同一种数据结构和同一套渲染，行为才不会又走偏。
           */
          var moveTreeState = React.useState(null)
          /** 当前选中的目标目录 id（默认根）。 */
          var moveTargetIdState = React.useState('/')
          var moveBusyState = React.useState(false)
          var moveErrorState = React.useState('')
          var moveOpen = moveOpenState[0]; var setMoveOpen = moveOpenState[1]
          var moveSource = moveSourceState[0]; var setMoveSource = moveSourceState[1]
          /**
           * 多选转移时的全部源项（单文件转移时是空数组，靠 moveSource 走老路径）。
           *
           * 「不能转移到自己里面」这条校验对多选同样成立，所以两个都要留着。
           */
          var moveSources = moveSourcesState[0]; var setMoveSources = moveSourcesState[1]
          var moveTree = moveTreeState[0]; var setMoveTree = moveTreeState[1]
          var moveTargetId = moveTargetIdState[0]; var setMoveTargetId = moveTargetIdState[1]
          var moveBusy = moveBusyState[0]; var setMoveBusy = moveBusyState[1]
          var moveError = moveErrorState[0]; var setMoveError = moveErrorState[1]
          /**
           * 0.6.8：转移面板的用途。
           *   'move'       = 正常的「转移文件」（默认）
           *   'share-save' = 分享转存时「选择保存到的文件夹」——**复用同一个树形面板**，
           *                  保证和转移文件时的选择文件夹一模一样（同一套树、三角标、懒加载）。
           */
          var movePurposeState = React.useState('move')
          var movePurpose = movePurposeState[0]
          var setMovePurpose = movePurposeState[1]

          // ================================================================
          // 0.3.0 资源管理器：目录树 / 搜索 / 下载目录弹层 / 传输条动画
          // ================================================================
          /**
           * 左侧目录树。
           *
           * 结构：{ id, name, open, loading, loaded, children: [] }
           * 只有「展开过」的节点才去请求子目录 —— 网盘目录可能很多，
           * 一上来就把整棵树拉下来会让打开面板慢好几秒。
           */
          var treeRootState = React.useState({
            id: '/',
            name: '/',
            open: true,
            loading: false,
            loaded: false,
            children: [],
          })
          var treeRoot = treeRootState[0]
          var setTreeRoot = treeRootState[1]

          /** 左树是否显示（窄屏可手动收起）。 */
          var treeShownState = React.useState(true)
          var treeShown = treeShownState[0]
          var setTreeShown = treeShownState[1]

          /** 当前列表所对应的目录 id（右树的「焦点」）。 */
          var treeFocusIdState = React.useState('/')
          var treeFocusId = treeFocusIdState[0]
          var setTreeFocusId = treeFocusIdState[1]

          // 搜索
          var searchOpenState = React.useState(false)
          var searchOpen = searchOpenState[0]
          var setSearchOpen = searchOpenState[1]
          var searchKeywordState = React.useState('')
          var searchKeyword = searchKeywordState[0]
          var setSearchKeyword = searchKeywordState[1]
          var searchBusyState = React.useState(false)
          var searchBusy = searchBusyState[0]
          var setSearchBusy = searchBusyState[1]
          var searchItemsState = React.useState([])
          var searchItems = searchItemsState[0]
          var setSearchItems = searchItemsState[1]
          var searchNoteState = React.useState('')
          var searchNote = searchNoteState[0]
          var setSearchNote = searchNoteState[1]
          var searchErrorState = React.useState('')
          var searchError = searchErrorState[0]
          var setSearchError = searchErrorState[1]
          var searchSeqRef = React.useRef(0)

          // 下载目录弹层
          var dirModalState = React.useState(false)
          var dirModal = dirModalState[0]
          var setDirModal = dirModalState[1]
          var dirDraftState = React.useState('')
          var dirDraft = dirDraftState[0]
          var setDirDraft = dirDraftState[1]
          var dirPickBusyState = React.useState(false)
          var dirPickBusy = dirPickBusyState[0]
          var setDirPickBusy = dirPickBusyState[1]
          var dirErrorState = React.useState('')
          var dirError = dirErrorState[0]
          var setDirError = dirErrorState[1]

          /**
           * 重命名弹层（0.4.4 第 7 条）。
           *
           * 老实现用 window.prompt —— Electron 没有这个方法，调用直接返回 null，
           * 于是「重命名」永远静默失效。这里改成自己的输入框。
           */
          var renameTargetState = React.useState(null)
          var renameTarget = renameTargetState[0]
          var setRenameTarget = renameTargetState[1]
          var renameDraftState = React.useState('')
          var renameDraft = renameDraftState[0]
          var setRenameDraft = renameDraftState[1]
          var renameErrorState = React.useState('')
          var renameError = renameErrorState[0]
          var setRenameError = renameErrorState[1]

          /**
           * 传输记录弹层里那条「定位失败」的提示（0.4.4 第 2 条）。
           *
           * 🔴 老代码定位失败时调的是 showNotice(...)，而 showNotice 写的是
           * `.mc-exBanner` —— 那是**文件区**的横幅，挂在记录弹层**下面**，
           * 弹层还盖在上面，所以用户只看到它在「文件名下面」闪一下、或者根本看不见。
           * 现在专门给弹层留一条自己的提示，显示在页签下面。
           */
          var historyNoticeState = React.useState('')
          var historyNotice = historyNoticeState[0]
          var setHistoryNotice = historyNoticeState[1]
          var historyNoticeErrState = React.useState(false)
          var historyNoticeErr = historyNoticeErrState[0]
          var setHistoryNoticeErr = historyNoticeErrState[1]

          function showHistoryNotice(text, isError) {
            setHistoryNotice(text === null || text === undefined ? '' : String(text))
            setHistoryNoticeErr(isError === true)
          }

          /** 底部传输条：'idle' | 'draw' | 'done' | 'error'。 */
          var transPhaseState = React.useState('idle')
          var transPhase = transPhaseState[0]
          var setTransPhase = transPhaseState[1]
          /** 刚刚完成时停留 5 秒再渐变回透明。 */
          var transFadeRef = React.useRef(null)
          /** 上一次的整体进度，用来推动画。 */
          var transPercentState = React.useState(0)
          var transPercent = transPercentState[0]
          var setTransPercent = transPercentState[1]

          /**
           * 多选（0.4.4 引入；0.4.6 第 2 条改成**开关模式**）。
           *
           * 用户要求：「名称左边改成一个按钮叫多选按钮，没点之前就和之前版本那样，
           * 点了之后就变成现在的样子」。
           *
           * 也就是：
           *   · 平时（multiSelectMode = false）—— 和 0.4.3 完全一样，
           *     **没有复选框列**，点行就是选中/双击进入，视觉上干净；
           *   · 点「多选」按钮后 —— 复选框列出现，提示条出现，右键菜单变成批量操作。
           *
           * 这比「一直显示复选框」更贴近资源管理器的习惯（Windows 也是按 Ctrl 才切换
           * 成复选模式），而且不占用日常浏览时的横向空间。
           */
          var multiSelectModeState = React.useState(false)
          var multiSelectMode = multiSelectModeState[0]
          var setMultiSelectMode = multiSelectModeState[1]

          var selectedIdsState = React.useState([])
          var selectedIds = selectedIdsState[0]
          var setSelectedIds = selectedIdsState[1]
          /** Shift 连选的锚点（上一次普通点击的 id）。 */
          var selectAnchorRef = React.useRef('')

          function isSelected(id) {
            for (var i = 0; i < selectedIds.length; i += 1) {
              if (selectedIds[i] === id) return true
            }
            return false
          }

          function clearSelection() {
            selectAnchorRef.current = ''
            setSelectedIds([])
          }

          /**
           * 开 / 关多选模式（0.4.6 第 2 条）。
           *
           * 关掉时必须**清空选择** —— 否则复选框列藏起来了，但内部还记着
           * 「已选 3 项」，之后在别处右键会突然冒出「删除选中的 3 项」，
           * 指的还是看不见的东西。这种「隐形状态」是最难查的 bug。
           */
          function toggleMultiSelectMode() {
            setMultiSelectMode(function (previous) {
              var next = !previous
              if (!next) {
                selectAnchorRef.current = ''
                setSelectedIds([])
              }
              return next
            })
          }

          /**
           * 切换某一行的选中状态（复选框用）。
           *
           * 和多选模式下「点行」等价，但不需要用户知道 Ctrl。
           */
          function toggleSelected(id) {
            if (!id) return
            var key = String(id)
            selectAnchorRef.current = key
            setSelectedIds(function (previous) {
              for (var i = 0; i < previous.length; i += 1) {
                if (previous[i] === key) {
                  return previous.slice(0, i).concat(previous.slice(i + 1))
                }
              }
              return previous.concat([key])
            })
          }

          /** 当前可见行（搜索时是搜索结果）。 */
          function visibleRows() {
            var pool = searchOpen && searchKeyword.trim() !== '' ? searchItems : items
            return Array.isArray(pool) ? pool : []
          }

          /** 列头的「全选」：当前可见的行全选 / 全不选。 */
          function toggleSelectAll() {
            var list = visibleRows()
            var ids = []
            for (var i = 0; i < list.length; i += 1) {
              if (list[i] && list[i].id) ids.push(String(list[i].id))
            }
            if (!ids.length) return
            var allSelected = ids.every(function (id) { return isSelected(id) })
            if (allSelected) {
              clearSelection()
              return
            }
            selectAnchorRef.current = ids[0]
            setSelectedIds(ids)
          }

          /** 可见行里是否已经全选（决定列头复选框的勾选态）。 */
          function isAllVisibleSelected() {
            var list = visibleRows()
            if (!list.length) return false
            for (var i = 0; i < list.length; i += 1) {
              if (!list[i] || !list[i].id) continue
              if (!isSelected(String(list[i].id))) return false
            }
            return true
          }

          /**
           * 「现在算不算在做多选」—— 决定要不要显示批量操作条 / 批量右键菜单。
           *
           * 🔴 0.5.2：普通单击一行也会写进 selectedIds（那是资源管理器的「选中当前行」），
           * 所以不能只看 `selectedIds.length > 0` —— 那样点一下文件就冒出
           * 「已选 1 项 / 转移 / 删除」，用户以为点文件触发了多选。
           *
           *   · 多选模式开着 → 勾 1 项就算（那里就是批量操作的语境）；
           *   · 普通模式     → 必须真的加选到 2 项以上（Ctrl / Shift）。
           */
          function multiSelectionActive() {
            if (multiSelectMode) return selectedIds.length > 0
            return selectedIds.length > 1
          }

          /** 把「可见行 + 选中集合」折算成真实的项（渲染用）。 */
          function selectedItems() {
            var pool = searchOpen && searchKeyword.trim() !== '' ? searchItems : items
            var picked = []
            for (var i = 0; i < (pool || []).length; i += 1) {
              var row = pool[i]
              if (row && isSelected(row.id)) picked.push(row)
            }
            return picked
          }

          /**
           * 这批项里有没有「复制中」的占位行（0.6.1 问题 1）。
           *
           * 占位行的 id 是 `copy-pending-…`，服务端根本没有它；对它发写请求
           * 轻则 404，重则（0.6.0 那版复用源 id 时）动到**原文件**。
           * 所以所有写操作 / 跳转 / 分享的入口都先过这一道。
           */
          function hasPendingRow(items) {
            var list = Array.isArray(items) ? items : []
            for (var i = 0; i < list.length; i += 1) {
              if (list[i] && isPendingRowId(list[i].id)) return true
            }
            return false
          }

          /** 有占位行就提示「还在复制中」并返回 true（调用方直接 return）。 */
          function blockPendingRows(items) {
            if (!hasPendingRow(items)) return false
            showNotice(t('copyPendingBlocked'), NOTICE_LINGER_MS)
            return true
          }

          /**
           * 点某一行。
           *
           * 三种情形：
           *   · **多选模式开着**（0.4.6 第 2 条）→ 点行就是切换复选，不需要 Ctrl；
           *   · 普通模式 + Ctrl/Shift → 传统的加选 / 连选（保留，习惯这个的人照旧能用）；
           *   · 普通模式 → 只选这一行（和 0.4.3 一模一样）。
           *
           * 连选范围用当前可见顺序（搜索结果和普通列表都能用）。
           */
          function clickRow(item, event) {
            if (!item || !item.id) return

            // 多选模式：点行 = 勾/取消勾这一项
            if (multiSelectMode) {
              var withShiftInMulti = Boolean(event && event.shiftKey)
              if (withShiftInMulti) {
                applyShiftRange(item)
                return
              }
              toggleSelected(item.id)
              return
            }

            var pool = searchOpen && searchKeyword.trim() !== '' ? searchItems : items
            var list = Array.isArray(pool) ? pool : []
            var withCtrl = Boolean(event && (event.ctrlKey || event.metaKey))
            var withShift = Boolean(event && event.shiftKey)
            var anchor = selectAnchorRef.current

            if (withShift && anchor) {
              applyShiftRange(item)
              return
            }

            if (withCtrl) {
              setSelectedIds(function (previous) {
                for (var k = 0; k < previous.length; k += 1) {
                  if (previous[k] === item.id) {
                    return previous.slice(0, k).concat(previous.slice(k + 1))
                  }
                }
                return previous.concat([item.id])
              })
              selectAnchorRef.current = item.id
              return
            }

            setSelectedIds([item.id])
            selectAnchorRef.current = item.id
          }

          /** Shift 连选：从锚点连到这一行（多选模式和普通模式共用）。 */
          function applyShiftRange(item) {
            if (!item || !item.id) return
            var pool = searchOpen && searchKeyword.trim() !== '' ? searchItems : items
            var list = Array.isArray(pool) ? pool : []
            var anchor = selectAnchorRef.current
            if (!anchor) {
              setSelectedIds([item.id])
              selectAnchorRef.current = item.id
              return
            }
            var from = -1
            var to = -1
            for (var i = 0; i < list.length; i += 1) {
              if (list[i] && list[i].id === anchor && from < 0) from = i
              if (list[i] && list[i].id === item.id && to < 0) to = i
            }
            if (from < 0 || to < 0) {
              setSelectedIds([item.id])
              return
            }
            var start = Math.min(from, to)
            var end = Math.max(from, to)
            var range = []
            for (var j = start; j <= end; j += 1) {
              if (list[j] && list[j].id) range.push(list[j].id)
            }
            setSelectedIds(range)
          }

          /**
           * 列表滚动容器。
           *
           * 不用「加载更多」按钮：滚到底部就把下一批接上，
           * 这才是资源管理器的样子。用 ref 是为了在滚动回调里读到最新值。
           */
          var listScrollRef = React.useRef(null)
          /** 防重入：一次只允许一个「加载下一批」在飞。 */
          var loadMoreBusyRef = React.useRef(false)
          /** 滚到底部附近多少像素时开始预加载。 */
          var LOAD_MORE_THRESHOLD = 240

          /** 历史传输记录弹层。 */
          var historyOpenState = React.useState(false)
          var historyOpen = historyOpenState[0]
          var setHistoryOpen = historyOpenState[1]
          /**
           * 传输记录弹层的当前页签：'upload' | 'download'（0.4.0 用户要求分两页）。
           */
          var historyTabState = React.useState('download')
          var historyTab = historyTabState[0]
          var setHistoryTab = historyTabState[1]
          /** 每个页签各自的列表 + 分页状态（记录永不删除，可能很多条）。 */
          var historyUploadState = React.useState({ items: [], total: 0, offset: 0, loading: false, error: '' })
          var historyUpload = historyUploadState[0]
          var setHistoryUpload = historyUploadState[1]
          var historyDownloadState = React.useState({ items: [], total: 0, offset: 0, loading: false, error: '' })
          var historyDownload = historyDownloadState[0]
          var setHistoryDownload = historyDownloadState[1]
          /** 「打开记录文件夹」进行中（防连点）。 */
          var historyBusyState = React.useState(false)
          var historyBusy = historyBusyState[0]
          var setHistoryBusy = historyBusyState[1]
          /** 正在「定位」的那条记录 id（防连点 + 按钮上显示「定位中…」）。 */
          var revealBusyState = React.useState('')
          var revealBusy = revealBusyState[0]
          var setRevealBusy = revealBusyState[1]

          /**
           * 左树宽度（px）。
           *
           * null = 还没拖过，用 CSS 的自适应宽度（clamp）。
           * 用户拖动过之后就固定成他选的像素值，并记到 localStorage，
           * 下次打开还是这个宽度。
           */
          var treeWidthState = React.useState(null)
          var treeWidth = treeWidthState[0]
          var setTreeWidth = treeWidthState[1]
          /** 拖动中（用来加 cursor 和防止选中文字）。 */
          var resizingState = React.useState(false)
          var resizing = resizingState[0]
          var setResizing = resizingState[1]

          /**
           * 资源管理器根节点的实测高度（px）。
           *
           * 不用 CSS 的 height:100% —— 它在父容器没有确定高度时会静默失效，
           * 导致整个面板被内容撑开、列表滚不动、进度条被顶到最底下。
           * 这里直接量父容器的像素高度写死，最可靠。
           */
          var ideRootRef = React.useRef(null)
          var ideHeightState = React.useState(0)
          var ideHeight = ideHeightState[0]
          var setIdeHeight = ideHeightState[1]

          /**
           * 右侧列表的列宽（px）。
           *
           * 名称列是弹性的（占剩下的空间），大小 / 时间两列固定。
           * 列头里「大小」左右各有竖线，都能拖：拖左线改大小列宽，拖右线改时间列宽。
           * 下限见 COL_MIN_*，上限保证左边（名称列）至少还剩 NAME_MIN 宽 ——
           * 否则能把某一列拖到只剩一条线。
           */
          var COL_SIZE_DEFAULT = 84
          var COL_TIME_DEFAULT = 132
          var COL_SIZE_MIN = 64
          /**
           * 🔴 第三轮 第 3 条：「大小右侧这一列竖线最多向右移动不能遮挡到右侧的时间」。
           *
           * 以前这里是 88px —— 一个**凭感觉**定的数。实测「2026-12-01 10:00」这串字
           * 在 12px tabular-nums 下是 93.1px，加上列自己的左右内边距（8 + clamp(8,1.2vw,14)）
           * 一共要 113px 才装得下。
           *
           * 88 比它窄，所以把右线往右拖到头时：时间列被压到 88px，
           * 文字放不下 → overflow:hidden + ellipsis 直接把「:00」切掉，
           * 用户看到的就是「那条竖线盖住了时间」。
           *
           * 现在按**实测所需宽度**给下限（116px = 113 + 3px 余量），
           * 拖到头也是完整的一串时间，右边那条线再也不可能压到字上。
           */
          var COL_TIME_MIN = 116
          var COL_NAME_MIN = 120
          /**
           * 「多选」那一格的固定宽度（对应 CSS 的 `--mc-multi-w`）。
           *
           * 🔴 第二轮 第 7 条：这个值必须参与列宽上限的计算。
           * 它不跟着网格收缩（按钮本身有固定宽度），所以一旦名称列被挤到
           * 小于它，按钮就会**压到文件名上** —— 用户看到的就是「一块深色区域挡住文件」。
           * 以前算 maxSize 时漏了它，现在补上（见 beginColResize）。
           *
           * ⚠️ 这是**多选开启时**的宽度（按钮 + 全选框并排）。
           * 没开多选时用下面那个更窄的值，见 COL_MULTI_W_IDLE。
           */
          var COL_MULTI_W = 92
          /**
           * 🔴 第三轮 第 7 条：「多选下面有一大块黑色遮挡区域」。
           *
           * 那一块就是「多选」这一列**在没开多选时也硬占着 92px**：
           * 列头里只有一个小小的「☑ 多选」按钮，而它下面整个竖条
           * （每一行的复选框格）**一个控件都没有**，只是一片空底色 ——
           * 用户看到的就是「多选下面一大块黑块」，而且它还把名称列挤窄了。
           *
           * 按钮本身的实测宽度是 51.5px，加上格子右内边距 6px ≈ 58px。
           * 所以没开多选时把这一列收到 58px（按钮贴「大小」左边线，一点不挤），
           * 省下来的 34px 全部还给名称列。开了多选才恢复 92px（要放全选框）。
           */
          var COL_MULTI_W_IDLE = 58

          /**
           * 「大小」列的**实用上限**（第二轮 第 7 条顺带加的）。
           *
           * 数学上限是「总宽 - 多选 - 名称最小 - 时间」，在 900px 面板上能到 556px ——
           * 那意味着「大小」占掉半个屏幕、名称只剩 120px，纯粹是难用，不是错误。
           * 给它一个 220px 的上限：足够放下「1.23 GB」加一些余量，
           * 用户真要更宽也没意义（这一列永远只有几个字）。
           */
          var COL_SIZE_MAX = 220
          var colSizeState = React.useState(COL_SIZE_DEFAULT)
          var colSize = colSizeState[0]
          var setColSize = colSizeState[1]
          var colTimeState = React.useState(COL_TIME_DEFAULT)
          var colTime = colTimeState[0]
          var setColTime = colTimeState[1]
          /** 列头容器，用来量总宽算拖动边界。 */
          var colsRef = React.useRef(null)
          /**
           * 右侧主栏是否太窄（决定要不要把「修改时间」列藏掉）。
           *
           * 必须按**面板自身宽度**判断，不能用 @media —— 对话区可能只占窗口一小半，
           * 窗口很宽的时候媒体查询不会触发，三列就会挤在一起。
           */
          var mainNarrowState = React.useState(false)
          var mainNarrow = mainNarrowState[0]
          var setMainNarrow = mainNarrowState[1]
          var mainRef = React.useRef(null)
          /**
           * 列表滚动条的宽度（px）。
           *
           * 列头在滚动容器**外面**，行在**里面** —— 列表一旦出现滚动条，
           * 行的可用宽度就比列头少十几像素，名称列又是弹性的，于是两个固定列
           * 整体左移，竖线和表头错位。这里量出实际滚动条宽度补给列头。
           */
          var scrollbarWState = React.useState(0)
          var scrollbarW = scrollbarWState[0]
          var setScrollbarW = scrollbarWState[1]
          var colResizingState = React.useState('')
          var colResizing = colResizingState[0]
          var setColResizing = colResizingState[1]

          /**
           * 拖列头的竖线调整列宽。
           *
           * which: 'size' = 「大小」**左**边那条线（名称/大小 的分界）
           *        'time' = 「大小」**右**边那条线（大小/时间 的分界）
           *
           * 网格是 `[名称 1fr][多选 multi][大小 size][时间 time]`，**从右往左锚定**：
           *
           *     大小左边界 = 总宽 - multi - size - time
           *     大小右边界 = 总宽 - multi - time
           *
           * 🔴 第二轮 第 6 条修的是这里：用户报「移动大小右侧的竖线，动的是左侧的竖线」。
           *
           * 上一版（0.6.0）为了让「两条线各管一条边界」，把**两条线都改成只调 size**。
           * 结果拖右线时：右边界只跟 time 有关（time 没变 → 右线不动），
           * 而左边界跟 size 有关（size 变了 → 左线动）。
           * 所以用户看到的是「我拖的是右线，走的却是左线」—— 完全对上了。
           *
           * 正确的做法是让**被拖的那条线自己动**：
           *   · 拖左线 → 左边界动、右边界不动 → 只改 size（往右拖变窄）；
           *   · 拖右线 → 右边界动、左边界不动 → size 和 time **等量反向**：
           *       size += delta，time -= delta
           *     左边界 = 总宽 - multi - size - time，两者一加一减正好抵消 → 左线钉住；
           *     右边界 = 总宽 - multi - time 变小 → 右线跟着鼠标走。
           *
           * 边界：每列都有下限，并且永远给名称列留够 COL_NAME_MIN ——
           * 这样怎么拖都不会出现「某一列被压成一条线」。
           */
          function beginColResize(which, event) {
            if (event && typeof event.preventDefault === 'function') event.preventDefault()
            if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
            var startX = event && event.clientX ? event.clientX : 0
            var startSize = colSize
            var startTime = colTime
            var total = 0
            var node = colsRef.current
            if (node) {
              total = node.clientWidth || 0
            }
            if (!total) total = 600
            /**
             * 🔴 第 7 条：名称列的真实左边界不是 0，前面还有「多选」那一格。
             *
             * 以前算 maxSize 时只减了 COL_NAME_MIN 和 time，**漏掉了 multi 那 92px**。
             * 于是「大小」可以被拖到让名称列变成 0 甚至负数宽度，
             * 多选按钮那一格（它不收缩）就压到名称列上，视觉上是一块深色块盖住文件名。
             * 现在把它算进去，名称列永远有地方放。
             */
            var multiW = 0
            /**
             * ⚠️ 用**当前状态下真实生效的**多选列宽度（第三轮 第 7 条）。
             *
             * 没开多选时那一列只有 58px（COL_MULTI_W_IDLE），开满了才 92px。
             * 这里如果固定用 92 去算上限，没开多选时就会凭空少算 34px ——
             * 白白把名称列挤窄，正是用户抱怨的「多选下面一大块黑色区域」的另一半。
             */
            var multiColW = multiSelectMode ? COL_MULTI_W : COL_MULTI_W_IDLE
            if (node && typeof window !== 'undefined' && window.getComputedStyle) {
              try {
                var raw = window.getComputedStyle(node).getPropertyValue('--mc-check-w') || ''
                var checkW = parseFloat(raw) || 0
                multiW = checkW + multiColW
              } catch (failure) {
                multiW = multiColW
              }
            } else {
              multiW = multiColW
            }
            var fixedW = multiW + COL_NAME_MIN
            /**
             * 🔴 第三轮 第 3 / 7 条：窄栏模式下没有时间列，算边界时**不能减 time**。
             *
             * 网格在窄栏里是 `[名称 1fr][多选][大小]`（CSS 里 .mc-narrow 那条规则），
             * 时间列被 display:none 拿掉了。可这里的算式原来仍然按四列算，
             * 于是「大小」能被拖到比真实空间宽出整整一个 time 的位置 ——
             * 右边的线跑到面板外、左边的线压进名称列，用户看到的就是遮挡。
             *
             * 用 effectiveTime 统一表达：窄栏 = 0，宽栏 = 真实 time。
             */
            var effectiveTime = mainNarrow ? 0 : startTime
            setColResizing(which)
            if (typeof document !== 'undefined' && document.body) {
              document.body.style.cursor = 'col-resize'
              document.body.style.userSelect = 'none'
            }

            function onMove(moveEvent) {
              if (moveEvent && typeof moveEvent.preventDefault === 'function') moveEvent.preventDefault()
              var delta = (moveEvent && moveEvent.clientX ? moveEvent.clientX : startX) - startX
              if (which === 'size') {
                // 左线：往右拖 → 大小列变窄；时间列不动
                var next = startSize - delta
                var maxSize = total - fixedW - effectiveTime
                if (maxSize < COL_SIZE_MIN) maxSize = COL_SIZE_MIN
                if (maxSize > COL_SIZE_MAX) maxSize = COL_SIZE_MAX
                next = Math.max(COL_SIZE_MIN, Math.min(maxSize, next))
                setColSize(Math.round(next))
                return
              }
              /**
               * 右线：size 与 time 等量反向，让**左边界不动、右边界跟手**。
               *
               * ⚠️ 窄栏里根本看不见时间列（也就没有这条右线 —— CSS 把
               * .mc-exColHandleTime 一起 display:none 了），所以这个分支
               * 只在宽栏走得到。这里仍然加上保护：万一将来把右线放出来，
               * 也只会退化成「只改 size」，绝不会算出负的时间宽度。
               */
              if (mainNarrow) {
                var onlySize = startSize + delta
                var capSize = total - fixedW
                if (capSize < COL_SIZE_MIN) capSize = COL_SIZE_MIN
                if (capSize > COL_SIZE_MAX) capSize = COL_SIZE_MAX
                setColSize(Math.round(Math.max(COL_SIZE_MIN, Math.min(capSize, onlySize))))
                return
              }
              var bump = delta
              var nextSize = startSize + bump
              var nextTime = startTime - bump
              // 先夹 size（它决定了左边界）
              var maxSize2 = total - fixedW - nextTime
              if (maxSize2 < COL_SIZE_MIN) maxSize2 = COL_SIZE_MIN
              if (maxSize2 > COL_SIZE_MAX) maxSize2 = Math.max(COL_SIZE_MIN, COL_SIZE_MAX)
              nextSize = Math.max(COL_SIZE_MIN, Math.min(maxSize2, nextSize))
              // 再按实际被夹住的差值回算 time，保证两边严格抵消（左边界真的钉住）
              nextTime = startTime - (nextSize - startSize)
              if (nextTime < COL_TIME_MIN) {
                nextTime = COL_TIME_MIN
                nextSize = startSize + (startTime - COL_TIME_MIN)
              }
              var maxTime = total - fixedW - nextSize
              if (nextTime > maxTime) {
                nextTime = Math.max(COL_TIME_MIN, maxTime)
                nextSize = startSize + (startTime - nextTime)
              }
              setColSize(Math.round(nextSize))
              setColTime(Math.round(nextTime))
            }

            function onUp() {
              setColResizing('')
              if (typeof document !== 'undefined' && document.body) {
                document.body.style.cursor = ''
                document.body.style.userSelect = ''
              }
              if (typeof document !== 'undefined') {
                document.removeEventListener('mousemove', onMove, true)
                document.removeEventListener('mouseup', onUp, true)
              }
              if (typeof window !== 'undefined') {
                window.removeEventListener('mouseup', onUp, true)
              }
            }

            if (typeof document !== 'undefined') {
              document.addEventListener('mousemove', onMove, true)
              document.addEventListener('mouseup', onUp, true)
            }
            if (typeof window !== 'undefined') {
              window.addEventListener('mouseup', onUp, true)
            }
          }

          /** 双击竖线：两列都回到默认宽度。 */
          function resetColWidth() {
            setColSize(COL_SIZE_DEFAULT)
            setColTime(COL_TIME_DEFAULT)
          }

          /** 量主栏宽度，窄到放不下三列时收起「修改时间」列。 */
          React.useEffect(function () {
            if (!authorized) return
            var node = mainRef.current
            if (!node || typeof window === 'undefined') return

            function measureWidth() {
              var el = mainRef.current
              if (!el) return
              var w = el.clientWidth || 0
              var narrow = w > 0 && w < 620
              setMainNarrow(function (previous) {
                return previous === narrow ? previous : narrow
              })
            }

            measureWidth()
            var observer = null
            try {
              if (typeof ResizeObserver === 'function') {
                observer = new ResizeObserver(measureWidth)
                observer.observe(node)
              }
            } catch (failure) {
              observer = null
            }
            window.addEventListener('resize', measureWidth)
            var timers = [80, 300, 900].map(function (delay) {
              return setTimeout(measureWidth, delay)
            })
            return function () {
              for (var i = 0; i < timers.length; i += 1) clearTimeout(timers[i])
              window.removeEventListener('resize', measureWidth)
              if (observer) {
                try {
                  observer.disconnect()
                } catch (failure) {
                  /* 已断开 */
                }
              }
            }
          }, [authorized])

          /** 量滚动条宽度，补偿给列头。 */
          React.useEffect(function () {
            if (!authorized) return
            if (typeof window === 'undefined') return

            function measureScrollbar() {
              var el = listScrollRef.current
              if (!el) return
              var w = (el.offsetWidth || 0) - (el.clientWidth || 0)
              if (w < 0) w = 0
              if (w > 40) w = 40
              setScrollbarW(function (previous) {
                return previous === w ? previous : w
              })
            }

            measureScrollbar()
            var observer = null
            try {
              if (typeof ResizeObserver === 'function' && scrollRef.current) {
                observer = new ResizeObserver(measureScrollbar)
                observer.observe(listScrollRef.current)
              }
            } catch (failure) {
              observer = null
            }
            window.addEventListener('resize', measureScrollbar)
            var timers = [80, 300, 900].map(function (delay) {
              return setTimeout(measureScrollbar, delay)
            })
            return function () {
              for (var i = 0; i < timers.length; i += 1) clearTimeout(timers[i])
              window.removeEventListener('resize', measureScrollbar)
              if (observer) {
                try {
                  observer.disconnect()
                } catch (failure) {
                  /* 已断开 */
                }
              }
            }
          }, [authorized, items, nextCursor])

          // 请求序号：快速切目录时把旧响应丢掉。
          var seqRef = React.useRef(0)
          var pollTimerRef = React.useRef(null)
          var pollingRef = React.useRef(false)
          var fetchRef = React.useRef(null)
          var jobsRef = React.useRef([])
          var downloadDirReadyRef = React.useRef(false)
          var uploadInputRef = React.useRef(null)
          var menuRef = React.useRef(null)
          var dragDepthRef = React.useRef(0)
          var urlSeqRef = React.useRef(0)
          var urlTimersRef = React.useRef([])
          /**
           * 「浏览器 → 宿主」这一段的速率采样表（0.6.2）。
           *
           * 宿主那一段的采样点存在进度行自己身上（sampleAt / sampleBytes），
           * 但浏览器这一段每 100ms 就来一帧，写进 React state 会把整棵树重渲染几十次；
           * 所以采样只放这个 ref 里，state 里只落算好的 speed。
           * 行被移除时按 id 删掉，别让它无限长。
           */
          var urlItemsSampleRef = React.useRef(Object.create(null))
          /**
           * 「浏览器 → 宿主」这一段的中止句柄（0.6.3）。
           *
           * 这一段还没有宿主 jobId，所以进度卡上的「中止」不能走 `/transfer/cancel`，
           * 只能直接 abort 那一发 XHR。句柄按进度行 id 存，行消失时一起删。
           */
          var urlAbortRef = React.useRef(Object.create(null))
          /**
           * 进度行的「最近一次提交后」的快照（0.6.2）。
           *
           * 轮询回调里要按任务状态算新数组，但不能在 setState 的 updater 里算
           * （那是渲染阶段，严格模式会跑两遍，副作用会重复）。所以这里存一份引用，
           * 每次渲染后同步 —— 见下面那个 useEffect。
           */
          var urlItemsRef = React.useRef([])
          /** GET /login/saved 只问一次：之后再挂载（重新授权等）不重复打。 */
          var loginSavedRef = React.useRef(false)

          // ⚠️ `authorized` 已经在上面（status 状态声明后面）赋值过了 —— 见那段注释。
          // 这里绝不能再写一次 `var authorized = ...`：那样只会把上面那处提到前面的
          // 赋值又盖一遍，而 hook 依赖数组仍然在更早的位置求值（本轮修的就是这个坑）。
          var parentId = stack.length > 0 ? stack[stack.length - 1].id : '/'
          // 脱敏手机号：Host 新版本才会给（0.5.2 起只留后 4 位）；没有就当没有（绝不回退成完整号码）。
          var accountMasked = status && typeof status.accountMasked === 'string' ? status.accountMasked.trim() : ''
          var hasAccount = accountMasked !== ''

          function loadStatus() {
            /**
             * 有跨标签快照时**不要**把 statusLoading 打回 true：
             * 界面已经用快照立刻渲染出资源管理器了，这次只是后台校准。
             * 首次打开（没有快照）仍然显示「加载中…」等 /status 回来。
             */
            if (!status) setStatusLoading(true)
            return api.status()
              .then(function (doc) {
                var previous = sharedPanel.lastStatus
                var accountChanged = false
                if (
                  doc && doc.authorized &&
                  previous &&
                  String(previous.accountMasked || '') !== String(doc.accountMasked || '')
                ) {
                  // 换了账号：旧账号的目录缓存一个都不能留
                  clearSharedPanelCaches()
                  listingCacheRef.current = sharedPanel.listingCache
                  folderChildrenCacheRef.current = sharedPanel.folderChildrenCache
                  folderChildrenInflightRef.current = sharedPanel.folderChildrenInflight
                  kidProbeCache = sharedPanel.kidProbeCache
                  kidProbeInflight = sharedPanel.kidProbeInflight
                  accountChanged = true
                }
                if (!doc || !doc.authorized) clearSharedPanelAll()
                setStatus(doc)
                setStatusError('')
                setStatusLoading(false)
                if (accountChanged) reload()
                return doc
              })
              .catch(function (failure) {
                setStatusLoading(false)
                setStatusError(t('refreshFailed', { detail: messageOf(failure) }))
                /**
                 * 401（插件令牌轮换）时旧快照已经不可信，而且接下来所有请求都会失败：
                 * 清掉快照回到登录页 + 错误横幅，明确提示刷新页面。
                 */
                if (/刷新页面|插件令牌|unauthorized: missing or invalid plugin token/i.test(messageOf(failure))) {
                  clearSharedPanelAll()
                  setStatusRaw(null)
                }
                logWarn('status failed', failure)
                return null
              })
          }

          // ------------------------------------------------------ 提示条
          /**
           * 文件区那一行提示（`.mc-exBanner`）的显示 / 定时清除。
           *
           * 用户要求的行为：
           *   点开始 → 「已开始下载：xxx」（或上传）
           *   传好了 → 就地换成「已下载：xxx」
           *   再过 5 秒 → 自己消失
           *
           * 所以这里统一成一个入口：同一时刻最多一个定时器，新提示直接把旧的顶掉，
           * 不会出现「旧定时器把新提示清空」这种经典 bug。
           */
          var NOTICE_LINGER_MS = 5000

          function clearNoticeTimer() {
            if (noticeTimerRef.current === null) return
            try {
              clearTimeout(noticeTimerRef.current)
            } catch (failure) {
              logWarn('clear notice timer failed', failure)
            }
            noticeTimerRef.current = null
          }

          /** text 为空 = 立刻清掉；ms > 0 = 到点自动清掉；ms = 0/undefined = 一直留着。 */
          function showNotice(text, ms) {
            clearNoticeTimer()
            var value = text === null || text === undefined ? '' : String(text)
            setNotice(value)
            if (value !== '' && ms && ms > 0) {
              noticeTimerRef.current = setTimeout(function () {
                noticeTimerRef.current = null
                setNotice('')
              }, ms)
            }
          }

          /**
           * 开始盯一条传输任务的结局，好在它跑完时把「已开始」换成「已完成」。
           *
           * 任务 POST 只回 jobId，真正的结果只能从 /transfers 轮询里看。
           * 所以这里记住 jobId + 两条文案，fetchTransfers 每轮回来看一眼。
           */
          function watchJobNotice(jobId, texts) {
            var id = jobId === null || jobId === undefined ? '' : String(jobId)
            if (!id) return
            pendingNoticeRef.current = {
              jobId: id,
              done: texts && texts.done ? String(texts.done) : '',
              failed: texts && texts.failed ? String(texts.failed) : '',
            }
          }

          /** 轮询里调：盯着的那个任务到终态了，就把提示换成结局并挂上 5 秒定时器。 */
          function settleJobNotice(job) {
            var pending = pendingNoticeRef.current
            if (!pending || !job || String(job.id) !== pending.jobId) return
            var state = String(job.state || '')
            if (state === 'done') {
              pendingNoticeRef.current = null
              showNotice(pending.done, NOTICE_LINGER_MS)
            } else if (state === 'error') {
              pendingNoticeRef.current = null
              showNotice(pending.failed || pending.done, NOTICE_LINGER_MS)
            } else if (state === 'cancelled' || state === 'canceled') {
              // 取消有自己的提示（cancelJob 里那条），这里只把跟踪放掉，别抢。
              pendingNoticeRef.current = null
            }
          }

          /**
           * 目录缓存：点文件夹「慢」的主因是每次进出都重新拉一遍。
           * 命中缓存就**立刻**渲染，同时后台再拉一次校准（stale-while-revalidate）。
           * 写操作 / 手动刷新会清掉全部缓存。只缓存第一页（翻页数据不缓存）。
           */
          /**
           * 0.6.7：每次挂载都把 ref 重新接到面板级共享缓存上。
           * React.useRef 的初始值只在首次挂载生效 —— 但这里跨标签卸载重挂时，
           * 组件函数是同一个闭包（createPanel 只跑一次），所以显式 bind 一下，
           * 保证「切走再切回来」仍然复用同一份目录 / 探测缓存。
           */
          var listingCacheRef = React.useRef(sharedPanel.listingCache)
          var folderChildrenCacheRef = React.useRef(sharedPanel.folderChildrenCache)
          var folderChildrenInflightRef = React.useRef(sharedPanel.folderChildrenInflight)
          listingCacheRef.current = sharedPanel.listingCache
          folderChildrenCacheRef.current = sharedPanel.folderChildrenCache
          folderChildrenInflightRef.current = sharedPanel.folderChildrenInflight

          function cacheKeyOf(id, cursor) {
            return String(id || '/') + '|' + String(cursor || '')
          }

          function readListingCache(id, cursor) {
            if (cursor) return null // 只缓存首屏
            var bucket = sharedPanel.listingCache
            var hit = bucket[cacheKeyOf(id, cursor)]
            if (!hit) return null
            // 5 分钟内的缓存可以秒开；再久就别用了，数据可能变
            if (Date.now() - hit.at > LISTING_CACHE_TTL_MS) {
              delete bucket[cacheKeyOf(id, cursor)]
              return null
            }
            return hit.value
          }

          function writeListingCache(id, cursor, value) {
            if (cursor) return
            var entry = { at: Date.now(), value: value }
            listingCacheRef.current[cacheKeyOf(id, cursor)] = entry
            sharedPanel.listingCache[cacheKeyOf(id, cursor)] = entry
          }

          function clearListingCache() {
            listingCacheRef.current = {}
            sharedPanel.listingCache = listingCacheRef.current
            // 子目录清单缓存也一起作废：它是从同一批列表数据里摘出来的，
            // 留着会出现「右侧已经删了文件夹、左树还显示它」。
            folderChildrenCacheRef.current = {}
            sharedPanel.folderChildrenCache = folderChildrenCacheRef.current
          }

          // ------------------------------------------------------ 乐观更新（0.5.4）
          /**
           * 删除 / 移动之后**立刻**把界面改掉，不等网络往返。
           *
           * 用户原话：「删除文件需要手动刷新，否则那个文件不刷新的话会一直存在」
           * 「移动文件也是不刷新就不会出现在新的位置」——
           * 他要的是**瞬时**，而不是「刷新后生效」。
           *
           * 为什么光靠 reload() 不够：`/remove`、`/batchMove` 返回之后，
           * 我们再拉一次 `/list` 仍然是一次网络往返；更麻烦的是 139 服务端有
           * **索引滞后** —— 刚删完立刻查，很可能还是旧数据（0.4.x 踩过：
           * 上传完第一页回空）。于是用户看到的就是「删了还在 / 移了还在原位，
           * 手动点刷新过一会儿才变」。
           *
           * 所以这里先本地改：
           *   · 右侧列表 items（删除=摘掉；移动=从当前目录摘掉）
           *   · 搜索结果 searchItems（同样处理，否则搜索视图里还留着）
           *   · 客户端列表缓存（否则回到这个目录会「秒开」出已删的项）
           *   · 左树 / 转移面板共用的子目录缓存
           * 然后照旧 reload() 做后台校准：服务端那边最终以它为准，
           * 万一本地改错了（比如移动失败），校准会把真实结果拉回来。
           */

          /**
           * 最近被我们「本地摘掉」的 id → 时间戳。
           *
           * 🔴 这解决的是 139 的**索引滞后**：刚删完 / 刚移完，服务端那次 /list
           * 很可能还返回刚刚那一项（0.4.x 就踩过「上传完第一页回空」）。
           * 如果没有这道压制，乐观更新刚把行摘掉，紧接着的 reload() 又把它拉回来
           * —— 用户看到的还是「删了还在」，等于白做。
           *
           * 所以在这段窗口内（OPTIMISTIC_SUPPRESS_MS），任何拉回来的列表都再过滤一遍；
           * 过了窗口就以服务端为准（万一操作其实没成功，条目会自己回来）。
           */
          var optimisticDeadRef = React.useRef(Object.create(null))
          var OPTIMISTIC_SUPPRESS_MS = 8000

          /**
           * 「刚移进去、但服务端还没跟上」的文件 → { dirId, rows, at }。
           *
           * 🔴 这是和 optimisticDeadRef 对称的另一半。
           *
           * 刚移完立刻点进目标目录时，`/move` 可能还在飞（139 要好几秒），
           * 这时候 /list 拿到的**还是移动前的列表**（不含刚移进来的文件）。
           * 如果直接把服务端结果覆盖上去，用户看到的还是「移了但目标目录里没有」。
           *
           * 所以在这个窗口内，把「我们本地已知移进去了」的那些行**并回**服务端结果里。
           * 窗口 8 秒后以服务端为准（那时接口早就返回了）。
           */
          var optimisticMovedRef = React.useRef(Object.create(null))

          /**
           * 把「刚移进这个目录」的行并回一批服务端结果。
           *
           * 只在窗口内、且目录匹配时才并；服务端已经有了的就以服务端为准（不重复）。
           */
          function mergeOptimisticallyMoved(dirId, list) {
            var arr = Array.isArray(list) ? list : []
            var dir = String(dirId || '/')
            var bucket = optimisticMovedRef.current
            var pending = bucket[dir]
            if (!pending) return arr
            var rows = Array.isArray(pending.rows) ? pending.rows : []
            /**
             * 🔴 0.6.1：占位行（复制中）**不跟着 8 秒窗口过期**。
             *
             * 复制大文件夹可能要好几分钟，那时服务端列表里一直没有副本行；
             * 如果占位行 8 秒就被丢掉，用户会以为粘贴的东西凭空消失了
             * （而且再也不会被替换成真实副本行 —— 替换时要认这批 id）。
             * 占位行只在复制成功 / 失败时由 restorePastedLocally 显式摘掉。
             */
            var expired = Date.now() - pending.at > OPTIMISTIC_SUPPRESS_MS
            var source = expired
              ? rows.filter(function (row) { return row && row.pending })
              : rows
            if (!source.length) {
              delete bucket[dir]
              return arr
            }
            // 窗口过期后只剩占位行：把 at 刷新一下，免得每轮都走一遍过滤
            if (expired) pending.at = Date.now()
            var have = {}
            for (var i = 0; i < arr.length; i += 1) {
              if (arr[i] && arr[i].id) have[String(arr[i].id)] = true
            }
            var add = []
            for (var j = 0; j < source.length; j += 1) {
              var row = source[j]
              if (row && row.id && !have[String(row.id)]) add.push(row)
            }
            return add.length ? add.concat(arr) : arr
          }

          /** 这个 id 是否还在「刚被删掉、别给我拉回来」的窗口里。 */
          function isOptimisticallyDead(id) {
            var key = String(id || '')
            var at = optimisticDeadRef.current[key]
            if (!at) return false
            if (Date.now() - at > OPTIMISTIC_SUPPRESS_MS) {
              delete optimisticDeadRef.current[key]
              return false
            }
            return true
          }

          /** 按「乐观删除窗口」过滤一批行。 */
          function filterOptimisticallyDead(list) {
            var arr = Array.isArray(list) ? list : []
            var dead = optimisticDeadRef.current
            var any = false
            for (var k in dead) {
              if (Object.prototype.hasOwnProperty.call(dead, k)) { any = true; break }
            }
            if (!any) return arr
            return arr.filter(function (row) {
              return !(row && row.id && isOptimisticallyDead(row.id))
            })
          }

          /** 从当前列表里摘掉这些 id（删除 / 移走通用）。 */
          function dropFromLocalLists(ids) {
            var dead = {}
            for (var i = 0; i < ids.length; i += 1) dead[String(ids[i])] = true
            if (!Object.keys(dead).length) return []
            /**
             * 0.6.5 问题 7：顺便把**被摘掉的行**记下来（连同它在列表里的位置）。
             *
             * 失败回滚要和移动对称：移动失败有 restoreMovedLocally()，删除以前
             * 只是 `reload()`，一旦 reload 本身失败（网络问题）或者撞上 139 的
             * 索引滞后，用户就会看到一个"凭空消失"的条目，直到 8 秒窗口过期。
             * 这里把原始行交给调用方，失败时立刻原位置放回去。
             */
            var removed = []
            var currentItems = Array.isArray(items) ? items : []
            for (var n = 0; n < currentItems.length; n += 1) {
              var row = currentItems[n]
              if (row && row.id && dead[String(row.id)]) removed.push({ index: n, row: row })
            }
            // 记下时间戳：接下来 8 秒内，任何拉回来的列表都要再过滤一遍
            var now = Date.now()
            for (var k in dead) {
              if (Object.prototype.hasOwnProperty.call(dead, k)) {
                optimisticDeadRef.current[k] = now
              }
            }

            /** 一个数组过滤掉这些 id。 */
            function without(list) {
              var arr = Array.isArray(list) ? list : []
              return arr.filter(function (row) {
                return !(row && row.id && dead[String(row.id)])
              })
            }

            // ① 右侧当前目录
            setItems(without)
            // ② 搜索结果（同一个文件也可能出现在搜索视图里）
            setSearchItems(without)

            // ③ 客户端列表缓存：当前目录的首屏缓存要同步摘掉，
            //    否则「离开再回来」会从缓存里秒开出已经被删/移走的项。
            var key = cacheKeyOf(parentId, '')
            var hit = listingCacheRef.current[key]
            if (hit && hit.value) {
              listingCacheRef.current[key] = {
                at: hit.at,
                value: {
                  items: without(hit.value.items),
                  nextCursor: hit.value.nextCursor || null,
                },
              }
            }

            // ④ 左树 / 转移面板共用的「这一层有哪些子文件夹」缓存
            var key2 = String(parentId || '/')
            var kids = folderChildrenCacheRef.current[key2]
            if (kids && Array.isArray(kids.folders)) {
              folderChildrenCacheRef.current[key2] = Object.assign({}, kids, {
                folders: without(kids.folders),
              })
            }
            // ⑤ 探测缓存（「有没有子文件夹」）也跟着失效，别让左树留着已删的目录
            for (var id in dead) {
              if (Object.prototype.hasOwnProperty.call(dead, id)) {
                delete kidProbeCache[id]
                delete kidProbeInflight[id]
              }
            }
            return removed
          }

          /**
           * 0.6.5 问题 7：删除失败的**本地回滚**（和 restoreMovedLocally 对称）。
           *
           * 先把「乐观删除窗口」里这几个 id 放掉（否则放回来也会被过滤），
           * 再按原位置插回列表；最后照旧 reload() 做后台校准。
           * 即使 reload() 自己失败，用户也已经看到文件回来了 —— 不会"假消失"。
           */
          function restoreRemovedLocally(removed) {
            var entries = (Array.isArray(removed) ? removed : []).filter(function (entry) {
              return entry && entry.row && entry.row.id
            })
            if (!entries.length) return null
            var dead = {}
            for (var i = 0; i < entries.length; i += 1) {
              var key = String(entries[i].row.id)
              dead[key] = true
              delete optimisticDeadRef.current[key]
            }
            function merge(list) {
              var next = Array.isArray(list) ? list.slice() : []
              var have = {}
              for (var k = 0; k < next.length; k += 1) {
                if (next[k] && next[k].id) have[String(next[k].id)] = true
              }
              // 按原来的下标从小到大插回去，位置尽量和用户看到的保持一致
              var ordered = entries.slice().sort(function (a, b) {
                return Number(a.index) - Number(b.index)
              })
              for (var j = 0; j < ordered.length; j += 1) {
                var id = String(ordered[j].row.id)
                if (have[id]) continue
                var at = Math.min(Math.max(0, Number(ordered[j].index) || 0), next.length)
                next.splice(at, 0, ordered[j].row)
                have[id] = true
              }
              return next
            }
            setItems(merge)
            // 搜索视图只知道"曾经有一行"，没有原始下标，直接并回顶部即可
            setSearchItems(function (previous) {
              var list = Array.isArray(previous) ? previous.slice() : []
              var have = {}
              for (var k = 0; k < list.length; k += 1) {
                if (list[k] && list[k].id) have[String(list[k].id)] = true
              }
              for (var j = 0; j < entries.length; j += 1) {
                var id = String(entries[j].row.id)
                if (!have[id]) list.push(entries[j].row)
              }
              return list
            })
            // 让缓存从服务端重新拿（首屏 fetch 一律 force）
            delete listingCacheRef.current[cacheKeyOf(parentId, '')]
            delete folderChildrenCacheRef.current[String(parentId || '/')]
            return reload()
          }

          /**
           * 移动的乐观更新：源目录里**立刻**摘掉；如果目标目录正是当前目录
           * （正常被 moveTargetProblem 拦着，这里只兜底），就只做「已经是它」的处理。
           *
           * 注意：目标目录**不是**当前目录时，我们不会替用户跳过去 ——
           * 那会让视图乱跑。
           *
           * 🔴 0.5.5：但**目标目录的缓存要顺手补上**这几项。
           * 以前是直接 delete 目标缓存，于是用户移完点进目标目录又要等一次
           * 网络往返（而且 139 有索引滞后，可能还看不到刚移过去的文件）。
           * 现在直接把这几项塞进目标目录的首屏缓存 —— 点进去就是「秒开且已包含」。
           * 后台仍然会校准（fetchListing 首屏一律 force），所以不会一直错下去。
           */
          function dropMovedFromLocalLists(ids, targetId, sources) {
            var dest = String(targetId || '/')
            var here = String(parentId || '/')

            // ① 源目录：立刻摘掉（带 8 秒抑制窗口）
            if (dest !== here) dropFromLocalLists(ids)

            // ② 目标目录：把这几个文件「预置」进首屏缓存，点进去就是最终状态
            var destKey = cacheKeyOf(dest, '')
            var destHit = listingCacheRef.current[destKey]
            var movedRows = Array.isArray(sources) ? sources.filter(function (row) {
              return row && row.id
            }).map(function (row) {
              // 只保留列表需要的字段，别把整条原始对象塞进去
              return {
                id: row.id,
                name: row.name,
                size: Number(row.size) || 0,
                type: row.type === 'folder' ? 'folder' : 'file',
                updatedAt: row.updatedAt || new Date().toISOString(),
              }
            }) : []

            if (movedRows.length) {
              /**
               * ③ 登记「刚移进这个目录」—— 8 秒内任何 /list 结果都会把这几行并回去。
               * 为什么需要：`/move` 本身要好几个秒，这期间服务端列表里**还没有**这些文件，
               * 用户移完点进目标目录会以为没移成功。见 mergeOptimisticallyMoved。
               */
              optimisticMovedRef.current[dest] = { at: Date.now(), rows: movedRows }
              if (destHit && destHit.value && Array.isArray(destHit.value.items)) {
                // 已有缓存：并进去（去重，避免同一次移动被操作两遍时重复）
                var seen = {}
                for (var i = 0; i < movedRows.length; i += 1) seen[String(movedRows[i].id)] = true
                var kept = destHit.value.items.filter(function (row) {
                  return !(row && row.id && seen[String(row.id)])
                })
                listingCacheRef.current[destKey] = {
                  at: Date.now(),
                  value: {
                    items: movedRows.concat(kept),
                    nextCursor: destHit.value.nextCursor || null,
                  },
                }
              } else {
                // 没有缓存：只造一个「包含这几项」的短命缓存。
                // nextCursor 设成 null 表示「不知道还有没有下一页」——
                // 点进去时 fetchListing 会 force 重新拉、并以服务端为准。
                listingCacheRef.current[destKey] = {
                  at: Date.now(),
                  value: { items: movedRows, nextCursor: null },
                }
              }
            } else {
              // 拿不到源项（理论上不会），退回「作废」最稳
              delete listingCacheRef.current[destKey]
            }
            delete folderChildrenCacheRef.current[dest]
          }

          // ------------------------------------------------------ 子目录清单缓存（0.5.2）
          /**
           * 「某个目录下有哪些子文件夹」的共享缓存。
           *
           * 为什么单独做一份：左树、转移面板、右侧列表**都要这份数据**，
           * 以前各拉各的 —— 用户在右侧打开一个目录（已经拿到了全部条目），
           * 再打开转移面板时又从根开始一格格 list，慢就慢在这儿。
           *
           * 现在右侧列表每拉到一页，就顺手把「这一层的文件夹」种进这个缓存；
           * 左树 / 转移面板要展开这一层时直接命中，**零请求、零等待**。
           *
           * 有效期比右侧那个 5 分钟短得多（2 分钟）：树是导航，
           * 结构变了要能较快反映出来；而且任何写操作都会整体清空。
           */
          var FOLDER_CHILDREN_TTL_MS = 2 * 60 * 1000

          function readFolderChildren(id) {
            var key = String(id || '/')
            var hit = sharedPanel.folderChildrenCache[key]
            if (!hit) return null
            if (Date.now() - hit.at > FOLDER_CHILDREN_TTL_MS) {
              delete sharedPanel.folderChildrenCache[key]
              return null
            }
            return hit
          }

          function writeFolderChildren(id, rows, nextCursor) {
            if (!id) return
            var list = Array.isArray(rows) ? rows : []
            var folders = []
            for (var i = 0; i < list.length; i += 1) {
              if (list[i] && list[i].type === 'folder') folders.push(list[i])
            }
            var entry = {
              at: Date.now(),
              folders: folders,
              nextCursor: nextCursor ? String(nextCursor) : '',
            }
            folderChildrenCacheRef.current[String(id)] = entry
            sharedPanel.folderChildrenCache[String(id)] = entry
          }

          /**
           * 拉「某一层的子文件夹」，带 in-flight 去重。
           *
           * 左树和转移面板可能同时展开同一层（用户手快），以前会发两次请求；
           * 现在同一时刻只有一次真实请求，两边共用同一个 promise。
           *
           * 🔴 只会缓存**第一页**。cursor 非空时一定真去打接口 —— 缓存里没有
           * 后续分页的数据，拿缓存冒充「没有更多了」会让左树少掉子文件夹。
           */
          function loadFolderChildren(id, cursor, options) {
            var opts = options || {}
            var key = String(id || '/')
            var pageCursor = cursor ? String(cursor) : ''
            // 允许「先用缓存」：树展开走这条路，命中就零等待。
            if (!pageCursor && opts.cache !== false) {
              var hit = readFolderChildren(key)
              if (hit) {
                return Promise.resolve({
                  rows: null,
                  folders: hit.folders,
                  nextCursor: hit.nextCursor || '',
                  cached: true,
                })
              }
            }
            var inflightKey = key + '|' + pageCursor
            if (folderChildrenInflightRef.current[inflightKey]) {
              return folderChildrenInflightRef.current[inflightKey]
            }
            var promise = api
              .list(key, pageCursor, 50, { force: true })
              .then(function (doc) {
                if (!doc || doc.ok === false) throw new Error((doc && doc.error) || 'load failed')
                var rows = Array.isArray(doc.items) ? doc.items : []
                var nextCursor = doc.nextCursor ? String(doc.nextCursor) : ''
                // 只把第一页写进缓存
                if (!pageCursor) writeFolderChildren(key, rows, nextCursor)
                rememberListing(key, rows)
                return {
                  rows: rows,
                  folders: rows.filter(function (row) { return row && row.type === 'folder' }),
                  nextCursor: nextCursor,
                  cached: false,
                }
              })
              .then(function (result) {
                delete folderChildrenInflightRef.current[inflightKey]
                return result
              })
              .catch(function (failure) {
                delete folderChildrenInflightRef.current[inflightKey]
                throw failure
              })
            folderChildrenInflightRef.current[inflightKey] = promise
            return promise
          }

          function fetchListing(cursor, append) {
            var seq = seqRef.current + 1
            seqRef.current = seq
            var isFirstPage = !cursor
            var cached = isFirstPage ? readListingCache(parentId, '') : null

            // 命中缓存：先秒开，再后台校准。用户看到的就是「立刻响应」。
            if (isFirstPage) {
              if (cached) {
                // 缓存里也可能还留着刚删掉的那一项（缓存是删除前写进去的）
                // 同样，刚移进来的也要并回去（缓存可能是移动前的）
                setItems(mergeOptimisticallyMoved(parentId, filterOptimisticallyDead(cached.items)))
                setNextCursor(cached.nextCursor || null)
                setListLoading(false)
                setListError('')
              } else {
                setListLoading(true)
                setListError('')
              }
            } else {
              setListLoading(true)
              setListError('')
            }

            /**
             * 首屏一律要**新鲜数据**（force），续页照旧。
             *
             * 「先渲染旧缓存、再后台校准」这件事由上面那个 5 分钟客户端缓存负责，
             * 所以这里校准的请求必须真的打到网盘去 —— 不能再让宿主的 60 秒缓存
             * 把它挡回来。这就是「上传完刷新还是旧列表」那条 bug 的收口点。
             */
            return api.list(parentId, cursor || '', undefined, isFirstPage ? { force: true } : undefined)
              .then(function (doc) {
                if (seqRef.current !== seq) return
                var list = Array.isArray(doc.items) ? doc.items : []
                /**
                 * 🔴 0.5.4：把「刚被我们乐观删掉、但服务端索引还没跟上」的项过滤掉。
                 *
                 * 否则「删掉 → 乐观摘掉 → reload 又拉回来」会打成一团，
                 * 用户看到的还是「删了还在」。窗口 8 秒，过了就以服务端为准。
                 */
                list = filterOptimisticallyDead(list)
                /**
                 * 🔴 0.5.5：反过来，**刚移进来**的行也要并回去。
                 *
                 * 移动接口（batchMove）在 139 上要好几秒，这期间 /list 拿到的
                 * 还是移动前的数据。用户移完立刻点进目标目录，就会「看不到刚移过去的文件」。
                 * 所以在窗口内把本地已知移进去的行并进服务端结果（服务端已有则以它为准）。
                 */
                list = mergeOptimisticallyMoved(parentId, list)
                // 顺手把这层目录的「有没有子文件夹」记下来：下次左树要画它的三角标时
                // 直接命中，不用再探测一次。
                // 同时把「这一层有哪些子文件夹」种进共享缓存 —— 左树 / 转移面板
                // 展开这一层时就是零请求（0.5.2 的提速点）。
                if (isFirstPage) {
                  rememberListing(parentId, list)
                  writeFolderChildren(parentId, list, doc.nextCursor)
                }
                setItems(function (previous) { return append ? previous.concat(list) : list })
                setNextCursor(doc.nextCursor || null)
                setListLoading(false)
                if (isFirstPage) {
                  writeListingCache(parentId, '', { items: list, nextCursor: doc.nextCursor || null })
                }
              })
              .catch(function (failure) {
                if (seqRef.current !== seq) return
                setListLoading(false)
                // 有缓存就保持旧内容，只在上面挂一条轻提示，别把整页清空。
                if (cached && isFirstPage) {
                  setListError(t('refreshFailed', { detail: messageOf(failure) }))
                  return
                }
                setListError(t('listFailed', { detail: messageOf(failure) }))
                if (!append) {
                  setItems([])
                  setNextCursor(null)
                }
                logWarn('list failed', failure)
              })
          }

          /**
           * 滚到底部就接上下一批。
           *
           * 判断「到底」用的是「滚动位置 + 可视高度 >= 内容高度 - 阈值」，
           * 留 240px 提前量，滚动手感更连续（不会先看到空白再补上）。
           */
          function maybeLoadMore() {
            if (loadMoreBusyRef.current) return
            if (!nextCursor) return
            if (listLoading || busy) return
            if (searchOpen && searchKeyword.trim() !== '') return
            var el = listScrollRef.current
            if (!el) return
            var remaining = el.scrollHeight - el.scrollTop - el.clientHeight
            if (remaining > LOAD_MORE_THRESHOLD) return
            loadMoreBusyRef.current = true
            var cursor = nextCursor
            /** 兜底：万一 promise 链路没走完，40 秒后强制放行，别永久锁死。 */
            var releaseTimer = setTimeout(function () {
              loadMoreBusyRef.current = false
            }, 40000)
            fetchListing(cursor, true)
              .catch(function () {
                /* fetchListing 内部已经处理错误展示 */
              })
              .then(function () {
                clearTimeout(releaseTimer)
                loadMoreBusyRef.current = false
              })
          }

          /**
           * 内容不够一屏时自动接着拉。
           *
           * 场景：目录里只有 3 项，但还有下一批 —— 这时列表根本滚不动，
           * 用户看不到也滚不到底部，就永远触发不了 maybeLoadMore。
           * 所以每次列表变化后量一下：没填满就再要一批。
           *
           * 用 requestAnimationFrame 让浏览器先完成布局，量到的 scrollHeight 才是真的。
           */
          React.useEffect(function () {
            if (!nextCursor || listLoading) return
            var raf =
              typeof requestAnimationFrame === 'function'
                ? requestAnimationFrame
                : function (fn) { return setTimeout(fn, 16) }
            raf(function () {
              var el = listScrollRef.current
              if (!el) return
              if (listLoading || !nextCursor) return
              if (el.scrollHeight - el.clientHeight <= 4) maybeLoadMore()
            })
          }, [items, nextCursor, listLoading])

          /**
           * 重拉当前目录。
           *
           * ⚠️ 别在这里动左树（以前在注释里藏了一句被压成一行的 clearListingCache()）。
           * 「刷新」按钮会另外调 invalidateTreeKnowledge()；上传落地走的是
           * refreshAfterUpload() → reload()，那种情况下树也要跟着更新 ——
           * 由下面那个「补齐」effect 按 treeEpoch / 目录变化自动处理。
           */
          function reload() {
            clearListingCache()
            return fetchListing('', false)
          }

          React.useEffect(function () {
            loadStatus()
          }, [])

          // 本机存过密码就预填账号 + 勾上「记住密码」；密码本身永远拿不回来（Host 也不回传）。
          // 只问一次；失败就当没存过，绝不影响登录页本身。
          React.useEffect(function () {
            if (loginSavedRef.current) return
            loginSavedRef.current = true
            api.loginSaved()
              .then(function (doc) {
                if (!doc || doc.hasSaved !== true) return
                var account = typeof doc.account === 'string' ? doc.account : ''
                if (account !== '') setLoginAccount(account)
                setRememberPassword(true)
                setSavedHint(t('loginSavedHint'))
              })
              .catch(function (failure) {
                logWarn('login/saved failed', failure)
              })
          }, [])

          React.useEffect(function () {
            if (!authorized) {
              seqRef.current += 1
              setItems([])
              setNextCursor(null)
              setListLoading(false)
              return
            }
            fetchListing('', false)
          }, [parentId, authorized])

          // ------------------------------------------------------ 传输 / 菜单副作用
          // interval 里调的是 ref，所以每次渲染后都把它指向最新一版 fetchTransfers。
          React.useEffect(function () {
            fetchRef.current = fetchTransfers
          })

          /**
           * 进度行的 ref 镜像（0.6.2）。
           *
           * 轮询里 syncUrlItemsWithJobs 要按「当前这批行」算下一批，但它不能读
           * 渲染闭包里的 urlItems（interval 是老的），也不能在 setState updater 里
           * 做副作用。所以每次提交后同步一份到 ref。
           */
          React.useEffect(function () {
            urlItemsRef.current = urlItems || []
          }, [urlItems])

          // 卸载时一定要停表：不在有任务时才轮询，也绝不漏一个野 interval / 定时器。
          React.useEffect(function () {
            return function () {
              stopTransferPolling()
              clearUrlTimers()
              clearNoticeTimer()
              // 复制任务的后台轮询也要停（0.6.1 问题 2 引入的 setTimeout 链）
              var timers = copyTimersRef.current || []
              for (var i = 0; i < timers.length; i += 1) {
                try {
                  clearTimeout(timers[i])
                } catch (failure) {
                  /* 已经跑完了 */
                }
              }
              copyTimersRef.current = []
            }
          }, [])

          // 挂载（或重新授权）时先拉一次任务列表；有任务在跑它自己会开表。
          React.useEffect(function () {
            if (!authorized) {
              jobsRef.current = []
              setJobs([])
              stopTransferPolling()
              return
            }
            fetchTransfers()
          }, [authorized])

          // 下载目录：localStorage 优先，其次用 Host 给的默认值；用户改过就不再覆盖。
          React.useEffect(function () {
            if (downloadDirReadyRef.current || downloadDir !== '') return
            var stored = readDownloadDir()
            /**
             * 0.6.5 问题 9：`/status` 不再回完整默认下载目录（只回末级目录名）。
             *
             * 所以这里**不能再拿它当落点**：只有末级名拼不出可用路径。
             * 用户没手选过目录时留空，第一次下载 / 打开下载目录会走宿主的默认目录，
             * 由 `/reveal-download-folder` 把完整路径回一次（见 openDownloadFolder）。
             * 仍然保留旧字段兼容（老宿主会回 defaultDownloadDir）。
             */
            var fallback = status && typeof status.defaultDownloadDir === 'string'
              ? status.defaultDownloadDir
              : ''
            var initial = stored || fallback
            if (!initial) return
            downloadDirReadyRef.current = true
            setDownloadDir(initial)
          }, [status, downloadDir])

          // 菜单刚打开：量一次尺寸，会溢出视口就翻到光标左/上方。
          useLayout(function () {
            if (!menu || menu.placed) return
            var left = menu.x
            var top = menu.y
            var node = menuRef.current
            var rect = node && typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null
            if (rect) {
              var width = Number(rect.width) || 0
              var height = Number(rect.height) || 0
              var vw = typeof window !== 'undefined' ? Number(window.innerWidth) || 0 : 0
              var vh = typeof window !== 'undefined' ? Number(window.innerHeight) || 0 : 0
              if (vw > 0 && width > 0 && left + width > vw - 8) left = Math.max(8, menu.x - width)
              if (vh > 0 && height > 0 && top + height > vh - 8) top = Math.max(8, menu.y - height)
            }
            // placed 无论如何都要落下：量不到尺寸时也得把菜单亮出来，不能一直藏着。
            setMenu(function (previous) {
              if (!previous || previous.placed) return previous
              return { x: left, y: top, item: previous.item, placed: true }
            })
          }, [menu])

          // ------------------------------------------------------ 拖放上传
          /*
           * 拖放上传（0.3.5 重做）。
           *
           * 用户要求：去掉右键里的「拖动上传」那一项 —— 拖拽不该先开一个面板。
           * 现在**右侧文件区本身**就是投放区：把文件拖到「名称列那一条竖线右边、
           * 容量条下面」这一整块（列头、行、空白处都算），松手就传到当前打开的目录。
           *
           * 事件处理函数（stopDragEvent / handleDrop / onDragEnter / onDragOver /
           * onDragLeave）都在下面「投放」那一节，这里只是把设计意图记在原地。
           */
          React.useEffect(function () {
            if (!menu) return undefined
            function close() { setMenu(null) }
            function onPointer(event) {
              var node = menuRef.current
              var target = event ? event.target : null
              if (node && target && (node === target ||
                  (typeof node.contains === 'function' && node.contains(target)))) return
              close()
            }
            function onKey(event) {
              if (event && event.key === 'Escape') close()
            }
            if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
              document.addEventListener('mousedown', onPointer, true)
              document.addEventListener('contextmenu', onPointer, true)
              document.addEventListener('keydown', onKey, true)
            }
            if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
              window.addEventListener('scroll', close, true)
              window.addEventListener('resize', close, true)
              window.addEventListener('blur', close, true)
            }
            return function () {
              if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
                document.removeEventListener('mousedown', onPointer, true)
                document.removeEventListener('contextmenu', onPointer, true)
                document.removeEventListener('keydown', onKey, true)
              }
              if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
                window.removeEventListener('scroll', close, true)
                window.removeEventListener('resize', close, true)
                window.removeEventListener('blur', close, true)
              }
            }
          }, [menu])

          // ------------------------------------------------------ 动作
          /**
           * 成功就重拉列表 + 状态；失败显示 banner，绝不往外抛。
           *
           * 0.6.5 问题 7：`onFailure` 是失败时的**本地回滚回调**（可选）。
           * 以前这里 catch 里只 setListError + logWarn，然后返回 null；
           * 调用方（删除）拿到 null 后再 reload() —— 但下一步就是网络，
           * reload() 自己也可能失败，而且 139 有索引滞后。于是乐观摘掉的
           * 条目会一直"假消失"到 8 秒窗口过期。现在：
           *   · catch 里先调用 onFailure(failure) 把摘掉的项立刻放回列表；
           *   · 同时 setListError 给出「删除失败，文件已恢复显示：…」；
           *   · 移动走自己那套 restoreMovedLocally()（它不经过 runMutation）。
           */
          function runMutation(factory, onFailure) {
            setBusy(true)
            setListError('')
            return factory()
              .then(function () {
                setBusy(false)
                loadStatus()
                // 增删改之后，「哪个文件夹还有下一级」的结论也可能变了 ——
                // 不清掉的话，删空的目录会一直挂着箭头。
                invalidateTreeKnowledge()
                return reload()
              })
              .catch(function (failure) {
                setBusy(false)
                if (typeof onFailure === 'function') {
                  var restored = null
                  try {
                    restored = onFailure(failure)
                  } catch (rollbackFailure) {
                    logWarn('mutation rollback failed', rollbackFailure)
                  }
                  var failMessage = t('removeFailedRestored', { detail: messageOf(failure) })
                  setListError(failMessage)
                  /**
                   * 🔴 onFailure 里通常会 reload()，而 fetchListing 开头会 setListError('')
                   * 把刚设的提示清掉 —— 那用户就又只看到文件回来、不知道为什么。
                   * 所以在 reload 结束之后再写一次提示（reload 失败也照样写）。
                   */
                  if (restored && typeof restored.then === 'function') {
                    return restored.then(function () {
                      setListError(failMessage)
                      return restored
                    }, function () {
                      setListError(failMessage)
                      return null
                    })
                  }
                  return restored
                }
                setListError(t('actFailed', { detail: messageOf(failure) }))
                logWarn('mutation failed', failure)
                return null
              })
          }

          /**
           * 账号密码登录。
           *
           * 客户端先校验：账号或密码为空就**不发请求**（Host 那边也会拒，但没必要多跑一趟）。
           * 失败时账号必须留着 —— 用户重输密码就行，别逼他再打一遍手机号。
           * 成功时密码一律清空；只有没勾「记住密码」才连账号一起清掉（勾了的话
           * Host 已经把它存下来了，下次进来要预填）。
           */
          function submitLogin() {
            if (loginBusy) return
            var account = loginAccount.trim()
            var password = loginPassword
            if (!account || !password) {
              setLoginError(t('loginEmpty'))
              setLoginNotice('')
              return
            }
            var remember = rememberPassword === true
            setLoginBusy(true)
            setLoginError('')
            setLoginNotice('')
            api.login(account, password, remember)
              .then(function (doc) {
                setLoginBusy(false)
                setLoginPassword('')
                if (!remember) setLoginAccount('')
                setLoginNotice(t('loginOk') + (doc && doc.accountMasked ? ' · ' + doc.accountMasked : ''))
                if (remember) setSavedHint(t('loginSavedHint'))
                // /login 已经回传 accountMasked / quota：先乐观更新，不等第二次 /status。
                setStatus(function (previous) {
                  var base = previous && typeof previous === 'object' ? previous : {}
                  return {
                    ok: true,
                    authorized: true,
                    accountMasked: (doc && doc.accountMasked) || base.accountMasked || '',
                    expiresAt: typeof base.expiresAt === 'number' ? base.expiresAt : null,
                    credentialFileName: base.credentialFileName || '',
                    quota: (doc && doc.quota) || base.quota || null,
                    quotaError: (doc && doc.quotaError) || '',
                    host: base.host || null,
                    userDomainId: base.userDomainId || null,
                  }
                })
                setStack([])
                loadStatus().then(function () { reload() })
              })
              .catch(function (failure) {
                setLoginBusy(false)
                // 原样显示 Host 的 error（例如「账号或密码不正确」），不翻译、不改写。
                setLoginError(messageOf(failure))
                logWarn('login failed', failure)
              })
          }

          function saveAuth() {
            var authorization = authValue.trim()
            var userDomainId = udValue.trim()
            if (!authorization) {
              setAuthError(t('notAuthorized'))
              return
            }
            setAuthBusy(true)
            setAuthError('')
            setAuthNotice('')
            api.auth(authorization, userDomainId)
              .then(function (doc) {
                setAuthBusy(false)
                setAuthValue('')
                setReauthOpen(false)
                setAuthNotice(t('authOk') + (doc && doc.accountMasked ? ' · ' + doc.accountMasked : ''))
                // /auth 已经回传 accountMasked / quota：先乐观更新，不等第二次 /status。
                setStatus(function (previous) {
                  var base = previous && typeof previous === 'object' ? previous : {}
                  return {
                    ok: true,
                    authorized: true,
                    accountMasked: (doc && doc.accountMasked) || base.accountMasked || '',
                    expiresAt: typeof base.expiresAt === 'number' ? base.expiresAt : null,
                    credentialFileName: base.credentialFileName || '',
                    quota: (doc && doc.quota) || base.quota || null,
                    host: base.host || null,
                    userDomainId: userDomainId || base.userDomainId || null,
                  }
                })
                setStack([])
                loadStatus().then(function () { reload() })
              })
              .catch(function (failure) {
                setAuthBusy(false)
                setAuthError(messageOf(failure))
                logWarn('auth failed', failure)
              })
          }

          function clearAuth() {
            if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
              if (!window.confirm(t('clearConfirm'))) return
            }
            setAuthBusy(true)
            setAuthError('')
            api.clearAuth()
              .then(function () {
                setAuthBusy(false)
                setAuthNotice('')
                setReauthOpen(false)
                setAuthValue('')
                setUdValue('')
                setStack([])
                setItems([])
                setNextCursor(null)
                return loadStatus()
              })
              .catch(function (failure) {
                setAuthBusy(false)
                setAuthError(messageOf(failure))
                logWarn('clear auth failed', failure)
              })
          }

          function openReauth() {
            setReauthOpen(true)
            setAuthValue('')
            setUdValue((status && status.userDomainId) || '')
            setAuthError('')
            setAuthNotice('')
          }

          /**
           * 进入一个文件夹。
           *
           * 🔴 0.5.3：这里以前是 `setStack(stack.concat([...]))` —— **读的是渲染时的闭包**。
           *
           * 但「双击文件夹」在浏览器里会连着触发 `click, click, dblclick` 三个事件：
           *   · 文件夹名字那个按钮的 onClick → enterFolder（第 1 次）
           *   · 第二次 click 又进一次           → enterFolder（第 2 次）
           *   · 行的 onDoubleClick              → enterFolder（第 3 次）
           * 三次都拿着**同一个**旧 stack 去 concat，于是同一个目录被压进去 2~3 遍，
           * 面包屑就成了 `/我的应用收藏/2025年度云生活报告/2025年度云生活报告`。
           *
           * 修法两条一起上：
           *   ① 改成函数式更新（拿最新 stack），彻底消掉闭包旧值；
           *   ② 幂等去重 —— 目标已经在栈里就截到那一级，已经是末级就什么都不做。
           *      这样「手快连点」「树/列表两边同时点进来」都只会有一个结果。
           */
          function enterFolder(item) {
            if (!item || !item.id) return
            // 复制中的占位文件夹没有真实 id，进去只会拉一个不存在的目录
            if (blockPendingRows([item])) return
            var targetId = String(item.id)
            // 导航历史（← / → 用）：只在真的换了目录时记一笔
            pushNavHistory()
            setStack(function (previous) {
              var list = Array.isArray(previous) ? previous : []
              for (var i = 0; i < list.length; i += 1) {
                if (list[i] && String(list[i].id) === targetId) {
                  // 已经在路径里：截到那一级（等于「回到它」），不重复入栈
                  return i === list.length - 1 ? list : list.slice(0, i + 1)
                }
              }
              return list.concat([{ id: item.id, name: item.name }])
            })
          }

          function goCrumb(index) {
            pushNavHistory()
            setStack(function (previous) {
              var list = Array.isArray(previous) ? previous : []
              return list.slice(0, index + 1)
            })
          }

          function goRoot() {
            pushNavHistory()
            setStack([])
          }

          // ================================================================
          // 0.3.0 目录树
          // ================================================================

          /**
           * 🔴 网盘接口**不返回「这个文件夹有几个子项」**（folder 的 size 恒为 null，
           * 也没有 fileCount / childCount 之类字段，实测确认过）。
           *
           * 所以「有没有下级」只能问一次。这里做的是：
           *   · 展开父节点后，并发探测它的每个子文件夹（pageSize=1，最轻）；
           *   · 结果进内存缓存，同一次会话里不重复问；
           *   · 探测到「有」才给箭头 —— 所以永远不会出现「先有箭头、点一下没了」。
           */
          /**
           * 「这个文件夹有没有下级」的缓存。
           *
           * ⚠️ 必须有有效期：以前是永久缓存，结果用户把某个目录的子文件夹删光之后，
           * 箭头还一直挂着（缓存里还是「有」），看着像坏了。
           * 现在 45 秒过期，并且任何增删改都会整体作废（invalidateTreeKnowledge）。
           */
          var kidProbeCache = sharedPanel.kidProbeCache
          /** 正在探测中的 folderId，避免同一目录被并发探测两次。 */
          var kidProbeInflight = sharedPanel.kidProbeInflight
          var KID_PROBE_TTL_MS = 45 * 1000
          /**
           * 树的「重新加载节拍器」。
           *
           * treeEpoch 一变，负责拉子目录的 effect 就跑一遍；
           * treeLoadTryAt / treeFailCount 用来做重试节流 —— 网络抖一下就重拉，
           * 但不会变成死循环（间隔按 1s / 2s / 4s 递增，最多 30 秒一次）。
           */
          var treeEpochState = React.useState(0)
          var treeEpoch = treeEpochState[0]
          var setTreeEpoch = treeEpochState[1]
          var treeLoadTryAt = React.useRef(Object.create(null))
          var treeFailCount = React.useRef(Object.create(null))

          /**
           * 把「树的结构知识」作废：探测缓存、已加载标记。
           *
           * 🔴 这里踩过一个很讨厌的坑（0.3.5 修）：原来的实现是直接把整棵树重置成
           * `{ id:'/', open:true, loaded:false, children: [] }`。
           * 于是只要在**根目录**点一次「刷新」（或者新建/改名/删除之后），
           * 树就只剩一个孤零零的 `/` —— 因为重新拉子目录是靠
           * `useEffect(..., [parentId, authorized])` 触发的，而在根目录上
           * parentId 根本没变，effect 不会重跑，`loadTreeChildren('/')` 永远等不到。
           * 上传完文件有概率看起来像这样，也是同一条链（runMutation → 这里 → 清空）。
           *
           * 现在改成两步：
           *   1. **保留 children 和 open**，只把 loaded 标成 false（旧内容继续可见，
           *      不会出现「树先塌掉再长回来」的闪烁）；
           *   2. bump 一个 treeEpoch，让依赖它的 effect 立刻重新拉一遍。
           * 哪怕这一次拉失败，还有下面那个「补齐」effect 按节流重试。
           */
          function invalidateTreeKnowledge() {
            kidProbeCache = Object.create(null)
            kidProbeInflight = Object.create(null)
            sharedPanel.kidProbeCache = kidProbeCache
            sharedPanel.kidProbeInflight = kidProbeInflight
            treeLoadTryAt.current = Object.create(null)
            treeFailCount.current = Object.create(null)
            setTreeRoot(function (current) {
              return markTreeStale(current)
            })
            setTreeEpoch(function (previous) { return previous + 1 })
          }

          /** 把一棵子树的 loaded 全部标成 false（**保留 children / open / hasKids**）。 */
          function markTreeStale(node) {
            if (!node) return node
            var kids = node.children || []
            var mapped = kids.map(markTreeStale)
            var changed = mapped.some(function (kid, index) { return kid !== kids[index] })
            if (!changed && node.loaded === false) return node
            return Object.assign({}, node, {
              loaded: false,
              children: mapped,
            })
          }

          /**
           * 拿「这个目录里有没有**子文件夹**」。
           *
           * 🔴 这里踩过坑：一开始判的是 `items.length > 0`（这个目录里有没有任何东西），
           * 结果「手机视频」这种只放了一堆视频文件、没有子文件夹的目录，
           * 也被判成「有下级」→ 树里挂了个箭头，但点开什么都没有。
           *
           * 正确判据是 **至少有一个 type === 'folder'**。
           * 麻烦在于列表按修改时间排序、文件和文件夹混在一起，
           * 第一页可能全是文件 —— 所以「这一页没有文件夹」还得往后确认。
           *
           * 🔴 0.4.0 性能修正（用户反馈「点文件夹箭头反应太慢」）：
           * 以前是 `pageSize=10` 且最多翻 3 页 = **最多 3 次往返**去回答一个布尔问题。
           * 实测单次 200~900ms，三个来回就是一秒多；而且树里十几个文件夹同时探测时
           * 会一口气打满浏览器对同源的 6 个连接，把用户真正要的那次「展开」请求堵在后面
           * —— 这才是「点了箭头要等很久」的真实原因。
           *
           * 现在改成 `pageSize=50` 只请求**一次**（50 条里还找不到文件夹，就认为没有：
           * 一个塞了 50 个文件还没有子文件夹的目录，很可能压根就没有子文件夹），
           * 并把并发压到 2、错峰发起（见 probeTreeKids）。
           */
          function probeKid(folderId) {
            var cached = kidProbeCache[folderId]
            if (cached !== undefined && Date.now() - cached.at < KID_PROBE_TTL_MS) {
              return Promise.resolve(cached.has)
            }
            if (kidProbeInflight[folderId]) return kidProbeInflight[folderId]
            /**
             * 0.6.7：面板级共享的「这一层有哪些子文件夹」缓存已经拿到过列表，
             * 直接就能回答「有没有下级」，不用再发一次探测请求。
             */
            var knownKids = sharedPanel.folderChildrenCache[String(folderId)]
            if (knownKids && Array.isArray(knownKids.folders) && Date.now() - knownKids.at <= FOLDER_CHILDREN_TTL_MS) {
              var knownHas = knownKids.folders.length > 0
              kidProbeCache[folderId] = { has: knownHas, at: Date.now() }
              return Promise.resolve(knownHas)
            }

            var p = api.list(folderId, '', 50)
              .then(function (doc) {
                var items = doc && Array.isArray(doc.items) ? doc.items : []
                var has = false
                for (var i = 0; i < items.length; i += 1) {
                  if (items[i] && items[i].type === 'folder') {
                    has = true
                    break
                  }
                }
                kidProbeCache[folderId] = { has: has, at: Date.now() }
                // 顺手把这层列表种进共享缓存：右树 / 转移面板 / 切回标签都直接用
                if (typeof writeFolderChildren === 'function') {
                  writeFolderChildren(folderId, items, doc && doc.nextCursor ? doc.nextCursor : '')
                }
                return has
              })
              .catch(function () {
                // 探测失败就先当作「未知」，不要缓存成 false（否则会永久少一个箭头）
                return null
              })
              .then(function (has) {
                delete kidProbeInflight[folderId]
                return has
              })
            kidProbeInflight[folderId] = p
            return p
          }

          /**
           * 把「一次刚拿到的目录列表」直接记进探测缓存。
           *
           * 🔴 这是 0.4.3 的关键优化：**任何一个已经拿到手的目录列表，都能回答
           * 「这个目录有没有子文件夹」**，没必要为它再发一次探测请求。
           *
           * 什么场合会用到：
           *   · 右侧列表每打开一个目录 → 那个目录的子目录结论立刻就有；
           *   · 用户顺着树点进某个目录 → 同理；
           *   · 展开树节点时本来就会拉一次列表 → 结论顺手就记下了。
           *
           * 于是「回访过的目录」永远是零延迟出现三角标，
           * 只有**这一次会话里第一次见到**的目录才需要真的探测一次。
           */
          function rememberListing(parentId, items) {
            if (!parentId) return
            var list = Array.isArray(items) ? items : []
            var hasFolder = false
            for (var i = 0; i < list.length; i += 1) {
              if (list[i] && list[i].type === 'folder') {
                hasFolder = true
                break
              }
            }
            kidProbeCache[parentId] = { has: hasFolder, at: Date.now() }
          }

          /**
           * 批量探测一组子文件夹。
           *
           * 🔴 0.4.2：**立刻发起、并发拉满**。
           *
           * 之前两个版本在这件事上分别走偏了一次，记下来免得再走回去：
           *
           *   0.3.x：`pageSize=10` 且最多翻 3 页 → 回答一个布尔问题要最多 3 次往返，
           *          而且树里十几个目录同时探测会打满浏览器对同源的 6 条连接，
           *          用户真正点的那个「展开」反而排在后面 → **点箭头要等好几秒**。
           *
           *   0.4.0：为了掩盖这个慢，把「未知」当成「有下级」先画三角标，
           *          再把探测推到后台（并发 1、延后 2 秒）→ 慢的问题被藏起来了，
           *          代价是**空文件夹也会先长出三角标、几秒后才消失**（用户明确否掉）。
           *
           * 现在回到正解：不糊弄显示，而是把探测本身做快 ——
           *   · 每个目录只发**一次**请求（pageSize=50），一次往返就有结论；
           *   · 立刻发起（不延迟）；
           *   · 并发 10：典型目录（一屏 10 个左右子文件夹）**一轮就全部问完**，
           *     不会出现「先出来 4 个三角标、再过 200ms 又冒 3 个」那种逐步跳变；
           *   · 已经在飞的同一个目录不会重复发（kidProbeInflight 去重）；
           *   · **任何已经拿到手的目录列表都会写进缓存**（rememberListing），
           *     所以回访过的目录永远是零延迟出现三角标。
           *
           * 实测（真实账号、根目录 9 个子文件夹）：全部结论在 **约 600ms** 内落地，
           * 单个探测 118~585ms，基本就是一次网络往返的下限。
           */
          var PROBE_CONCURRENCY = 10
          var probeQueue = []
          var probeRunning = 0
          var probeKickTimer = null
          /**
           * 这一轮探测里已经拿到、但还没写进树的结论。
           *
           * 🔴 0.6.0 第 4 条（「优化文件夹树状文件和传输文件选择时树状文件的显示速度」）：
           * 以前每探测完一个目录就调一次 `applyProbeResult`，而它内部是一次
           * `setTreeRoot(replaceTreeNode(...))` —— **一次树遍历 + 一次重渲染**。
           * 一屏 10 个子目录 = 10 次遍历 + 10 次重渲染，树越大越慢，
           * 而且三角标是一个一个「蹦」出来的（每渲染一次冒一个）。
           *
           * 现在改成**攒一小批再写**：同一个父目录下的结论先收进这个 map，
           * 用 setTimeout(0) 合并成一次 setTreeRoot。视觉上三角标是一起出现的，
           * 渲染次数从 N 降到 1。
           */
          var probePending = Object.create(null)
          var probeFlushTimer = null

          function scheduleProbeFlush() {
            if (probeFlushTimer !== null) return
            probeFlushTimer = setTimeout(function () {
              probeFlushTimer = null
              flushProbeResults()
            }, 0)
          }

          /** 把 probePending 里攒下的结论一次性写进树（每个父目录只遍历一次）。 */
          function flushProbeResults() {
            var pending = probePending
            probePending = Object.create(null)
            var parents = Object.keys(pending)
            if (!parents.length) return
            setTreeRoot(function (current) {
              var root = current
              for (var i = 0; i < parents.length; i += 1) {
                var parentId = parents[i]
                var answers = pending[parentId]
                if (!answers) continue
                root = replaceTreeNode(root, parentId, function (node) {
                  var kids = node.children || []
                  var changed = false
                  var next = kids.map(function (kid) {
                    var key = String(kid.id)
                    if (!Object.prototype.hasOwnProperty.call(answers, key)) return kid
                    var has = answers[key]
                    if (kid.hasKids === has) return kid
                    changed = true
                    return Object.assign({}, kid, { hasKids: has })
                  })
                  if (!changed) return node
                  return Object.assign({}, node, { children: next })
                })
              }
              return root
            })
          }

          function pumpProbeQueue() {
            while (probeRunning < PROBE_CONCURRENCY && probeQueue.length) {
              /**
               * 🔴 这里必须用 IIFE 把 task 锁进闭包作用域，**不能用 `var task = shift()`**。
               *
               * 踩过的坑：原来写的是
               *     var task = probeQueue.shift()
               *     probeKid(task.folderId).then(function (has) {
               *       applyProbeResult(task.parentId, task.folderId, has)   // ← 读的是最后一次的 task
               *     })
               * `var` 是函数作用域，while 循环里每一轮赋的都是同一个变量。于是**所有**
               * 异步回调读到的都是循环结束时那个 task —— 9 个目录的探测结果全写到了
               * 最后那个文件夹头上，其余 8 个永远停在「未知」。
               *
               * 表现：树里只有 1~2 个三角标，等多久都不补齐。
               */
              ;(function (task) {
                probeRunning += 1
                probeKid(task.folderId)
                  .then(function (has) {
                    if (has === null || has === undefined) return
                    var bucket = probePending[task.parentId]
                    if (!bucket) {
                      bucket = Object.create(null)
                      probePending[task.parentId] = bucket
                    }
                    bucket[String(task.folderId)] = has
                    scheduleProbeFlush()
                  })
                  .catch(function () {
                    /* probeKid 自己已经吞掉错误了，这里只是兜底 */
                  })
                  .then(function () {
                    probeRunning -= 1
                    pumpProbeQueue()
                  })
              }(probeQueue.shift()))
            }
          }

          /** 兼容老调用点：单个结论直接进同一套合并写。 */
          function applyProbeResult(parentIdValue, folderId, has) {
            if (has === null || has === undefined) return
            var bucket = probePending[parentIdValue]
            if (!bucket) {
              bucket = Object.create(null)
              probePending[parentIdValue] = bucket
            }
            bucket[String(folderId)] = has
            scheduleProbeFlush()
          }

          function probeTreeKids(parentIdValue, folders) {
            var now = Date.now()
            var targets = []
            /** 缓存里已经有答案的，**同步**写回树，一个请求都不发。 */
            var answers = Object.create(null)
            var anyAnswer = false
            for (var k = 0; k < folders.length && k < 60; k += 1) {
              var folder = folders[k]
              if (!folder || !folder.id) continue
              var cached = kidProbeCache[folder.id]
              if (cached !== undefined && now - cached.at < KID_PROBE_TTL_MS) {
                answers[String(folder.id)] = cached.has
                anyAnswer = true
                continue
              }
              if (targets.length < 30) targets.push(folder)
            }
            /**
             * 🔴 这条是 0.6.0 的提速关键：**已知的结论不该等网络**。
             *
             * 以前这里只要有一个目录没探过，已知的那些也要等一轮 setTimeout 之后
             * 才可能被写进树（其实它们压根没进队列，等于永远不写）——
             * 表现就是「展开过的目录，收起来再展开，三角标先消失一下再回来」。
             * 现在先把缓存里的答案一次写进去，再只为未知的目录发请求。
             */
            if (anyAnswer) {
              var bucket = probePending[parentIdValue]
              if (!bucket) {
                bucket = Object.create(null)
                probePending[parentIdValue] = bucket
              }
              for (var key in answers) {
                if (Object.prototype.hasOwnProperty.call(answers, key)) bucket[key] = answers[key]
              }
              scheduleProbeFlush()
            }
            if (!targets.length) return
            for (var i = 0; i < targets.length; i += 1) {
              probeQueue.push({ parentId: parentIdValue, folderId: targets[i].id })
            }
            /**
             * 下一帧就开始，不拖。
             *
             * 用 setTimeout(0) 而不是同步 pump：让当前这一帧的渲染（把子目录画出来）
             * 先提交完，再发请求 —— 否则十几个请求会在同一次渲染里挤着发出去。
             * 但**绝不延迟到秒级**：那正是「三角标半天不出来」的原因。
             */
            if (probeKickTimer === null) {
              probeKickTimer = setTimeout(function () {
                probeKickTimer = null
                pumpProbeQueue()
              }, 0)
            } else {
              pumpProbeQueue()
            }
          }

          /**
           * 拖动「左树 / 右列表」中间那条分隔线来调宽度。
           *
           * 范围按用户要求卡死：
           *   · 最左：让左树刚好还能看清一级目录名（≈ 130px）；
           *   · 最右：不超过整个面板的一半 —— 再往右列表就没地方了。
           * 拖的时候给 body 加一个全局 cursor，避免鼠标移出分隔线后光标乱跳。
           */
          var TREE_MIN_WIDTH = 130

          function beginTreeResize(event) {
            // 只响应左键
            if (event.button !== undefined && event.button !== 0) return
            event.preventDefault()
            event.stopPropagation()
            var handle = event.currentTarget
            var treeEl = handle && handle.parentNode ? handle.parentNode.querySelector('.mc-exTree') : null
            var startX = event.clientX
            var startWidth = treeEl ? treeEl.getBoundingClientRect().width : 200
            setResizing(true)

            function maxWidth() {
              // 「页面中间」= 面板宽度的一半（面板宽度取 .mc-exBody 的宽度）
              var body = treeEl && treeEl.parentNode ? treeEl.parentNode : null
              var total = body ? body.getBoundingClientRect().width : (typeof window !== 'undefined' ? window.innerWidth : 1200)
              return Math.max(TREE_MIN_WIDTH + 40, Math.floor(total / 2))
            }

            function onMove(moveEvent) {
              // 拖动时吃掉默认行为：否则浏览器可能把它当文本选择/页面拖动
              if (typeof moveEvent.preventDefault === 'function') moveEvent.preventDefault()
              if (typeof moveEvent.stopPropagation === 'function') moveEvent.stopPropagation()
              var delta = moveEvent.clientX - startX
              var next = startWidth + delta
              var limit = maxWidth()
              if (next < TREE_MIN_WIDTH) next = TREE_MIN_WIDTH
              if (next > limit) next = limit
              setTreeWidth(Math.round(next))
            }

            function onUp() {
              setResizing(false)
              try {
                if (typeof document !== 'undefined') {
                  document.removeEventListener('mousemove', onMove, true)
                  document.removeEventListener('mouseup', onUp, true)
                  document.body.style.cursor = ''
                  document.body.style.userSelect = ''
                }
              } catch (failure) {
                /* 清理失败无所谓 */
              }
            }

            try {
              if (typeof document !== 'undefined') {
                document.addEventListener('mousemove', onMove, true)
                document.addEventListener('mouseup', onUp, true)
                document.body.style.cursor = 'col-resize'
                document.body.style.userSelect = 'none'
              }
            } catch (failure) {
              onUp()
            }
          }

          /** 双击分隔线 = 恢复自适应宽度。 */
          function resetTreeWidth() {
            setTreeWidth(null)
          }

          /** 在树里按 id 找节点，返回 { node, parentList, index }。 */          function findTreeNode(id, node, parentList, index) {
            node = node || treeRoot
            parentList = parentList || null
            index = index === undefined ? -1 : index
            if (node.id === id) return { node: node, parentList: parentList, index: index }
            var kids = node.children || []
            for (var i = 0; i < kids.length; i += 1) {
              var hit = findTreeNode(id, kids[i], kids, i)
              if (hit) return hit
            }
            return null
          }

          /** 不可变地替换树里某个节点（React 要新对象才会重渲染）。 */
          function replaceTreeNode(root, id, updater) {
            if (root.id === id) return updater(root)
            var kids = root.children || []
            var changed = false
            var nextKids = kids.map(function (kid) {
              var next = replaceTreeNode(kid, id, updater)
              if (next !== kid) changed = true
              return next
            })
            if (!changed) return root
            var copy = Object.assign({}, root)
            copy.children = nextKids
            return copy
          }

          /**
           * 加载某个树节点的子目录。
           *
           * 只取**文件夹**，文件不进树（资源管理器左树也不列文件）。
           * 一页 10 条的限制还在，这里循环翻页直到拿完 —— 树节点通常不多，
           * 但如果真遇到几百个子目录，最多翻 8 页就停，避免卡死。
           */
          /**
           * 加载某个树节点的子目录。
           *
           * ⚠️ 性能要点：**只取第一页**。
           * 以前是串行翻页最多 8 页，按实测 pageSize=10 一次约 1.3 秒算，
           * 一个放 30 个子文件夹的目录要翻 3 页 ≈ 4 秒 —— 点开树要等这么久，
           * 这就是「目录打开慢」的主要来源。
           *
           * 树只是导航，第一页（10 项）已经够用；真还有更多，末尾会多出一个
           * 「继续加载」的伪节点，用户点了再接下一页。右侧列表才是看全量的地方。
           */
          function loadTreeChildren(id, cursor) {
            var hit = findTreeNode(id)
            if (!hit) return
            if (hit.node.loading) return
            // 节流：刚失败过的目录别立刻再打一次（界面会抖，请求也白费）。
            var now = Date.now()
            var lastTry = Number(treeLoadTryAt.current[id]) || 0
            var fails = Number(treeFailCount.current[id]) || 0
            if (!cursor && fails > 0 && now - lastTry < Math.min(30_000, 1000 * Math.pow(2, fails - 1))) {
              return
            }
            treeLoadTryAt.current[id] = now
            var appending = !!cursor
            setTreeRoot(function (current) {
              return replaceTreeNode(current, id, function (node) {
                return Object.assign({}, node, { loading: true })
              })
            })
            /**
             * 拉这一层的目录。
             *
             * 0.5.2 提速：走共享的 loadFolderChildren()，命中缓存就**同步返回** ——
             * 右侧列表刚刚打开过这个目录的话，展开左树这一层是零请求的。
             * 刷新 / 写操作之后 clearListingCache() 会把缓存整体作废，所以不会看到旧结构。
             */
            loadFolderChildren(id, cursor || '')
              .then(function (result) {
                var rows = Array.isArray(result.rows) ? result.rows : []
                var folders = Array.isArray(result.folders) ? result.folders : []
                // 这次列表本身就回答了「这个目录有没有子文件夹」，记进探测缓存。
                if (!result.cached && rows.length) rememberListing(id, rows)
                var more = result.nextCursor ? String(result.nextCursor) : ''
                // 空目录：把 open 收回 false，并且记下「确实没有下级」，
                // 这样用户点了一下之后箭头不会留着、也不会再显示。
                //
                // ⚠️ 但「空」不能是因为**还没写完**。刚传完文件再拉列表时，
                // 服务端有可能会先回一页空结果（索引滞后），这时候如果把
                // children 清空，树就真的塌成只剩一个 / 了。所以：
                // 只有在「本来就没子节点」或者「连续两次都拉到空的」时才清。
                var isEmpty = folders.length === 0 && !more
                var emptyStreak = isEmpty ? (Number(treeFailCount.current[id + '|empty']) || 0) + 1 : 0
                treeFailCount.current[id + '|empty'] = emptyStreak
                treeFailCount.current[id] = 0
                /**
                 * 这一次的「空」是否可疑：之前明明有子节点，但第一回就拉到了空。
                 * ⚠️ 必须在上一次 state 的 updater 里判断 —— 外面拿到的 hit 是
                 * 发起请求那一刻的快照，children 可能已经变了。
                 */
                var suspicious = { value: false }
                setTreeRoot(function (current) {
                  return replaceTreeNode(current, id, function (node) {
                    var previous = node.children || []
                    if (isEmpty && previous.length > 0 && emptyStreak < 2) {
                      suspicious.value = true
                      // 这一次的空结果不可信：原样留着旧子节点，只把 loading 放掉。
                      return Object.assign({}, node, { loading: false })
                    }
                    if (isEmpty) kidProbeCache[id] = { has: false, at: Date.now() }
                    var mapped = folders.map(function (folder) {
                      // 已经展开过的节点保留展开状态与已缓存的子节点
                      var old = previous.filter(function (kid) {
                        return kid.id === folder.id
                      })[0]
                      return {
                        id: folder.id,
                        name: folder.name,
                        open: old ? old.open : false,
                        loading: false,
                        loaded: old ? old.loaded : false,
                        children: old ? old.children : [],
                        // 已知有没有子目录（探测后填），未知就是 null
                        /**
                         * 0.6.7：切回标签 / 重新展开时，如果探测缓存里已经有结论
                         * （面板级共享，45 秒内），直接带上 —— 不用等后台探测回来
                         * 箭头才冒出来。
                         */
                        hasKids: (function () {
                          if (old && old.hasKids !== null && old.hasKids !== undefined) return old.hasKids
                          var ready = kidProbeCache[folder.id]
                          if (ready !== undefined && Date.now() - ready.at < KID_PROBE_TTL_MS) return ready.has
                          return null
                        })(),
                      }
                    })
                    var nextChildren = appending
                      ? previous.concat(mapped)
                      : mapped
                    return Object.assign({}, node, {
                      loading: false,
                      loaded: true,
                      // 空目录：子节点一并清空，别留着上次的
                      children: isEmpty ? [] : nextChildren,
                      // 空目录：收回展开态 + 明确标记没有下级
                      open: isEmpty ? false : node.open,
                      /**
                       * 拉到子文件夹就**明确**记成 true。
                       *
                       * 🔴 这里以前写的是 `isEmpty ? false : node.hasKids` —— 非空时
                       * 把原来的 null 原样保留。旧版本因为「null 也当有下级画箭头」，
                       * 这个漏洞被掩盖了；改成「未知不画三角标」之后它立刻现形：
                       * 明明有 9 个子文件夹的根节点，`hasKids` 一直是 null，
                       * 于是三角标不出现、只剩一个淡点。
                       *
                       * 判据就是「这一页里有没有文件夹」——有就一定能展开。
                       */
                      hasKids: isEmpty ? false : true,
                    })
                  })
                })
                if (suspicious.value) {
                  // 空结果先不信：400ms 后再问一次，第二次还是空才认。
                  try {
                    setTimeout(function () {
                      treeLoadTryAt.current[id] = 0
                      loadTreeChildren(id)
                    }, 400)
                  } catch (failure) {
                    logWarn('schedule tree recheck failed', failure)
                  }
                  return
                }
                // 子列表到位后，顺手探测「哪些子目录还有下一级」。
                //
                // 0.4.0：由于「未知也先画箭头」，这里探测的用途变了 —— 它不再是
                // 「把箭头一个个补出来」，而是「把空目录的箭头收回去」，所以慢一点没关系
                // （probeTreeKids 里已经压到并发 2 且延后 200ms）。
                if (!appending) {
                  if (folders.length > 0) {
                    probeTreeKids(id, folders)
                  } else if (more) {
                    // 这一页全是文件、但还有下一页：说明「有没有子文件夹」还没定论。
                    // 把这一层自己再探一次（pageSize=50 一次就够），别让箭头一直挂着。
                    probeKid(id).then(function (has) {
                      if (has === null || has === undefined) return
                      setTreeRoot(function (current) {
                        return replaceTreeNode(current, id, function (node) {
                          if (node.hasKids === has) return node
                          return Object.assign({}, node, { hasKids: has })
                        })
                      })
                    })
                  }
                }
              })
              .catch(function (failure) {
                logWarn('tree load failed', failure)
                treeFailCount.current[id] = fails + 1
                setTreeRoot(function (current) {
                  return replaceTreeNode(current, id, function (node) {
                    // ⚠️ 失败时**不要清 children**：清掉的话树会在网络抖动的瞬间
                    // 从「一堆文件夹」变成「只剩一个 /」，跟用户报的现象一模一样。
                    return Object.assign({}, node, { loading: false })
                  })
                })
              })
          }

          /** 点树的箭头：展开 / 收起。第一次展开时去拉子目录。 */
          function toggleTreeNode(id) {
            var hit = findTreeNode(id)
            if (!hit) return
            var willOpen = !hit.node.open
            setTreeRoot(function (current) {
              return replaceTreeNode(current, id, function (node) {
                return Object.assign({}, node, { open: willOpen })
              })
            })
            if (willOpen && !hit.node.loaded) loadTreeChildren(id)
          }

          /**
           * 点树的名字：把右侧切到那个目录。
           *
           * 关键：右树的目录栈要和点击的节点对齐 ——
           * 这样面包屑、右键「上传到当前目录」、新建文件夹都落在对的地方。
           * 所以先把树上从根到该节点的名字路径算出来，再整体 setStack。
           */
          function selectTreeNode(id) {
            // 导航历史（← / → 用）：从树里点进别的目录也算一次导航
            pushNavHistory()
            if (id === '/') {
              setStack([])
              setTreeFocusId('/')
              return
            }
            var path = []
            function walk(node, trail) {
              if (node.id === id) {
                path = trail.concat([{ id: node.id, name: node.name }])
                return true
              }
              var kids = node.children || []
              for (var i = 0; i < kids.length; i += 1) {
                if (walk(kids[i], trail.concat([{ id: node.id, name: node.name }]))) return true
              }
              return false
            }
            walk(treeRoot, [])
            // 去掉根（根是 "/"，栈里不存它）
            var next = path.filter(function (entry) {
              return entry.id !== '/'
            })
            setStack(next)
            setTreeFocusId(id)
            // 顺手复核一次「这目录还有没有下级」：
            // 用户可能刚在别处把它的子项删空/搬走，箭头得跟着变。
            recheckNodeHasKids(id)
          }

          /** 重新问一次某个节点「还有没有下级」，并更新树上的箭头。 */
          function recheckNodeHasKids(id) {
            if (!id || id === '/') return
            delete kidProbeCache[id]
            probeKid(id).then(function (has) {
              if (has === null || has === undefined) return
              setTreeRoot(function (current) {
                return replaceTreeNode(current, id, function (node) {
                  if (node.hasKids === has) return node
                  return Object.assign({}, node, { hasKids: has })
                })
              })
            })
          }

          /** 右侧切目录时，把左树同步展开到该目录（让高亮看得见）。 */
          function syncTreeToStack() {
            setTreeFocusId(parentId)
            if (parentId === '/') return
            // 从根开始逐级展开路径上的节点
            var trail = stack.map(function (entry) {
              return entry.id
            })
            function ensure(index) {
              if (index >= trail.length) return
              var id = trail[index]
              var hit = findTreeNode(id)
              if (!hit) return
              if (!hit.node.open) {
                setTreeRoot(function (current) {
                  return replaceTreeNode(current, id, function (node) {
                    return Object.assign({}, node, { open: true })
                  })
                })
              }
              if (!hit.node.loaded) loadTreeChildren(id)
              ensure(index + 1)
            }
            ensure(0)
          }

          /**
           * 目录变化 / 树被作废之后，把左树补齐。
           *
           * 🔴 这里就是「刷新之后树只剩一个 /」那条 bug 的修复点。
           *
           * 旧实现只依赖 `[parentId, authorized]`：
           *   · 在根目录点「刷新」→ parentId 还是 '/'，effect 不重跑；
           *   · 而 invalidateTreeKnowledge 又把根节点的 children 清空了 →
           *     树里永远只剩一个 `/`，除非用户先点进别的目录再退回来。
           * 「上传文件有概率触发」也是同一条链：上传完 runMutation/刷新会作废树，
           * 如果那时正好在根目录，就卡成只剩一个 /。
           *
           * 现在依赖里加上了 treeEpoch（作废时 +1）。另外补一层「谁来兜底」：
           * 只要发现当前节点 `loaded === false` 且不在加载中，就重新拉一次 ——
           * 这样任何一个 branch 忘了自己触发加载，树也一定会自己长回来。
           * 重试间隔由 loadTreeChildren 里的节流控制，不会打爆接口。
           */
          React.useEffect(function () {
            if (!authorized) return
            syncTreeToStack()
            // 根节点：没加载过、也没在加载，就拉一次。
            if (!treeRoot.loaded && !treeRoot.loading) loadTreeChildren('/')
            // 当前路径上的每一级：展开 + 需要时补拉。
            stack.forEach(function (entry) {
              if (!entry || !entry.id) return
              var hit = findTreeNode(entry.id)
              if (!hit) return
              if (!hit.node.open) {
                var targetId = entry.id
                setTreeRoot(function (current) {
                  return replaceTreeNode(current, targetId, function (node) {
                    return Object.assign({}, node, { open: true })
                  })
                })
              }
              if (!hit.node.loaded && !hit.node.loading) loadTreeChildren(entry.id)
            })
          }, [parentId, authorized, treeEpoch, treeRoot.loaded, treeRoot.loading, stack.length])

          /**
           * 让面板**自动贴住可用区的底部**，不再依赖任何一次像素测量。
           *
           * 🔴 0.6.4 重写。旧实现是「量一次父容器高度 → 把 px 写死到根节点上」，
           * 用户看到的现象是「容量条下面空一大块」（面板被钉成偏矮的高度）。
           *
           * 旧实现有两个死穴：
           *   1. `.mc-root-ide{height:100%}` 要求父元素有**确定高度**；DSH 0.3.0 的
           *      视图容器层级变了，`100%` 静默失效，面板塌成内容高；
           *   2. 一旦某次测量偏小（容器层级变了、字体还没加载完、窗口正在动画），
           *      那个偏小的值就被**永久写死**，容量条再也回不到底部。
           *
           * 新实现把「高度」这件事交回 CSS（`.mc-root-ide` 改成 inset:0 铺满定位祖先），
           * JS 只做两件**幂等**的事：
           *   a. 确保最近的祖先有 `position`（否则 absolute 会跑到视口上去）；
           *   b. 量出「可视区底边 − 面板顶边」当作 **max-height 上限**，
           *      防止宿主的定位祖先比可视区高时顶出滚动条。
           *
           * 上限只在**变小时**才收紧，绝不用它决定面板的实际高度 ——
           * 所以换显示器、改缩放、折叠侧栏都不会再留下空白。
           */
          React.useEffect(function () {
            if (!authorized) return
            var el = ideRootRef.current
            if (!el || typeof window === 'undefined') return


            /**
             * 量「面板该有多高」= 可视区底边 − 面板上沿。
             *
             * 🔴 量的是**父容器的顶边**，不是根节点自己的 `rect.top`。
             *
             * 这是上一版留下的隐患：根节点的高度正是我们正在设的值，拿它的 top 去算
             * 高度会形成「自己量自己」的循环 —— 一旦某次算出偏小的值，下一帧的 top
             * 跟着变、又算出另一个值，来回抖。父容器的 top 由 DSH 布局决定，跟
             * 我们的高度无关，才是稳定的参照。
             *
             * 用视觉视口而不是 innerHeight：桌面端两者一样，移动端/缩放时更准。
             */
            function availableHeight() {
              var node = ideRootRef.current
              if (!node || typeof node.getBoundingClientRect !== 'function') return 0

              // 先看父容器顶边（稳定），拿不到再退回自己
              var top = 0
              var holder = node.parentElement
              if (holder && typeof holder.getBoundingClientRect === 'function') {
                try {
                  var parentRect = holder.getBoundingClientRect()
                  if (parentRect && isFinite(parentRect.top)) top = parentRect.top
                } catch (failure) {
                  top = 0
                }
              }
              if (!top) {
                try {
                  var ownRect = node.getBoundingClientRect()
                  if (ownRect && isFinite(ownRect.top)) top = ownRect.top
                } catch (failure) {
                  return 0
                }
              }

              var viewportHeight = 0
              try {
                if (window.visualViewport && window.visualViewport.height) {
                  viewportHeight = Math.round(window.visualViewport.height)
                }
              } catch (failure) {
                viewportHeight = 0
              }
              if (viewportHeight <= 0) viewportHeight = Math.round(window.innerHeight || 0)

              // 算式统一走 availablePanelHeight（可测）
              return availablePanelHeight(top, viewportHeight)
            }

            function measure() {
              var h = availableHeight()
              if (h <= 0) return
              /**
               * 🔴 0.6.5：**双向跟随**，不再「只收紧不放大」。
               *
               * 上一版为了「别把面板压矮」写成 `h < previous ? h : previous`，
               * 结果是：用户把窗口底边上拖（变矮）→ 高度跟着缩小；再拖回来 →
               * **永远回不去**，容量条下面又出现空白。用户实测复现了这个往返问题。
               *
               * 现在每次测量都用最新值，两个方向都跟随。安全性由两件事保证：
               *   · 这个值只当 maxHeight 用 —— 面板实际高度仍由 CSS 的 inset:0 决定，
               *     所以即使某一帧量偏小，也不会把面板永久压矮（下一帧就纠正了）；
               *   · 量不出来（<= 0）时直接 return，不写任何值。
               */
              setIdeHeight(function (previous) {
                return previous === h ? previous : h
              })
            }

            // 首帧 + 下一帧各量一次：有些浏览器首帧还没算完布局
            measure()
            var raf1 = 0
            var raf2 = 0
            if (typeof requestAnimationFrame === 'function') {
              raf1 = requestAnimationFrame(function () {
                measure()
                raf2 = requestAnimationFrame(measure)
              })
            }

            var observer = null
            try {
              if (typeof ResizeObserver === 'function') {
                // 盯可视区的容器：窗口缩放、侧栏折叠、对话区高度变化都会触发
                observer = new ResizeObserver(measure)
                if (el.parentElement) observer.observe(el.parentElement)
                if (el.parentElement && el.parentElement.parentElement) {
                  observer.observe(el.parentElement.parentElement)
                }
              }
            } catch (failure) {
              observer = null
            }

            window.addEventListener('resize', measure)
            window.addEventListener('orientationchange', measure)
            try {
              if (window.visualViewport && typeof window.visualViewport.addEventListener === 'function') {
                window.visualViewport.addEventListener('resize', measure)
                window.visualViewport.addEventListener('scroll', measure)
              }
            } catch (failure) {
              /* 没有 visualViewport */
            }

            // 窗口布局可能异步完成，补几次延迟测量
            var timers = [60, 200, 600, 1200, 2400].map(function (delay) {
              return setTimeout(measure, delay)
            })

            return function () {
              for (var i = 0; i < timers.length; i += 1) clearTimeout(timers[i])
              if (raf1 && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf1)
              if (raf2 && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf2)
              window.removeEventListener('resize', measure)
              window.removeEventListener('orientationchange', measure)
              try {
                if (window.visualViewport && typeof window.visualViewport.removeEventListener === 'function') {
                  window.visualViewport.removeEventListener('resize', measure)
                  window.visualViewport.removeEventListener('scroll', measure)
                }
              } catch (failure) {
                /* 没有 visualViewport */
              }
              if (observer) {
                try {
                  observer.disconnect()
                } catch (failure) {
                  /* 已经断开 */
                }
              }
            }
          }, [authorized])

          // ================================================================
          // 0.3.0 搜索
          // ================================================================
          function clearSearch() {
            searchSeqRef.current += 1
            setSearchKeyword('')
            setSearchItems([])
            setSearchNote('')
            setSearchError('')
            setSearchBusy(false)
            setSearchOpen(false)
          }

          /**
           * 执行搜索。带请求序号，快速输入时只认最后一次的结果。
           * 搜索范围：当前目录 + 若干层子目录（宿主端控制上限）。
           */
          function runSearch(keyword) {
            var needle = String(keyword === undefined ? searchKeyword : keyword).trim()
            if (!needle) {
              clearSearch()
              return
            }
            searchSeqRef.current += 1
            var seq = searchSeqRef.current
            setSearchBusy(true)
            setSearchError('')
            setSearchNote('')
            setSearchOpen(true)
            api
              .search({ keyword: needle, parentFileId: parentId })
              .then(function (doc) {
                if (seq !== searchSeqRef.current) return
                if (!doc || doc.ok === false) {
                  setSearchError((doc && doc.error) || t('actFailed', { detail: '' }))
                  setSearchItems([])
                  setSearchBusy(false)
                  return
                }
                var rows = Array.isArray(doc.items) ? doc.items : []
                setSearchItems(rows)
                setSearchBusy(false)
                if (rows.length === 0) {
                  setSearchNote(t('searchNoResult'))
                } else if (doc.truncated) {
                  setSearchNote(t('searchTruncated', { count: rows.length }))
                } else {
                  setSearchNote(t('searchCount', { count: rows.length }))
                }
              })
              .catch(function (failure) {
                if (seq !== searchSeqRef.current) return
                setSearchBusy(false)
                setSearchError(messageOf(failure))
                setSearchItems([])
              })
          }

          // 输入防抖：350ms 内不再输入就发请求
          React.useEffect(function () {
            if (!searchOpen) return
            var kw = searchKeyword.trim()
            if (!kw) {
              setSearchItems([])
              setSearchNote('')
              setSearchError('')
              return
            }
            var timer = setTimeout(function () {
              runSearch(kw)
            }, 350)
            return function () {
              clearTimeout(timer)
            }
          }, [searchKeyword])

          // ================================================================
          // 0.3.0 下载目录弹层
          // ================================================================
          function openDirModal() {
            setDirDraft(downloadDir)
            setDirError('')
            setDirPickBusy(false)
            setDirModal(true)
          }

          function closeDirModal() {
            setDirModal(false)
            setDirError('')
            setDirPickBusy(false)
          }

          /** 调宿主的系统「选择文件夹」对话框，选中后填进草稿。 */
          function pickDownloadDir() {
            if (dirPickBusy) return
            setDirPickBusy(true)
            setDirError('')
            api
              .pickDir()
              .then(function (doc) {
                setDirPickBusy(false)
                if (!doc || doc.ok === false) {
                  setDirError((doc && doc.error) || t('actFailed', { detail: '' }))
                  return
                }
                if (doc.cancelled) return
                if (doc.path) setDirDraft(String(doc.path))
              })
              .catch(function (failure) {
                setDirPickBusy(false)
                setDirError(messageOf(failure))
              })
          }

          function saveDownloadDir() {
            var next = dirDraft.trim()
            updateDownloadDir(next)
            setDirModal(false)
            showNotice(t('downloadDirSaved'), NOTICE_LINGER_MS)
          }

          // ================================================================
          // 0.3.0 底部传输条：把 jobs 折算成一条整体进度
          // ================================================================
          /**
           * 进度条「至少亮这么久」。
           *
           * 小图片下载可能 50ms 就完事，如果严格按真实进度显示，
           * 进度条会闪一下就没 —— 用户根本看不到，以为没在传。
           * 所以强行让它至少亮 1.2 秒再进入完成态。
           */
          var TRANS_MIN_DRAW_MS = 1200
          /** 这一轮传输是什么时候开始的（0 = 当前没有在亮）。 */
          var transBeganAtRef = React.useRef(0)
          /**
           * 🔴 0.5.3：phase 必须自己也留一份 ref。
           *
           * 踩过的坑（用户报「28/28 个文件 · 100% 一直卡着不消失」）：
           * 这个 effect 的依赖是 `[jobs, uploadBatch]`，而 `transPhase` 是**渲染闭包里的值**。
           * 收尾链把 phase 设成 `done` 之后，轮询又刷新了 jobs → effect 重跑，
           * 此时闭包里的 `transPhase` 还是上一次渲染的 `done`：
           *
           *   · batchMode 分支无条件 `setTransPhase('draw')` + `clearTimer()`
           *     → 把 5 秒停留定时器杀掉、phase 打回 draw；
           *   · 接着 `if (transPhase !== 'draw') return` 读到的还是旧的 `done`
           *     → 直接 return，**不再排新的完成链**；
           *   · 于是 phase 永远停在 draw，界面永远显示「正在上传 · N/N · 100%」。
           *
           * 现在所有 phase 变更都走 phaseTo()，同时写 ref；判断也用 ref。
           * 这样「收尾中」这个状态是显式记着的，不会被渲染时序骗过去。
           */
          var transPhaseRef = React.useRef('idle')
          /**
           * 收尾链是否已经安排过。
           *
           * 这是「phase === draw + 定时器在飞」那个窗口的**独立**标记：
           * 光看 phase 分不出「正在传」和「传完了、正在等最短显示时长」，
           * 而 effect 会被轮询反复重跑 —— 每跑一次都重新 setTimeout 的话，
           * 收尾就永远被往后推。有了这个标记，收尾链只会被安排一次。
           */
          var transSettlingRef = React.useRef(false)

          /** 改 phase 的唯一入口：state 和 ref 一起动，绝不只动一个。 */
          function phaseTo(next) {
            transPhaseRef.current = next
            setTransPhase(next)
          }

          React.useEffect(function () {
            var list = Array.isArray(jobs) ? jobs : []
            // 和轮询用同一套「活跃」判断，别两处逻辑对不上
            var running = list.filter(isJobActive)
            var failed = list.filter(function (job) {
              return job && job.state === 'error'
            })
            function clearTimer() {
              if (transFadeRef.current !== null) {
                clearTimeout(transFadeRef.current)
                transFadeRef.current = null
              }
            }

            var batchMode = Boolean(uploadBatch && uploadBatch.total > 1)
            var batchSettled = batchMode && uploadBatchSettled()
            /**
             * 现在到底还有没有在传？
             *   · 批次模式下看「批次是否全部到终态」；
             *   · 普通模式看宿主任务表里还有没有活跃任务。
             */
            var stillRunning = batchMode ? !batchSettled : running.length > 0

            if (stillRunning) {
              clearTimer()
              transSettlingRef.current = false
              if (transBeganAtRef.current === 0) transBeganAtRef.current = Date.now()
              if (batchMode) {
                setTransPercent(uploadBatchPercent())
              } else {
                var total = 0
                var done = 0
                for (var i = 0; i < running.length; i += 1) {
                  total += Math.max(0, Number(running[i].total) || 0)
                  done += Math.max(0, Number(running[i].done) || 0)
                }
                setTransPercent(total > 0 ? Math.min(100, (done / total) * 100) : 0)
              }
              // 还在传：回到绘制态（这一支不会碰收尾定时器以外的状态）
              if (transPhaseRef.current !== 'draw') phaseTo('draw')
              return
            }

            /**
             * 没有在传了 → 走「完成（停留 5 秒）→ 缓缓褪色 → 归位」。
             *
             * 🔴 这里必须用 transPhaseRef 判断**这一次**是否已经安排过收尾链：
             *   · `draw` / `idle` → 还没安排，排一条；
             *   · `done` / `error` / `fade` → 已经在收尾流程里了，**什么都不做**。
             *
             * 以前这里先无条件 `setTransPhase('draw')` 再判断，等于每次都把
             * 收尾状态重置回绘制态，于是「收尾链杀掉了自己」→ 永远卡在 100%。
             */
            var phaseNow = transPhaseRef.current
            if (phaseNow === 'done' || phaseNow === 'error' || phaseNow === 'fade') return
            // 收尾链已经在飞：**不要**再排一条（否则会被轮询无限推迟）
            if (transSettlingRef.current) return
            /**
             * 走到这里说明「没有任务在跑、phase 也不是终态」——那就一定有一轮传输
             * 需要收尾。`began === 0` 只说明「这一轮没记过起点」（老代码漏设、
             * 或组件刚挂载就遇到已结束的任务）。
             *
             * 🔴 0.5.3 以前这里是 `if (began === 0) return` —— 那正是「进度条永远
             * 卡在 100% 不消失」的最后一道死锁：没有起点就永远不排收尾链。
             * 现在改成「补一个起点」：当作刚刚开始，最多让它多亮 1.2 秒。
             */
            if (transBeganAtRef.current === 0) transBeganAtRef.current = Date.now()
            var batchFailed = batchMode && uploadBatch.failed > 0
            var hasError = failed.length > 0 || Boolean(batchFailed)
            var began = transBeganAtRef.current
            var elapsed = Date.now() - began
            // 还没亮够时间就等一等，别让进度条闪一下就消失
            var wait = Math.max(0, TRANS_MIN_DRAW_MS - elapsed)
            clearTimer()
            transSettlingRef.current = true
            transFadeRef.current = setTimeout(function () {
              transBeganAtRef.current = 0
              setTransPercent(100)
              phaseTo(hasError ? 'error' : 'done')
              // 完成态停留 5 秒，再花 1.6 秒褪色
              transFadeRef.current = setTimeout(function () {
                phaseTo('fade')
                transFadeRef.current = setTimeout(function () {
                  phaseTo('idle')
                  setTransPercent(0)
                  transFadeRef.current = null
                  transSettlingRef.current = false
                  // 这一批彻底收尾：清掉批次，免得下一轮单个上传被它劫持
                  clearUploadBatch()
                }, 1600)
              }, 5000)
            }, wait)
          }, [jobs, uploadBatch])

          /** 批次是否所有文件都到终态了（成功或失败都算结束）。 */
          function uploadBatchSettled() {
            if (!uploadBatch) return true
            return Number(uploadBatch.settled) >= Number(uploadBatch.total)
          }

          /**
           * 整批进度百分比。
           *
           * 优先按**字节**算（大文件权重更高，进度条走起来才线性）；
           * 拿不到字节（全是 0）就退化成按文件个数算。
           */
          function uploadBatchPercent() {
            if (!uploadBatch || !uploadBatch.total) return 0
            var totalBytes = Number(uploadBatch.totalBytes) || 0
            if (totalBytes > 0) {
              return Math.min(100, Math.max(0, (Number(uploadBatch.doneBytes) || 0) / totalBytes * 100))
            }
            var settled = Number(uploadBatch.settled) || 0
            return Math.min(100, Math.max(0, settled / Number(uploadBatch.total) * 100))
          }

          // 卸载时清掉淡出定时器
          React.useEffect(function () {
            return function () {
              if (transFadeRef.current !== null) {
                clearTimeout(transFadeRef.current)
                transFadeRef.current = null
              }
            }
          }, [])

          function goUp() {
            // 同样改成函数式更新：连点两次「上一级」不该一次都不动、也不该越界。
            // 导航历史（← / → 用）也记一笔。
            pushNavHistory()
            setStack(function (previous) {
              var list = Array.isArray(previous) ? previous : []
              return list.slice(0, Math.max(0, list.length - 1))
            })
          }

          function createFolder() {
            var name = folderName.trim()
            if (!name) return
            runMutation(function () {
              return api.mkdir(parentId, name).then(function (doc) {
                setFolderName('')
                setFolderOpen(false)
                return doc
              })
            })
          }

          /**
           * 重命名（0.4.4 第 7 条修复）。
           *
           * 🔴 老实现用的是 `window.prompt(...)`。**Electron 不支持 window.prompt** ——
           * 它没有实现这个方法，调用会抛错或直接返回 null。于是：
           *
           *     var next = window.prompt(t('renamePrompt'), item.name)
           *     if (next === null) return        // ← 永远走这里
           *
           * 表现就是用户说的「文件夹命名无效」：右键点重命名，什么都没发生，
           * 也没有任何报错（异常被 try/catch 吞掉了）。
           *
           * 现在改成面板内的输入框（和「新建文件夹」那条一样的形态），
           * 绝不依赖浏览器原生的 prompt / confirm 对话框。
           */
          function renameEntry(item) {
            if (!item || !item.id) return
            // 复制中的占位行不能改名：它的 id 还不是服务端真实副本的 id
            if (isPendingRowId(item.id)) {
              showNotice(t('copyPendingBlocked'), NOTICE_LINGER_MS)
              return
            }
            setRenameTarget(item)
            setRenameDraft(String(item.name || ''))
            setRenameError('')
          }

          function closeRenameModal() {
            setRenameTarget(null)
            setRenameDraft('')
            setRenameError('')
          }

          function submitRename() {
            var item = renameTarget
            if (!item || !item.id || busy) return
            var next = String(renameDraft || '').trim()
            if (!next) {
              setRenameError(t('renameEmpty'))
              return
            }
            if (next === String(item.name || '')) {
              closeRenameModal()
              return
            }
            runMutation(function () {
              return api.rename(item.id, next)
            }).then(function (result) {
              if (result === null) {
                // 失败时把弹层留着，让用户改个名字再试（banner 里已经是宿主的原因）
                setRenameError(t('renameFailed'))
                return
              }
              closeRenameModal()
              showNotice(t('renameDone', { name: next }), NOTICE_LINGER_MS)
            })
          }

          function renderRenameModal() {
            if (!renameTarget) return null
            var overlay = h('div', {
              className: 'mc-overlay',
              onMouseDown: function (event) {
                if (event && event.target !== event.currentTarget) return
                closeRenameModal()
              },
            },
              h('div', { className: 'mc-panel', role: 'dialog', 'aria-modal': 'true' },
                h('div', { className: 'mc-panelHead' },
                  h('h2', { className: 'mc-panelTitle' }, t('rename')),
                  h('button', {
                    type: 'button',
                    className: 'mc-btn mc-panelClose',
                    title: t('close'),
                    'aria-label': t('close'),
                    onClick: closeRenameModal,
                  }, '✕')
                ),
                h('p', { className: 'mc-hint' }, t('renameHint', { name: renameTarget.name })),
                h('div', { className: 'mc-exModalRow' },
                  h('input', {
                    className: 'mc-input',
                    type: 'text',
                    autoFocus: true,
                    spellCheck: false,
                    autoComplete: 'off',
                    value: renameDraft,
                    placeholder: t('renamePrompt'),
                    'aria-label': t('renamePrompt'),
                    onChange: function (event) { setRenameDraft(event.target.value) },
                    onKeyDown: function (event) {
                      if (event.key === 'Enter') submitRename()
                      if (event.key === 'Escape') closeRenameModal()
                    },
                  })
                ),
                renameError ? h('div', { className: 'mc-banner mc-bannerErr' }, renameError) : null,
                h('div', { className: 'mc-panelFoot' },
                  h('button', {
                    type: 'button',
                    className: 'mc-btn mc-btnPrimary',
                    disabled: busy || !String(renameDraft || '').trim(),
                    onClick: submitRename,
                  }, busy ? t('loading') : t('save')),
                  h('button', { type: 'button', className: 'mc-btn', onClick: closeRenameModal }, t('cancel'))
                )
              )
            )
            return portalToBody(overlay)
          }

          // ------------------------------------------------------ 复制路径
          /** 当前所在目录的完整路径，例如 "/windows/实验"。 */
          function currentDirPath() {
            return '/' + stack.map(function (s) { return s.name }).join('/')
          }

          /**
           * 把一个项的完整路径拼出来（基于当前目录栈 + 名字）。
           * 注意：这是**展示用的路径**，不是网盘的 fileId；移动云盘按 id 定位，
           * 所以这个路径只适合给人看 / 粘到笔记里。
           */
          function itemFullPath(item) {
            if (!item) return currentDirPath()
            var base = currentDirPath()
            return (base === '/' ? '' : base) + '/' + String(item.name || '')
          }

          /** 优先用剪贴板 API；不支持时退回 textarea + execCommand。 */
          function copyTextToClipboard(text) {
            return new Promise(function (resolve, reject) {
              if (typeof navigator !== 'undefined' && navigator.clipboard &&
                  typeof navigator.clipboard.writeText === 'function') {
                navigator.clipboard.writeText(text).then(resolve, function () {
                  // 权限被拒之类：退回老办法
                  fallbackCopy(text) ? resolve() : reject(new Error('clipboard unavailable'))
                })
                return
              }
              if (fallbackCopy(text)) { resolve(); return }
              reject(new Error('clipboard unavailable'))
            })
          }

          function fallbackCopy(text) {
            try {
              if (typeof document === 'undefined' || typeof document.createElement !== 'function') return false
              var area = document.createElement('textarea')
              area.value = text
              area.setAttribute('readonly', '')
              area.style.position = 'fixed'
              area.style.top = '-1000px'
              area.style.opacity = '0'
              var host = document.body || document.documentElement
              if (!host || typeof host.appendChild !== 'function') return false
              host.appendChild(area)
              area.select()
              if (typeof document.execCommand !== 'function') {
                host.removeChild(area)
                return false
              }
              var ok = document.execCommand('copy')
              host.removeChild(area)
              return ok === true
            } catch (failure) {
              logWarn('fallback copy failed', failure)
              return false
            }
          }

          function copyItemPath(item) {
            var path = itemFullPath(item)
            showNotice(t('pathCopied', { path: path }), NOTICE_LINGER_MS)
            copyTextToClipboard(path).then(function () {
              showNotice(t('pathCopied', { path: path }), NOTICE_LINGER_MS)
            }, function (failure) {
              // 复制失败也别让用户抓空：把路径显示出来让他自己选中
              setListError(t('copyFailed', { path: path }))
              logWarn('copy path failed', failure)
            })
          }

          function removeEntry(item) {
            if (!item || !item.id) return
            // 复制中的占位行不能删：id 不是服务端真实副本的 id（0.6.0 会删到原文件）
            if (blockPendingRows([item])) return
            if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
              if (!window.confirm(t('removeConfirm', { name: item.name }))) return
            }
            /**
             * 🔴 0.5.4：**先本地摘掉，再发请求** —— 用户要的是瞬时可见。
             * 0.6.5 问题 7：失败时用 restoreRemovedLocally() 立刻放回原位置并提示
             * 「删除失败，文件已恢复显示」，不再只靠 reload()（它自己也可能失败）。
             */
            var removed = dropFromLocalLists([item.id])
            var failed = false
            runMutation(function () {
              return api.remove([item.id])
            }, function () {
              failed = true
              return restoreRemovedLocally(removed)
            }).then(function (ok) {
              // 失败路径已经在 runMutation 的 onFailure 里放回去了
              if (failed || ok === null) return null
              setListError('')
              return null
            })
          }

          /**
           * 删除选中的多项（0.4.4 第 5 条）。
           *
           * 后端 `/remove` 本来就接受数组（走 recyclebin/batchTrash，是进回收站，
           * 不是永久删除），所以一次请求就够，不需要循环。
           * 删除完把选中集合清掉 —— 否则选中态还挂着一些已经不存在的 id。
           */
          function removeSelected() {
            var targets = selectedItems()
            if (!targets.length) return
            // 选中集合里只要有一个占位行，整批都不动（避免「删了一半」）
            if (blockPendingRows(targets)) return
            if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
              if (!window.confirm(t('multiRemoveConfirm', { count: targets.length }))) return
            }
            /**
             * 🔴 0.5.4：先本地摘掉（瞬时），再发请求。
             * 0.6.5 问题 7：失败时把整批按原位置放回去（和单条删除同一套回滚）。
             */
            var removed = dropFromLocalLists(targets.map(function (entry) { return entry.id }))
            var failed = false
            runMutation(function () {
              return api.remove(targets.map(function (entry) { return entry.id }))
            }, function () {
              failed = true
              return restoreRemovedLocally(removed)
            }).then(function (ok) {
              if (failed || ok === null) return
              setListError('')
              clearSelection()
              showNotice(t('multiRemoveDone', { count: targets.length }), NOTICE_LINGER_MS)
            })
          }

          /** 转移选中的多项（0.4.4 第 5 条）：走同一个转移面板，只是源是一组。 */
          function moveSelected() {
            var targets = selectedItems()
            if (!targets.length) return
            openMovePicker(targets)
          }

          // ------------------------------------------------------ 转移（移动）到别的文件夹
          /**
           * 转移面板（0.4.5 第 3 条：**做成首页左侧文件夹那样的树**）。
           *
           * 版本演进，记下来免得再走回去：
           *
           *   0.4.3 及以前：每行都是 <button>，点一下直接进去，只显示当前这一层，
           *                上一级的内容整个消失 → 「点完一级上级就没了」。
           *   0.4.4：改了面包屑 + 双击进入，但**列表仍然只显示当前一层** ——
           *          用户说「不是这种点完一级上级就没了」，指的就是这个。
           *   0.4.5：改成真正的**目录树**，和左上角那个「文件夹」树同一种东西：
           *          · 所有展开过的层级**同时可见**，上级不会消失；
           *          · 三角标收起/展开，和左树完全一致（固定 10px 格子 + SVG 折角）；
           *          · 单击 = 选中为目标，双击 = 展开/收起（不是「跳走」）；
           *          · 底部「转移到这里」用当前选中的那个目录。
           *
           * 树是**懒加载**的：只在用户第一次展开某个节点时才去 list，
           * 和左树一个策略（网盘目录可能很多，一次全拉会卡好几秒）。
           */
          function openMovePicker(itemOrItems) {
            var sources = Array.isArray(itemOrItems)
              ? itemOrItems.filter(function (entry) { return entry && entry.id })
              : (itemOrItems ? [itemOrItems] : [])
            if (!sources.length) return
            // 复制中的占位行不能移动（它的 id 服务端不认识）
            if (blockPendingRows(sources)) return
            setMovePurpose('move')
            setMoveSource(sources.length === 1 ? sources[0] : null)
            setMoveSources(sources.length > 1 ? sources : [])
            setMoveOpen(true)
            setMoveError('')
            // 目标默认是根；树从根开始，根默认展开
            setMoveTargetId('/')
            setMoveTree({
              id: '/',
              name: '/',
              open: true,
              loading: true,
              loaded: false,
              children: [],
            })
            // 拉根这一层；拉完会顺手探测每个子目录有没有下一级（三角标就靠它）
            loadMoveTreeChildren('/')
          }

          function closeMovePicker() {
            setMoveOpen(false)
            setMovePurpose('move')
            setMoveSource(null)
            setMoveSources([])
            setMoveTree(null)
            setMoveTargetId('/')
            setMoveError('')
          }

          /** 把一棵（子）树里所有节点的 loaded 标回 false，保留 children（和左树同一套）。 */
          function markMoveTreeStale(node) {
            if (!node) return node
            var kids = (node.children || []).map(markMoveTreeStale)
            return Object.assign({}, node, { loaded: false, children: kids })
          }

          /** 在转移树里按 id 找节点。 */
          function findMoveTreeNode(id, node) {
            var root = node || moveTree
            if (!root) return null
            if (String(root.id) === String(id)) return root
            var kids = root.children || []
            for (var i = 0; i < kids.length; i += 1) {
              var hit = findMoveTreeNode(id, kids[i])
              if (hit) return hit
            }
            return null
          }

          /** 不可变地替换转移树里某个节点。 */
          function replaceMoveTreeNode(root, id, updater) {
            if (!root) return root
            if (String(root.id) === String(id)) return updater(root)
            var kids = root.children || []
            var changed = false
            var nextKids = kids.map(function (kid) {
              var next = replaceMoveTreeNode(kid, id, updater)
              if (next !== kid) changed = true
              return next
            })
            if (!changed) return root
            var copy = Object.assign({}, root)
            copy.children = nextKids
            return copy
          }

          /**
           * 拉某一层的子目录（只取文件夹，和左树一样）。
           *
           * 失败时**只清 loading，不动 children** —— 否则网络抖一下整棵树会塌掉，
           * 那是左树踩过的坑（见 11.1），这里不重复。
           */
          function loadMoveTreeChildren(id) {
            /**
             * ⚠️ 不要在这里用 findMoveTreeNode(id) 去「确认节点存在」。
             *
             * openMovePicker 是「setMoveTree(根) → loadMoveTreeChildren(根)」这样连着调的，
             * 而 setState 要等到下一次渲染才生效 —— 此刻 moveTree 还是 null，
             * findMoveTreeNode 必然返回 null。如果拿它当守卫，**第一次加载永远被跳过**，
             * 整个树就是空的（这个坑踩过：测试里表现为「转移树里没有『一层』」）。
             *
             * 所以守卫改成「看 loading 标记」：已经在加载就不重复发，其余情况照发。
             */
            var current = findMoveTreeNode(id)
            if (current && current.loading) return Promise.resolve()
            var alreadyLoaded = current && current.loaded
            if (alreadyLoaded) return Promise.resolve()
            setMoveTree(function (tree) {
              if (!tree) return tree
              return replaceMoveTreeNode(tree, id, function (node) {
                return Object.assign({}, node, { loading: true })
              })
            })
            return loadFolderChildren(id)
              .then(function (result) {
                var folders = Array.isArray(result.folders) ? result.folders : []
                setMoveTree(function (current) {
                  return replaceMoveTreeNode(current, id, function (node) {
                    var previous = node.children || []
                    var mapped = folders.map(function (folder) {
                      var old = null
                      for (var k = 0; k < previous.length; k += 1) {
                        if (String(previous[k].id) === String(folder.id)) { old = previous[k]; break }
                      }
                      return {
                        id: folder.id,
                        name: folder.name,
                        open: old ? old.open : false,
                        loading: false,
                        loaded: old ? old.loaded : false,
                        children: old ? old.children : [],
                        hasKids: old ? old.hasKids : null,
                      }
                    })
                    return Object.assign({}, node, { loading: false, loaded: true, children: mapped })
                  })
                })
                /**
                 * 🔴 0.4.6（用户第 1 条）：「转移面板里只有 / 目录下的文件」。
                 *
                 * 根因就在这儿：子目录建出来时 `hasKids` 是 `null`（未知），而
                 * 渲染那边「未知 → 什么都不画」（这是左树定过的规矩，不能改）。
                 * 结果每个子目录**都没有三角标**，用户根本看不出它还能展开，
                 * 自然以为「只有 / 这一层」。
                 *
                 * 修法和左树完全一样：**拉完一层就顺手探测下一层有没有子文件夹**。
                 * 复用同一个 probeKid（带 45 秒缓存 + in-flight 去重），
                 * 所以回访过的目录零延迟，只有第一次见到的目录才真的问一次。
                 */
                probeMoveKidRows(id, folders)
              })
              .catch(function (failure) {
                logWarn('move tree load failed', failure)
                setMoveTree(function (current) {
                  return replaceMoveTreeNode(current, id, function (node) {
                    return Object.assign({}, node, { loading: false })
                  })
                })
                setMoveError(t('listFailed', { detail: messageOf(failure) }))
              })
          }

          /**
           * 探测一批子目录「有没有下一级」，把结论写回转移树。
           *
           * 复用 `probeKid`（扫描树那套），所以：
           *   · 有 45 秒 TTL，不会每次开面板都重问一遍；
           *   · 同一个目录正在飞就复用那个 promise（in-flight 去重）；
           *   · 任何已经 list 过的目录都会被 `rememberListing` 记下，回访零延迟。
           *
           * 探测结果只写 `hasKids: true/false`；**null（未知）仍然不画三角标**，
           * 和左树一个规矩 —— 不搞「先占位再撤销」。
           */
          function probeMoveKidRows(parentIdValue, folders) {
            if (!folders || !folders.length) return
            /**
             * 🔴 0.5.2 提速：以前这里是 `chain = chain.then(...)` 一条串行链，
             * 40 个子目录就是一个接一个问，**总耗时 = 每次往返之和**，
             * 面板上三角标会一个接一个慢慢冒出来。
             *
             * 现在改成**并发**（和左树的 probeTreeKids 一个策略）：
             * probeKid 本身带 45 秒缓存 + in-flight 去重，并发是安全的；
             * 一屏十几个目录一轮就全问完，结论几乎同时落地。
             *
             * 🔴 0.6.0 第 4 条再快一档（「优化……树状文件的显示速度」）：
             *   · 缓存里已经有答案的目录**同步**写进去，不等网络、也不发请求；
             *   · 探测回来的结论先攒在 moveProbePending，一次 setTimeout(0) 合并写回，
             *     把「N 个子目录 = N 次 replaceMoveTreeNode + N 次重渲染」
             *     压成「1 次遍历 + 1 次重渲染」。
             */
            var now = Date.now()
            var known = Object.create(null)
            var targets = []
            for (var i = 0; i < folders.length && i < 60; i += 1) {
              var folder = folders[i]
              if (!folder || !folder.id) continue
              var cached = kidProbeCache[folder.id]
              if (cached !== undefined && now - cached.at < KID_PROBE_TTL_MS) {
                known[String(folder.id)] = cached.has
                continue
              }
              if (targets.length < 40) targets.push(folder)
            }
            var hasKnown = Object.keys(known).length > 0
            if (hasKnown) {
              var bucket = moveProbePending[parentIdValue]
              if (!bucket) {
                bucket = Object.create(null)
                moveProbePending[parentIdValue] = bucket
              }
              for (var key in known) {
                if (Object.prototype.hasOwnProperty.call(known, key)) bucket[key] = known[key]
              }
              scheduleMoveProbeFlush()
            }
            if (!targets.length) return Promise.resolve()

            var pending = []
            targets.forEach(function (folder) {
              if (!folder || !folder.id) return
              ;(function (target) {
                pending.push(
                  probeKid(target.id)
                    .then(function (has) {
                      if (has === null || has === undefined) return
                      var bucket2 = moveProbePending[parentIdValue]
                      if (!bucket2) {
                        bucket2 = Object.create(null)
                        moveProbePending[parentIdValue] = bucket2
                      }
                      bucket2[String(target.id)] = has
                      scheduleMoveProbeFlush()
                    })
                    .catch(function () {
                      /* 探测失败就当未知，不画三角标，也不缓存 false */
                    }),
                )
              }(folder))
            })
            return Promise.all(pending)
          }

          /** 转移面板的探测结论：先攒批，再一次性写回（和左树同一套思路）。 */
          var moveProbePending = Object.create(null)
          var moveProbeTimer = null

          function scheduleMoveProbeFlush() {
            if (moveProbeTimer !== null) return
            moveProbeTimer = setTimeout(function () {
              moveProbeTimer = null
              flushMoveProbeResults()
            }, 0)
          }

          function flushMoveProbeResults() {
            var pending = moveProbePending
            moveProbePending = Object.create(null)
            var parents = Object.keys(pending)
            if (!parents.length) return
            setMoveTree(function (current) {
              var tree = current
              if (!tree) return tree
              for (var i = 0; i < parents.length; i += 1) {
                var parentId = parents[i]
                var answers = pending[parentId]
                if (!answers) continue
                tree = replaceMoveTreeNode(tree, parentId, function (node) {
                  var kids = node.children || []
                  var changed = false
                  var next = kids.map(function (kid) {
                    var key = String(kid.id)
                    if (!Object.prototype.hasOwnProperty.call(answers, key)) return kid
                    var has = answers[key]
                    if (kid.hasKids === has) return kid
                    changed = true
                    return Object.assign({}, kid, { hasKids: has })
                  })
                  if (!changed) return node
                  return Object.assign({}, node, { children: next })
                })
              }
              return tree
            })
          }

          /** 点三角标：展开/收起。第一次展开才去拉子目录。 */
          function toggleMoveTreeNode(id) {
            var hit = findMoveTreeNode(id)
            if (!hit) return
            var willOpen = !hit.open
            setMoveTree(function (current) {
              return replaceMoveTreeNode(current, id, function (node) {
                return Object.assign({}, node, { open: willOpen })
              })
            })
            if (willOpen && !hit.loaded) loadMoveTreeChildren(id)
          }

          /** 单击节点 = 把它选成转移目标。 */
          function selectMoveTarget(node) {
            if (!node) return
            setMoveTargetId(String(node.id))
            setMoveError('')
          }

          /** 这次要移动的源项（单选 / 多选统一取）。 */
          function moveSourceList() {
            if (moveSources.length > 0) return moveSources
            return moveSource ? [moveSource] : []
          }

          /** 这次的目标目录 id（默认根）。 */
          function moveTargetIdOf() {
            return moveTargetId || '/'
          }

          /** 目标的显示名（用于底部按钮上的「转移到「X」」）。 */
          function moveTargetName() {
            // 第二轮 第 8 条：根的显示名统一叫「中国移动云盘」
            if (!moveTargetId || moveTargetId === '/') return t('rootName')
            var hit = findMoveTreeNode(moveTargetId)
            return hit ? hit.name : t('rootName')
          }

          /**
           * 0.6.8：分享转存时打开「选择保存到的文件夹」——**完全复用转移面板那棵树**
           * （同一套树、三角标、懒加载、单击选中），所以和「转移文件」时选择文件夹一模一样。
           */
          function openShareSaveFolderPicker() {
            setMovePurpose('share-save')
            setMoveSource(null)
            setMoveSources([])
            setMoveOpen(true)
            setMoveError('')
            setMoveTargetId('/')
            setMoveTree({ id: '/', name: '/', open: true, loading: true, loaded: false, children: [] })
            loadMoveTreeChildren('/')
          }

          /** 分享转存：把转移树里选中的文件夹记成「保存到」，然后关掉面板。 */
          function confirmShareSaveFolder() {
            var targetId = moveTargetIdOf()
            var targetName = moveTargetName()
            setShareSaveTargetId(targetId)
            setShareSaveTargetName(targetName)
            closeMovePicker()
          }

          /**
           * 目标合法性：不能是它自己，也不能是它自己里面的子目录。
           *
           * 后一条用「目标的祖先链里有没有源」判断 —— 树上每个节点的父链可以直接
           * 从树结构里算出来，不用再问一次网盘。
           */
          function moveTargetProblem(targetId) {
            var sources = moveSourceList()
            if (!sources.length) return 'no-source'
            for (var s = 0; s < sources.length; s += 1) {
              if (String(sources[s].id) === String(targetId)) return 'self'
            }
            // 目标若是某个源文件夹的后代，就是「往自己里面搬」
            for (var j = 0; j < sources.length; j += 1) {
              if (sources[j].type !== 'folder') continue
              if (isMoveDescendantOf(String(targetId), String(sources[j].id))) return 'inside'
            }
            return null
          }

          /** targetId 是不是 ancestorId 的后代（在同一条树链上）。 */
          function isMoveDescendantOf(targetId, ancestorId) {
            function walk(node, inside) {
              if (!node) return false
              var here = inside || String(node.id) === String(ancestorId)
              if (here && String(node.id) === String(targetId) && String(node.id) !== String(ancestorId)) {
                return true
              }
              var kids = node.children || []
              for (var i = 0; i < kids.length; i += 1) {
                if (walk(kids[i], here)) return true
              }
              return false
            }
            return walk(moveTree, false)
          }

          function confirmMove() {
            var sources = moveSourceList()
            if (!sources.length) return
            var targetId = moveTargetIdOf()
            var problem = moveTargetProblem(targetId)
            if (problem === 'self') { setMoveError(t('moveSelf')); return }
            if (problem === 'inside') { setMoveError(t('moveInside')); return }
            var movedIds = sources.map(function (entry) { return entry.id })

            /**
             * 🔴 0.5.5：**点下确认的那一刻就动手，不等 /move 返回。**
             *
             * 用户报「转移文件大概需要七八秒才能转移」—— 根因就是这里：
             * 乐观更新以前写在 `api.move(...).then()` **里面**，
             * 必须等 `/batchMove` 这个网络请求回来才执行。而 139 这个接口
             * 本身就要好几秒（服务端要真的挪数据），于是界面就一直卡着不动。
             *
             * 现在顺序反过来：
             *   ① 立刻关面板 + 把源目录里那几项摘掉（0 延迟，用户马上看到结果）；
             *   ② 后台发 /move，成功了什么都不用做（界面已经是最终状态）；
             *   ③ 失败才回滚 —— 把刚摘掉的项放回列表，并明确报错。
             */
            stepMoveLocal(movedIds, targetId, sources)

            setMoveBusy(true)
            setMoveError('')
            api.move(movedIds, targetId)
              .then(function () {
                setMoveBusy(false)
                /**
                 * 成功后只做「后台校准」，不再影响用户已经看到的界面。
                 *
                 * ⚠️ 这里**不再** clearListingCache() + reload()：
                 * 那又是一次往返，而且会让列表短暂闪一下。目标目录的缓存
                 * 已经在 stepMoveLocal 里预置好了，用户点进去就是最终状态；
                 * 当前目录也已经是最终状态（那些项已经被摘掉）。
                 */
                return null
              })
              .catch(function (failure) {
                setMoveBusy(false)
                // 移动失败：把刚才乐观摘掉的那几项**放回去**
                restoreMovedLocally(movedIds)
                setMoveError(t('actFailed', { detail: messageOf(failure) }))
                // 报错信息显示在文件区横幅上（转移面板这时已经关了）
                setListError(t('moveFailed', { detail: messageOf(failure) }))
                logWarn('move failed', failure)
              })
          }

          /**
           * 转移的「本地瞬时生效」：关面板、摘掉源项、作废目标目录缓存。
           *
           * 拆成独立函数是为了让失败回滚能精确地反着做一遍。
           */
          function stepMoveLocal(movedIds, targetId, sources) {
            // 面板立刻关掉：用户点「确认」之后不该再盯着一个转圈的弹层
            closeMovePicker()
            clearSelection()
            // 源目录里立刻消失（带 8 秒抑制窗口，防服务端索引滞后把它拉回来）；
            // 同时把这几项预置进**目标目录**的缓存，点进去也是最终状态。
            dropMovedFromLocalLists(movedIds, targetId, sources)
          }

          /**
           * 转移失败的回滚：把乐观摘掉的项放回当前目录。
           *
           * 为什么不是简单 reload()：请求失败往往伴随网络问题，
           * reload 也会失败，界面就一直空着了。这里先把本地补回来，
           * 再顺手试一次刷新（能成功就以服务端为准）。
           */
          function restoreMovedLocally(movedIds) {
            var ids = {}
            for (var i = 0; i < movedIds.length; i += 1) ids[String(movedIds[i])] = true
            // 先把「乐观删除窗口」清掉，否则放回去也会被过滤
            for (var id in ids) {
              if (Object.prototype.hasOwnProperty.call(ids, id)) {
                delete optimisticDeadRef.current[id]
              }
            }
            // 移动没成功：把所有「刚移进去」的登记也撤掉，别让目标目录一直显示它
            var movedBuckets = optimisticMovedRef.current
            for (var dir in movedBuckets) {
              if (!Object.prototype.hasOwnProperty.call(movedBuckets, dir)) continue
              var bucket = movedBuckets[dir]
              if (!bucket || !Array.isArray(bucket.rows)) { delete movedBuckets[dir]; continue }
              bucket.rows = bucket.rows.filter(function (row) {
                return !(row && row.id && ids[String(row.id)])
              })
              if (!bucket.rows.length) delete movedBuckets[dir]
            }
            // 让下一次列表拉取重新从服务端拿（本地的 items 由 reload 补）
            var key = cacheKeyOf(parentId, '')
            delete listingCacheRef.current[key]
            delete folderChildrenCacheRef.current[String(parentId || '/')]
            return reload()
          }

          /** 转移树的一个节点（递归渲染，和左树同款三角标）。 */
          function renderMoveTreeNode(node, depth) {
            if (!node) return null
            var isRoot = String(node.id) === '/'
            var kids = node.children || []
            var known = node.hasKids
            var hasKids = known === true || kids.length > 0
            var canToggle = known !== false || kids.length > 0
            if (node.loaded && kids.length > 0) {
              hasKids = true
              canToggle = true
            }
            var selected = String(moveTargetId) === String(node.id)
            var blocked = moveTargetProblem(node.id) === 'inside'
            var isSelf = moveTargetProblem(node.id) === 'self'
            var disabled = blocked || isSelf

            return h('div', { key: 'mvtn' + node.id },
              h('div', {
                className: 'mc-exTreeNode mc-mvNode' +
                  (selected ? ' mc-exTreeNodeActive' : '') +
                  (disabled ? ' mc-mvNodeDisabled' : ''),
                style: { paddingLeft: String(depth * 14 + 2) + 'px' },
                title: disabled ? t('moveInside') : node.name,
                onClick: function (event) {
                  if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                  if (disabled) return
                  selectMoveTarget(node)
                },
                onDoubleClick: function () {
                  if (!canToggle) return
                  toggleMoveTreeNode(node.id)
                },
              },
                h('button', {
                  type: 'button',
                  className: 'mc-exTreeToggle',
                  tabIndex: -1,
                  'aria-label': node.open ? t('collapse') : t('expand'),
                  disabled: !canToggle,
                  onClick: function (event) {
                    event.stopPropagation()
                    if (!canToggle) return
                    toggleMoveTreeNode(node.id)
                  },
                }, renderMoveCaret(node, hasKids)),
                h('span', { className: 'mc-exTreeIcon' }, node.open && kids.length ? '📂' : '📁'),
                // 第二轮 第 8 条：根的显示名统一「中国移动云盘」（id 仍是 '/'）
                h('span', { className: 'mc-exTreeName' }, isRoot ? t('rootName') : node.name),
                isSelf ? h('span', { className: 'mc-moveTag' }, t('moveInside')) : null
              ),
              node.open && kids.length
                ? h('div', { className: 'mc-exTreeKids' },
                    kids.map(function (kid) { return renderMoveTreeNode(kid, depth + 1) })
                  )
                : null
            )
          }

          /** 三角标（和左树同一个视觉：固定格子 + SVG 折角，任何状态不跳宽）。 */
          function renderMoveCaret(node, hasKids) {
            if (node.loading) {
              return h('span', { className: 'mc-exCaretSlot' },
                h('span', { className: 'mc-exTreeSpinner' })
              )
            }
            if (!hasKids) return h('span', { className: 'mc-exCaretSlot' })
            return h('span', { className: 'mc-exCaretSlot' },
              h('svg', {
                className: 'mc-exCaret' + (node.open ? ' mc-exCaretOpen' : ''),
                viewBox: '0 0 10 10',
                width: 10,
                height: 10,
                'aria-hidden': 'true',
              },
                h('path', {
                  d: 'M3.5 2 L7 5 L3.5 8',
                  fill: 'none',
                  stroke: 'currentColor',
                  strokeWidth: '1.6',
                  strokeLinecap: 'round',
                  strokeLinejoin: 'round',
                })
              )
            )
          }

          function renderMovePicker() {
            if (!moveOpen) return null
            var isShareSave = movePurpose === 'share-save'
            var sources = moveSourceList()
            // 分享转存时没有「源项」，走同一个树面板但不需要 sources
            if (!sources.length && !isShareSave) return null
            var targetName = moveTargetName()
            var many = sources.length > 1
            var overlay = h('div', {
              className: 'mc-overlay',
              onMouseDown: function (event) {
                if (event && event.target === event.currentTarget) closeMovePicker()
              },
            },
              h('div', { className: 'mc-panel mc-movePanel', role: 'dialog', 'aria-modal': 'true' },
                h('div', { className: 'mc-panelHead' },
                  h('h2', { className: 'mc-panelTitle', title: isShareSave ? t('sharePickFolderTitle') : t('moveTitle') },
                    isShareSave ? t('sharePickFolderTitle') : t('moveTitle')),
                  h('button', {
                    type: 'button',
                    className: 'mc-btn mc-panelClose',
                    title: t('close'),
                    'aria-label': t('close'),
                    onClick: closeMovePicker,
                  }, '✕')
                ),
                h('p', { className: 'mc-hint' }, isShareSave
                  ? t('sharePickFolderHint')
                  : (many
                    ? t('moveMultiSource', { count: sources.length })
                    : t('moveSource', { name: sources[0].name }))),
                moveError ? h('div', { className: 'mc-banner mc-bannerErr' }, moveError) : null,
                // 目录树：所有展开过的层级同时在，上级不会消失
                h('div', { className: 'mc-mvTreeWrap' },
                  h('div', { className: 'mc-mvTreeHead' },
                    h('span', {}, t('folders')),
                    h('span', { className: 'mc-mvTreeTarget', title: targetName }, targetName)
                  ),
                  h('div', { className: 'mc-mvTreeScroll' },
                    moveTree
                      ? renderMoveTreeNode(moveTree, 0)
                      : h('div', { className: 'mc-exEmpty' }, t('loading')),
                    // 根下面一个文件夹都没有时的说明
                    moveTree && moveTree.loaded && (moveTree.children || []).length === 0
                      ? h('div', { className: 'mc-exEmpty' }, t('moveNoFolders'))
                      : null
                  )
                ),
                h('div', { className: 'mc-moveFootHint' }, t('moveTreeHint')),
                h('div', { className: 'mc-panelFoot' },
                  h('button', {
                    className: 'mc-btn mc-btnPrimary',
                    disabled: moveBusy,
                    onClick: isShareSave ? confirmShareSaveFolder : confirmMove,
                  }, moveBusy
                    ? t('loading')
                    : (isShareSave
                      ? t('shareSaveHereIn', { name: targetName })
                      : (many
                        ? t('moveHereMulti', { count: sources.length, name: targetName })
                        : t('moveHere', { name: targetName })))),
                  h('button', { className: 'mc-btn', onClick: closeMovePicker }, t('cancel'))
                )
              )
            )
            return portalToBody(overlay)
          }


          function openLink(item) {
            // 复制中的占位行没有真实 id，取不到直链
            if (!item || !item.id || blockPendingRows([item])) return
            setLinkBusy(item.id)
            setListError('')
            api.link(item.id)
              .then(function (doc) {
                setLinkBusy('')
                if (doc && doc.url && typeof window !== 'undefined' && typeof window.open === 'function') {
                  window.open(doc.url, '_blank', 'noopener')
                  return
                }
                throw new Error(t('error'))
              })
              .catch(function (failure) {
                setLinkBusy('')
                setListError(t('openFailed', { detail: messageOf(failure) }))
                logWarn('link failed', failure)
              })
          }

          /**
           * 右键 →「复制下载直链」（0.6.2 第 3 条）。
           *
           * 和「打开下载直链」共用同一个宿主接口（POST /link → getDownloadUrl），
           * 区别只是拿到 URL 之后不 window.open，而是写进系统剪贴板。
           *
           * 为什么不能把 openLink 的结果再复制一次：`window.open` 之后那个 URL
           * 就交出去了，前端手上没有引用。所以这里单独走一遍取链接的流程。
           *
           * 几个必须照顾到的点：
           *   · 直链有时效（实测 900 秒）——提示里要写清楚，别让用户存着当永久链接；
           *   · 剪贴板 API 可能被拒（非 https / 权限）→ 复用 copyTextToClipboard 的
           *     textarea 兜底；
           *   · 失败时把**链接本身**显示出来让用户自己选中，不能只报一句「复制失败」；
           *   · 占位行（复制中的副本）没有真实 id，直接拦下（和 openLink 一致）。
           */
          function copyLink(item) {
            if (!item || !item.id || blockPendingRows([item])) return null
            var name = String(item.name || '')
            setLinkBusy(item.id)
            setListError('')
            return api.link(item.id)
              .then(function (doc) {
                setLinkBusy('')
                var url = doc && typeof doc.url === 'string' ? doc.url : ''
                if (!url) throw new Error(t('error'))
                return copyTextToClipboard(url).then(function () {
                  showNotice(t('linkCopied', { name: name }), NOTICE_LINGER_MS)
                }, function (failure) {
                  // 复制不进剪贴板也别让用户抓空：把链接显示出来让他自己选中
                  setListError(t('copyFailed', { path: url }))
                  logWarn('copy download link failed', failure)
                })
              })
              .catch(function (failure) {
                setLinkBusy('')
                setListError(t('linkCopyFailed', { detail: messageOf(failure) }))
                logWarn('link for copy failed', failure)
                return null
              })
          }

          function onEnterKey(fn) {
            return function (event) {
              if (event.key === 'Enter') {
                event.preventDefault()
                fn()
              }
            }
          }

          // ------------------------------------------------------ 传输任务
          function stopTransferPolling() {
            if (pollTimerRef.current !== null) {
              try {
                clearInterval(pollTimerRef.current)
              } catch (failure) {
                logWarn('clear transfer timer failed', failure)
              }
              pollTimerRef.current = null
            }
            pollingRef.current = false
          }

          function applyJobs(list) {
            jobsRef.current = list
            setJobs(list)
          }

          /**
           * 这个任务是不是「还在动」。
           *
           * 🔴 这里踩过一个坑：一开始只认 state === 'running'，
           * 但任务刚建出来时是 queued / scan（甚至 pending），
           * 于是 startJob 之后第一次 fetchTransfers 判定「没有在跑的」→
           * 直接把轮询停了，进度条永远等不到更新，用户就「看不见进度条」。
           *
           * 所以凡是「还没结束」的状态都算活跃。终态只有 done / error / cancelled。
           */
          function isJobActive(job) {
            if (!job) return false
            var state = String(job.state || '')
            if (state === 'done' || state === 'error' || state === 'cancelled' || state === 'canceled') {
              return false
            }
            return true
          }

          function hasRunningJob(list) {
            for (var i = 0; i < list.length; i += 1) {
              if (isJobActive(list[i])) return true
            }
            return false
          }

          function ensureTransferPolling() {
            if (pollingRef.current) return
            pollingRef.current = true
            pollTimerRef.current = setInterval(function () {
              // 走 ref：轮询回调要用的永远是最新一版（parentId 可能已经变了）。
              if (typeof fetchRef.current === 'function') fetchRef.current()
            }, TRANSFER_POLL_MS)
          }

          function jobById(list, id) {
            for (var i = 0; i < list.length; i += 1) {
              if (list[i] && list[i].id === id) return list[i]
            }
            return null
          }

          // ------------------------------------------------------ 传输记录弹层（分页）
          /** 弹层是否开着（轮询里要判断，所以用 ref 而不是直接读 state）。 */
          var historyOpenRef = React.useRef(false)
          React.useEffect(function () {
            historyOpenRef.current = historyOpen
          }, [historyOpen])

          function historyStateFor(family) {
            return family === 'upload' ? historyUpload : historyDownload
          }

          function setHistoryStateFor(family, next) {
            if (family === 'upload') setHistoryUpload(next)
            else setHistoryDownload(next)
          }

          function patchHistoryState(family, patch) {
            setHistoryStateFor(family, Object.assign({}, historyStateFor(family), patch))
          }

          /**
           * 拉一页传输记录。
           *
           * family: 'upload' | 'download'
           * append: true = 接在已有记录后面（「加载更多」），false = 从第一页重拉。
           *
           * 记录永不删除，所以 total 可能很大；界面只渲染已经拉下来的部分，
           * 「加载更多」按 offset 往后翻。
           */
          function loadHistoryPage(family, append) {
            var current = historyStateFor(family)
            if (current.loading) return Promise.resolve(current)
            var offset = append ? current.items.length : 0
            patchHistoryState(family, { loading: true, error: '' })
            return api
              .transfers({ family: family, offset: offset, limit: TRANSFER_PAGE_SIZE })
              .then(function (doc) {
                var list = doc && Array.isArray(doc.jobs) ? doc.jobs : []
                var latest = historyStateFor(family)
                var merged = append ? (latest.items || []).concat(list) : list
                setHistoryStateFor(family, {
                  items: merged,
                  total: Number(doc && doc.total) || merged.length,
                  offset: merged.length,
                  loading: false,
                  error: '',
                })
                return merged
              })
              .catch(function (failure) {
                logWarn('history page failed', failure)
                patchHistoryState(family, { loading: false, error: messageOf(failure) })
                return []
              })
          }

          /** 打开弹层：默认落在「下载」页，同时把两个页签都拉一遍（切页签不用等）。 */
          function openHistory() {
            setHistoryOpen(true)
            historyOpenRef.current = true
            // 每次进来清掉上一次的定位提示，免得旧错误挂在新列表上
            showHistoryNotice('', false)
            loadHistoryPage('download', false)
            loadHistoryPage('upload', false)
          }

          function closeHistory() {
            setHistoryOpen(false)
            historyOpenRef.current = false
            showHistoryNotice('', false)
          }

          /** 弹层开着时被轮询顺带刷新：只刷当前页签的第一页，不打断「加载更多」。 */
          function refreshOpenHistoryTab() {
            var family = historyTab === 'upload' ? 'upload' : 'download'
            var current = historyStateFor(family)
            if (current.loading) return
            loadHistoryPage(family, false)
          }

          function switchHistoryTab(family) {
            if (historyTab === family) return
            setHistoryTab(family)
            // 已经拉过就不重复拉，除非上次是空的（可能刚有第一条记录）。
            if (!historyStateFor(family).items.length) loadHistoryPage(family, false)
          }

          /**
           * 「我自己起过的上传任务」——用来判断什么时候该刷新当前目录。
           *
           * 🔴 0.4.1 修的是这个：以前靠「上一轮看到 running、这一轮看到 done」来判定，
           * 只有满足这个前后对比才会 reload()。可是小文件传得飞快 —— 第一次拉任务列表时
           * 它**已经是 done 了**，于是 uploadFinished 永远是 false，reload() 一次都没跑过。
           *
           * 表现就是用户说的「上传完要过很久（或者手动刷新）才出现」。
           * 现在改成：起任务时把这个 jobId 记进来，轮询里只要看到它到了终态，
           * 就刷新一次并把它移出名单 —— 不管我们有没有在中间看到过 running。
           */
          var watchedUploadJobsRef = React.useRef(Object.create(null))

          function watchUploadJob(jobId) {
            var id = jobId === null || jobId === undefined ? '' : String(jobId)
            if (id) watchedUploadJobsRef.current[id] = true
          }
          /**
           * 挂载 / 切回本标签时，把**还在跑的宿主任务**重新画成进度卡（0.6.3）。
           *
           * 🔴 用户报的现象：正在下载，切到对话再切回来，右上角那张卡就没了。
           *
           * 根因：进度行 `urlItems` 是**组件内存里的 state**。切走标签页 = 组件卸载，
           * state 跟着没了；切回来是新挂载，卡片自然空白。而宿主的任务其实一直在跑
           * （它在 Host 进程里，跟浏览器组件生死无关），传输记录页也照样能看到它 ——
           * 只有右上角那张卡"凭空消失"。
           *
           * 所以每次拿到任务列表后，把「正在跑、但还没有对应进度行」的任务补成一行。
           * 判定用 jobId 对齐（不是文件名 —— 同名文件可以同时传两个）。
           *
           * 只补**还在跑的**：
           *   · 已经结束的不补 —— 那是历史记录，切回来弹一堆「已完成」很吵；
           *   · 但**本组件自己起的**那几条例外（`watchedUploadJobsRef` 之类），
           *     它们要走到终态才能让用户看到结果 —— 这条由 syncUrlItemsWithJobs 管，
           *     因为那些行本来就还在。
           */
          /**
           * 「我自己起的任务」——这些 jobId **绝不能被 adoptOrphanJobs 接管**（0.6.4）。
           *
           * 🔴 0.6.3 的 bug（用户报「下载时右上角弹出两个相同的进度」）：
           *
           *   downloadFile 先 push 一行（这时还没有 jobId）
           *     → startJob 的 .then 里调 fetchTransfers()
           *       → adoptOrphanJobs 看到这个 running 任务「没有对应的行」
           *         （因为那一行还没有 jobId，匹配不上）
           *         → 又补了一行
           *     → 然后 bindUrlItemJob 才把第一行接到同一个 jobId 上
           *
           * 于是两行指向同一个任务，界面上就是两个一模一样的进度条。
           *
           * 修法：POST 一拿到 jobId（在 fetchTransfers 之前）就登记成「我的」，
           * 接管逻辑直接跳过。已经在跑的老任务不受影响 —— 它们不在这里面。
           */
          var ownedJobIdsRef = React.useRef(Object.create(null))

          function claimJobId(jobId) {
            var id = jobId === null || jobId === undefined ? '' : String(jobId)
            if (id) ownedJobIdsRef.current[id] = true
            return id
          }

          function isJobClaimed(jobId) {
            var id = jobId === null || jobId === undefined ? '' : String(jobId)
            return Boolean(id && ownedJobIdsRef.current[id])
          }

          /**
           * 任务到终态后把它从「我的」名单里放掉（0.6.4）。
           *
           * 不放的话这个表会随着每次传输一直长（长期挂着 DSH 的会话尤其明显）。
           * 放掉是安全的：到终态的任务本来就不会再被 adoptOrphanJobs 接管
           * （那里只接管 `state === 'running'`）。
           */
          function releaseSettledClaims(list) {
            var owned = ownedJobIdsRef.current
            var any = false
            for (var key in owned) {
              if (!Object.prototype.hasOwnProperty.call(owned, key)) continue
              any = true
              break
            }
            if (!any) return
            for (var i = 0; i < list.length; i += 1) {
              var job = list[i]
              if (!job || !job.id) continue
              if (job.state === 'running') continue
              if (owned[String(job.id)]) delete owned[String(job.id)]
            }
          }

          function adoptOrphanJobs(list) {
            if (!Array.isArray(list) || !list.length) return 0
            var previous = urlItemsRef.current || []
            var known = Object.create(null)
            for (var i = 0; i < previous.length; i += 1) {
              var row = previous[i]
              if (row && row.jobId) known[String(row.jobId)] = true
            }
            var added = []
            for (var k = 0; k < list.length; k += 1) {
              var job = list[k]
              if (!job || !job.id) continue
              if (job.state !== 'running') continue
              if (known[String(job.id)]) continue
              /**
               * 🔴 自己起的任务不接管 —— 它的进度行已经在路上了（只是还没 bind）。
               * 少了这一句就是 0.6.3 那个「两个相同进度」的 bug。
               */
              if (isJobClaimed(job.id)) continue
              var kind = String(job.kind || '')
              var isDown = kind.indexOf('download') === 0
              var isUp = kind.indexOf('upload') === 0
              if (!isDown && !isUp) continue
              var totalBytes = Math.max(0, Number(job.total) || 0)
              var doneBytes = Math.max(0, Number(job.done) || 0)
              added.push({
                id: nextUrlLineId(),
                name: String(job.label || job.name || job.id),
                percent: totalBytes > 0 ? Math.min(100, (doneBytes / totalBytes) * 100) : 0,
                state: 'running',
                dir: isDown ? 'down' : 'up',
                kind: isDown ? 'download' : 'upload',
                // 这里没有「浏览器 → 宿主」那一段可看了：接管时字节早进宿主了
                stage: 'host',
                phase: String(job.phase || ''),
                doneBytes: doneBytes,
                totalBytes: totalBytes,
                jobId: String(job.id),
                canCancel: job.canCancel === true,
                canCleanup: job.canCleanup === true,
                partialCount: Number(job.partialCount) || 0,
                sampleAt: Date.now(),
                sampleBytes: doneBytes,
              })
            }
            if (!added.length) return 0
            var next = previous.concat(added)
            commitUrlItems(next.length > URL_LINE_VISIBLE ? next.slice(next.length - URL_LINE_VISIBLE) : next)
            return added.length
          }

          /**
           * 进度行 id 的唯一发号处（0.6.3）。
           *
           * 以前是每个调用点自己写 `urlSeqRef.current + 1`，接管孤儿任务时再抄一遍
           * 就有撞号风险（两行同 id → React key 冲突、更新打到错的行上）。
           */
          function nextUrlLineId() {
            urlSeqRef.current += 1
            return urlSeqRef.current
          }

          function fetchTransfers() {
            return api.transfers({ limit: TRANSFER_POLL_LIMIT })
              .then(function (doc) {
                var list = doc && Array.isArray(doc.jobs) ? doc.jobs : []
                var previous = jobsRef.current || []
                /**
                 * 要不要重拉当前目录？
                 *
                 * 两个来源，任一成立就刷：
                 *   1. 我们自己起过、并且**还没汇报过结果**的上传任务到了终态
                 *      （不管中间有没有观察到 running —— 这才是小文件被漏掉的原因）；
                 *   2. 兜底：上一轮 running、这一轮 done 的上传任务。
                 */
                var watched = watchedUploadJobsRef.current
                var uploadFinished = false
                for (var i = 0; i < list.length; i += 1) {
                  var job = list[i]
                  if (!job || !job.id) continue
                  if (String(job.kind || '').indexOf('upload') !== 0) continue
                  var settled = job.state === 'done' || job.state === 'error' ||
                    job.state === 'cancelled' || job.state === 'canceled'
                  if (watched[job.id] && settled) {
                    delete watched[job.id]
                    // 失败的不刷（目录里不会多出东西，白打一次请求）
                    if (job.state === 'done') uploadFinished = true
                    continue
                  }
                  if (job.state === 'done') {
                    var before = jobById(previous, job.id)
                    if (before && before.state === 'running') uploadFinished = true
                  }
                }
                applyJobs(list)
                /**
                 * 0.6.3：切走标签再切回来时，把还在跑的宿主任务补成进度卡。
                 *
                 * 必须在 syncUrlItemsWithJobs 之前跑：先补行，再灌进度，
                 * 新补的那一行这一轮就能拿到真实字节，不会先闪一下 0%。
                 *
                 * ⚠️ 顺序也不能挪到 releaseSettledClaims 之后 —— 那个函数会放掉
                 * 已终态任务的认领，和「接管」无关，但放前面会让正在收尾的任务
                 * 在下一轮被当成孤儿补一行出来。
                 */
                adoptOrphanJobs(list)
                releaseSettledClaims(list)
                /**
                 * 0.6.2 第 2 条：把右上角那几张进度卡按**真实任务状态**刷新一遍。
                 *
                 * 以前只有上传那一路能自己报「浏览器 → 宿主」的上行进度，一进宿主就
                 * 停在 0%（下载更是从头到尾 0%）。现在每轮轮询都拿 jobs 里的
                 * done / total / phase 灌回卡片，于是卡片和传输记录页说的是同一件事。
                 */
                syncUrlItemsWithJobs(list)
                // 盯着的那个任务到终态了 → 把「已开始」换成「已完成 / 已失败」，5 秒后消失。
                var pending = pendingNoticeRef.current
                if (pending) settleJobNotice(jobById(list, pending.jobId))
                if (hasRunningJob(list)) ensureTransferPolling()
                else stopTransferPolling()
                // 上传落地后当前目录里才会多出这个文件，刷新一次列表。
                //
                // ⚠️ 这里的 reload() 走的是 /list?refresh=1（见 api.list 的注释），
                // 所以无论宿主是新版还是旧版，都会真的去问一次网盘，不会读到 60 秒缓存。
                if (uploadFinished) reload()
                // 弹层开着就顺手刷一页，让用户看到新记录。
                if (historyOpenRef.current) refreshOpenHistoryTab()
                return list
              })
              .catch(function (failure) {
                logWarn('transfers failed', failure)
                // 拉不到时：已知还有任务在跑就留着等重试，否则停表 —— 不留空转的 interval。
                if (!hasRunningJob(jobsRef.current || [])) stopTransferPolling()
                return []
              })
          }

          /**
           * 起一个任务。POST 只会回 jobId（连没授权也是先 200），
           * 所以这里只负责提示「已开始」，进度和真正的失败都在传输面板里说。
           *
           * texts = { started, done, failed }：三条文案都由调用方给好。
           * 「已开始」立刻显示；「已完成 / 已失败」要等轮询看到任务终态才换上去
           * （见 settleJobNotice），并挂 5 秒后自动消失。
           */
          function startJob(key, texts, factory) {
            setJobBusy(key)
            setListError('')
            showNotice('')
            /**
             * 乐观地把进度条点亮。
             *
             * 🔴 这里踩过坑：小图片下载可能 50ms 就完事，等 fetchTransfers
             * 回来时任务已经是 done —— 而进度条的状态机只在「当前是 draw」
             * 时才肯转 done，于是整条进度条从头到尾都没出现过，用户以为没在传。
             *
             * 所以起任务的动作本身就先把 transPhase 设成 'draw' 并记下开始时间，
             * 这样即使任务瞬间完成，也能走完「亮起 → 完成 → 停留 5 秒 → 褪色」。
             */
            transBeganAtRef.current = Date.now()
            // 新一轮开始：把上一轮的收尾标记清掉，否则新任务会「一上来就以为在收尾」
            transSettlingRef.current = false
            setTransPercent(0)
            phaseTo('draw')
            return factory()
              .then(function (doc) {
                setJobBusy('')
                // 先把「已开始」显示出来；jobId 拿不到就当这次不跟踪结局。
                showNotice(texts && texts.started ? texts.started : '')
                var jobId = doc && doc.jobId !== undefined && doc.jobId !== null ? String(doc.jobId) : ''
                if (jobId) {
                  /**
                   * 🔴 0.6.4：**先认领，再 fetchTransfers**。
                   *
                   * 顺序错了就是 0.6.3 那个 bug：下面这次 fetchTransfers 会让
                   * adoptOrphanJobs 看到「一个 running 任务、但还没有对应进度行」
                   * （进度行还没 bind），于是补出第二行 —— 用户看到两个相同进度。
                   */
                  claimJobId(jobId)
                  watchJobNotice(jobId, texts)
                  // 上传类任务还要盯「它落地了没有」，好把当前目录刷出来。
                  if (String(key || '').indexOf('upload') === 0) watchUploadJob(jobId)
                }
                return fetchTransfers().then(function () { return doc })
              })
              .catch(function (failure) {
                setJobBusy('')
                setListError(t('actFailed', { detail: messageOf(failure) }))
                logWarn('transfer start failed', failure)
                // 任务没起来：把乐观点亮的进度条收回去
                transBeganAtRef.current = 0
                transSettlingRef.current = false
                phaseTo('idle')
                setTransPercent(0)
                return null
              })
          }

          function downloadFile(item) {
            // 复制中的占位行没有真实 id，下载不下来
            if (!item || !item.id || blockPendingRows([item])) return null
            var localPath = joinPath(downloadDir, item.name)
            var name = item.name
            /**
             * 🔴 第二轮 第 4 条：「下载文件时也要和上传文件一样在右上角有一个弹窗显示」。
             *
             * 上传那条路有逐文件进度行（urlItems → 右上角进度卡），下载没有。
             * 这里给下载也塞一条同样的进度行，用**同一个 id 命名空间**
             * （urlSeqRef）和同一张卡，所以样式、位置、自动消失的节奏全都一致。
             *
             * 🔴 0.6.2 第 2 条：**这张卡以前是假的**。
             *
             * 0.6.0/0.6.1 起任务时写 0%，`startJob` 一回来（注意：那只是「宿主收下了任务」，
             * 不是「下载完了」）就立刻切成 100% +「已下载」，中间靠 indeterminate 动画撑着。
             * 于是用户看到的是「一按就 100%」—— 和传输记录页里那条真实爬升的进度完全对不上。
             *
             * 现在这条行**挂上 jobId**（bindUrlItemJob），每轮 /transfers 轮询把任务里的
             * done / total / phase 灌回来（见 syncUrlItemsWithJobs）。所以卡片显示的是
             * 真实字节数、真实速率、真实剩余时间，和传输记录页同源。
             * 这里只在「任务压根没起来」时才直接标失败。
             */
            var lineId = nextUrlLineId()
            // dir:'down' → 右上角卡片和这一行文案都走「下载中 / 已下载」（第三轮 第 2 条）
            pushUrlItem({
              id: lineId,
              name: name,
              percent: 0,
              state: 'running',
              dir: 'down',
              stage: 'host',
              phase: 'prepare',
            })
            return startJob(item.id, {
              started: t('downloadStarted', { name: name }),
              done: t('downloadDone', { name: name }),
              failed: t('downloadFailed', { name: name }),
            }, function () {
              // 把网盘里的文件名一起给 Host：默认落点要用它，而不是 fileId。
              return api.download(item.id, localPath, name)
            }).then(function (doc) {
              var jobId = doc && doc.jobId !== undefined && doc.jobId !== null ? String(doc.jobId) : ''
              if (jobId) {
                // 任务真起来了：把这一行接到它身上，结局交给轮询说。
                bindUrlItemJob(lineId, jobId)
              } else {
                updateUrlItem(lineId, { state: 'error', error: t('actFailed', { detail: '' }) })
                scheduleUrlItemDrop(lineId, URL_LINE_ERR_LINGER_MS)
              }
              return doc
            })
          }

          /**
           * 下载整个文件夹（0.4.0）。
           *
           * 走服务端打包（跟网页端一致）：Host 调 /file/archiveFiles 让服务端打成 zip，
           * 再把那个 zip 流式下到本地。打包不可用时 Host 会自动回落成逐个文件下载，
           * 所以这里只发一次请求，不需要界面操心走哪条路。
           *
           * 二次确认保留：打包 + 下载大目录可能很慢，先让用户知道。
           *
           * 0.6.2：文件夹下载也上右上角那张卡（以前只有单文件下载有）。打包阶段
           * 宿主没有字节可报，卡片显示「服务端打包中」+ 不确定态；一旦开始下 zip，
           * 就变成真实字节 / 速率 / 剩余时间。
           */
          function downloadFolder(item) {
            // 复制中的占位行没有真实 id，打包下载会失败
            if (!item || !item.id || blockPendingRows([item])) return null
            if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
              if (!window.confirm(t('confirmDownloadFolder', { name: item.name }))) return null
            }
            var localDir = joinPath(downloadDir, item.name)
            var name = item.name
            var lineId = nextUrlLineId()
            pushUrlItem({
              id: lineId,
              name: name,
              percent: 0,
              state: 'running',
              dir: 'down',
              stage: 'host',
              phase: 'prepare',
            })
            return startJob(item.id, {
              started: t('downloadFolderStarted', { name: name }),
              done: t('downloadDone', { name: name }),
              failed: t('downloadFailed', { name: name }),
            }, function () {
              return api.downloadFolder(item.id, localDir, name)
            }).then(function (doc) {
              var jobId = doc && doc.jobId !== undefined && doc.jobId !== null ? String(doc.jobId) : ''
              if (jobId) {
                bindUrlItemJob(lineId, jobId)
              } else {
                updateUrlItem(lineId, { state: 'error', error: t('actFailed', { detail: '' }) })
                scheduleUrlItemDrop(lineId, URL_LINE_ERR_LINGER_MS)
              }
              return doc
            })
          }

          function startUpload() {
            var localPath = uploadPath.trim()
            if (!localPath) return null
            var name = baseName(localPath)
            return startJob('upload', {
              started: t('uploadStarted', { name: name }),
              done: t('uploadDone', { name: name }),
              failed: t('uploadFailed', { name: name }),
            }, function () {
              return api.upload(localPath, parentId, '', currentDirPath()).then(function (doc) {
                setUploadPath('')
                return doc
              })
            }).then(function (doc) {
              // 起完任务就重拉列表 + 传输面板（真正落地后轮询还会再刷一次）。
              return refreshAfterUpload().then(function () { return doc })
            })
          }

          function cancelJob(job) {
            if (!job || !job.id) return
            setCancelBusy(job.id)
            api.cancelTransfer(job.id)
              .then(function () {
                setCancelBusy('')
                setDropNote('')
                setNotice(t('transferCanceled'))
                return fetchTransfers()
              })
              .catch(function (failure) {
                setCancelBusy('')
                setListError(t('actFailed', { detail: messageOf(failure) }))
                logWarn('cancel transfer failed', failure)
              })
          }

          /**
           * 中止一条正在跑的传输（0.6.3 进度卡上的「中止」）。
           *
           * 几个必须做对的点：
           *   · **只对正在跑的**有意义 —— 已经结束的行不给按钮，点了也白点；
           *   · 宿主回 `cancelled:false` 时要说清「已经结束了」，不能一律「已请求取消」；
           *   · 中止后**不要**立刻把行删掉：宿主还要把临时文件收尾，而且用户可能接着点「删除」；
           *   · 立刻拉一次任务，让状态尽快从「进行中」翻到「已取消」。
           */
          function cancelUrlItem(entry) {
            if (!entry) return Promise.resolve(null)
            if (!entry.jobId) {
              /**
               * 还没挂上 jobId = 还在「浏览器 → 宿主」这一段。
               * 这时宿主那边没有任务可取消，只能 abort 这一发 XHR；
               * 中止后 onabort 会让 uploadDroppedFile 的 catch 把行标成失败。
               */
              var abort = urlAbortRef.current[entry.id]
              if (typeof abort === 'function') {
                try {
                  abort()
                } catch (failure) {
                  logWarn('abort upload failed', failure)
                }
                delete urlAbortRef.current[entry.id]
                showNotice(t('lineCancelRequested', { name: entry.name }), NOTICE_LINGER_MS)
                return Promise.resolve(null)
              }
              // 连 XHR 都没有（比如行是接管来的、或者已经结束）：本地收尾
              updateUrlItem(entry.id, { state: 'error', error: t('lineCancelled') })
              scheduleUrlItemDrop(entry.id, URL_LINE_ERR_LINGER_MS)
              return Promise.resolve(null)
            }
            var id = entry.id
            var jobId = entry.jobId
            var name = entry.name
            setCancelBusy(jobId)
            updateUrlItem(id, { cancelRequested: true })
            return api.cancelTransfer(jobId)
              .then(function (doc) {
                setCancelBusy('')
                if (doc && doc.cancelled === false) {
                  // 已经结束了 / 没有这个任务：如实说，别假装成功
                  showNotice(t('lineCancelTooLate'), NOTICE_LINGER_MS)
                } else {
                  showNotice(t('lineCancelRequested', { name: name }), NOTICE_LINGER_MS)
                }
                return fetchTransfers()
              })
              .catch(function (failure) {
                setCancelBusy('')
                updateUrlItem(id, { cancelRequested: false })
                setListError(t('actFailed', { detail: messageOf(failure) }))
                logWarn('cancel transfer failed', failure)
                return null
              })
          }

          /**
           * 删掉一条任务写到一半的残留（0.6.3 进度卡上的「删除」）。
           *
           * 一次点击清两边：
           *   · 本地 `.part-xxxx`（下载写了一半的字节）；
           *   · 网盘上没传完的半截文件（上传中止留下的）。
           *
           * 🔴 只删「这次传输自己造的」；用户已有的文件、已下好的成品、传成功的
           * 网盘文件都不动。任务还在跑时不给删（宿主会拒），必须先「中止」。
           *
           * 两边用 Promise.allSettled：一边失败不该让另一边白跑，
           * 也不该把「清了一半」说成「全清干净」。
           */
          function cleanupUrlItem(entry) {
            if (!entry || !entry.jobId) return Promise.resolve(null)
            var id = entry.id
            var jobId = entry.jobId
            var name = entry.name
            setCancelBusy(jobId)
            var localCall = api.cleanupTransfer(jobId).catch(function (failure) {
              return { ok: false, error: messageOf(failure) }
            })
            var remoteCall = api.cleanupTransferRemote(jobId).catch(function (failure) {
              return { ok: false, error: messageOf(failure) }
            })
            return Promise.all([localCall, remoteCall])
              .then(function (results) {
                setCancelBusy('')
                // 删除/清理一次传输时，顺带把「正在上传文件夹…」横幅清掉
                setDropNote('')
                var local = results[0] || {}
                var remote = results[1] || {}
                var removedLocal = Number(local.removed) || 0
                var removedRemote = Number(remote.removed) || 0
                var removed = removedLocal + removedRemote
                var localErr = local.ok === false ? String(local.error || '') : ''
                var remoteErr = remote.ok === false ? String(remote.error || '') : ''
                /**
                 * 0.6.7：宿主说「有残留被跳过」时**必须告诉用户**。
                 *
                 * 现状：下载到自选目录（下载目录之外）的残留，宿主按安全限制
                 * 跳过并回 skipped，但这里以前只处理 removed；skipped > 0 且
                 * removed = 0 时落到「没有可删除的未完成文件」，那一行还赖在
                 * 界面上，用户点了像没反应。
                 *
                 * 现在：skipped > 0 时明确说清「没删掉几个 / 为什么 / 大概在哪」，
                 * 并把这行留在界面上（不让它切到 done 后被自动收走），用户知道
                 * 要手动处理。
                 */
                var localSkipped = Number(local.skipped) || 0
                var skipCount = localSkipped + (Number(remote.skipped) || 0)
                var skippedDirs = Array.isArray(local.skippedDirs)
                  ? local.skippedDirs.filter(function (d) { return typeof d === 'string' && d.trim() }).slice(0, 3)
                  : []
                var dirsText = skippedDirs.length
                  ? skippedDirs.join('、')
                  : (status && typeof status.defaultDownloadDirName === 'string' && status.defaultDownloadDirName
                      ? status.defaultDownloadDirName
                      : t('lineCleanupSkippedFallbackDir'))
                if (skipCount > 0) {
                  var noticeText = removed > 0
                    ? t('lineCleanupPartialSkipped', { removed: removed, count: skipCount, dirs: dirsText })
                    : (skippedDirs.length
                        ? t('lineCleanupSkipped', { count: skipCount, dirs: dirsText })
                        : t('lineCleanupSkippedNoDir', { count: skipCount, dirs: dirsText }))
                  showNotice(noticeText, 0)
                  // 同时把原因写到这一行自己身上：Banner 可能被下一次操作顶掉，行上的说明不会
                  updateUrlItem(id, { cleanupNote: noticeText })
                  // 留着这一行（用户还要能看到「删除」按钮去重试 / 知道没删干净）
                  return fetchTransfers()
                }
                if (removed > 0 || local.removedDir) {
                  showNotice(t('lineCleanupDone', { count: removed, name: name }), NOTICE_LINGER_MS)
                  updateUrlItem(id, { cleanupNote: '' })
                  var previous = urlItemsRef.current || []
                  commitUrlItems(previous.filter(function (row) { return !row || row.id !== id }))
                } else if (localErr || remoteErr) {
                  setListError(t('lineCleanupFailed', { detail: localErr || remoteErr }))
                } else {
                  showNotice(t('lineCleanupNothing'), NOTICE_LINGER_MS)
                  updateUrlItem(id, { cleanupNote: '' })
                }
                return fetchTransfers()
              })
              .catch(function (failure) {
                setCancelBusy('')
                setListError(t('lineCleanupFailed', { detail: messageOf(failure) }))
                logWarn('cleanup transfer failed', failure)
                return null
              })
          }

          function updateDownloadDir(value) {
            downloadDirReadyRef.current = true
            setDownloadDir(value)
            writeDownloadDir(value)
          }

          /**
           * 上传的目标目录**永远是「当前打开的这个目录」**，不跟着右键的那一行走。
           * （用户明确要求：右键上传传到页面所在的位置，不是被右键的那个文件夹。）
           */
          function parentIdOf() {
            return parentId
          }

          /**
           * 浏览器原生文件选择器（<input type="file">）。
           *
           * 不再让 Host spawn 系统对话框：实测在 DSH 宿主里那段 PowerShell 会秒退，
           * 根本弹不出窗口，还带着 z-order / 抢焦点的问题。浏览器的 <input type="file">
           * 打开的本来就是系统的资源管理器对话框，字节也直接在浏览器里读、走 /upload-body。
           *
           * 取消时浏览器不发任何事件：window 重新获得焦点后若迟迟没有 change，就当取消清掉。
           * 万一连 focus 都收不到，超过 10 分钟也允许重新发起 —— UI 永远有退路，绝不永久锁死。
           */
          var pickStartedAtRef = React.useRef(0)
          var pickingRef = React.useRef(false)
          var pickerRef = React.useRef(null)
          var FOCUS_CANCEL_MS = 250
          var PICKER_STALE_MS = 10 * 60 * 1000

          /** 点下入口那一刻的目录钉死；不传 = 此刻打开的目录。 */
          function resolveTarget(targetParentId) {
            return targetParentId === null || targetParentId === undefined || targetParentId === ''
              ? parentId
              : targetParentId
          }

          /** 收掉还开着的选择器（卸载时也走这里，不留野监听 / 野节点）。 */
          function dropActivePicker() {
            var active = pickerRef.current
            if (!active) return
            pickerRef.current = null
            if (typeof active.cleanup === 'function') active.cleanup()
          }

          /**
           * 开一个隐藏的 <input type="file">，把用户选中的 File 列表交给 onPicked。
           * folder = true 时带 webkitdirectory（选文件夹，File 上会有 webkitRelativePath）。
           */
          function openFilePicker(folder, targetParentId, onPicked) {
            if (typeof document === 'undefined' || !document || typeof document.createElement !== 'function') return null
            if (pickingRef.current) {
              // 上一次选择器还开着：没过 10 分钟就别再开（防连点）；真卡住了就收掉重开。
              if (Date.now() - pickStartedAtRef.current < PICKER_STALE_MS) return null
              dropActivePicker()
            }
            var target = resolveTarget(targetParentId)
            var input = document.createElement('input')
            var settled = false
            var focusTimer = null

            function removeFocusListener() {
              if (typeof window === 'undefined' || typeof window.removeEventListener !== 'function') return
              try {
                window.removeEventListener('focus', onWindowFocus)
              } catch (failure) {
                logWarn('remove picker focus listener failed', failure)
              }
            }
            function removeChangeListener() {
              if (input && typeof input.removeEventListener === 'function') {
                try {
                  input.removeEventListener('change', onChange)
                } catch (failure) {
                  logWarn('remove picker change listener failed', failure)
                }
                return
              }
              if (input && input.onchange === onChange) input.onchange = null
            }
            function cleanup() {
              if (settled) return
              settled = true
              if (focusTimer !== null) {
                try {
                  clearTimeout(focusTimer)
                } catch (failure) {
                  logWarn('clear picker focus timer failed', failure)
                }
                focusTimer = null
              }
              removeFocusListener()
              removeChangeListener()
              try {
                if (input && input.parentNode && typeof input.parentNode.removeChild === 'function') {
                  input.parentNode.removeChild(input)
                }
              } catch (failure) {
                logWarn('remove picker input failed', failure)
              }
              if (pickerRef.current && pickerRef.current.cleanup === cleanup) pickerRef.current = null
              pickingRef.current = false
              setPicking(false)
            }
            function onWindowFocus() {
              if (settled || focusTimer !== null) return
              // 回到前台了：再给 change 一点时间（有的浏览器 focus 早于 change）。
              focusTimer = setTimeout(function () {
                focusTimer = null
                if (settled) return
                cleanup()
                showNotice(t('pickCancelled'), NOTICE_LINGER_MS)
              }, FOCUS_CANCEL_MS)
            }
            function onChange() {
              if (settled) return
              var files = []
              try {
                var list = input ? input.files : null
                if (list && typeof list.length === 'number') {
                  for (var i = 0; i < list.length; i += 1) {
                    if (list[i]) files.push(list[i])
                  }
                }
              } catch (failure) {
                logWarn('read picked files failed', failure)
              }
              // picking 立刻放掉：按钮马上就能再点。
              cleanup()
              setListError('')
              if (files.length === 0) {
                showNotice(t('noFilesSelected'), NOTICE_LINGER_MS)
                return
              }
              showNotice('')
              setDropNote('')
              try {
                var started = onPicked(files, target)
                if (started && typeof started.catch === 'function') {
                  started.catch(function (failure) {
                    logWarn('picked upload failed', failure)
                    return null
                  })
                }
              } catch (failure) {
                logWarn('picked upload failed', failure)
              }
            }

            try {
              input.type = 'file'
              input.multiple = true
              if (folder) input.webkitdirectory = true
              input.setAttribute('aria-hidden', 'true')
              input.tabIndex = -1
              if (input.style) input.style.display = 'none'
            } catch (failure) {
              logWarn('prepare picker input failed', failure)
            }
            if (input && typeof input.addEventListener === 'function') input.addEventListener('change', onChange)
            else if (input) input.onchange = onChange

            pickerRef.current = { cleanup: cleanup }

            try {
              var host = (typeof document.body !== 'undefined' && document.body) ||
                (typeof document.documentElement !== 'undefined' && document.documentElement) ||
                null
              if (host && typeof host.appendChild === 'function') host.appendChild(input)
            } catch (failure) {
              logWarn('attach picker input failed', failure)
            }
            if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
              window.addEventListener('focus', onWindowFocus)
            }

            // ⚠️ 顺序是关键：input.click() 必须**在**任何 setState 之前调用。
            // 浏览器的「用户手势」是有时效的，先 setState 会引发一次同步重渲染，
            // 把手势窗口耗掉，click() 就被静默拦截 —— 表现同样是「点了没反应」。
            // picking 相关状态用 ref 先记上就行，界面稍后自己会刷新。
            pickingRef.current = true
            pickStartedAtRef.current = Date.now()
            try {
              input.click()
            } catch (failure) {
              logWarn('open file picker failed', failure)
              cleanup()
              setListError(t('actFailed', { detail: messageOf(failure) }))
              return null
            }
            setPicking(true)
            setListError('')
            showNotice('')
            setDropNote('')
            return null
          }

          /** 「上传文件」：开原生多选，选完逐个传到 targetParentId。 */
          function pickFiles(targetParentId) {
            return openFilePicker(false, targetParentId, function (files, target) {
              return uploadPickedFiles(files, target)
            })
          }

          /** 「上传文件夹」：webkitdirectory 多选，先按相对路径建目录再逐个上传。 */
          function pickFolder(targetParentId) {
            return openFilePicker(true, targetParentId, function (files, target) {
              return uploadPickedFolder(files, target)
            })
          }

          /** 逐个上传（串行）：复用拖拽那条进度行 + XHR。多文件时整批算一条进度。 */
          function uploadPickedFiles(files, targetParentId) {
            var batchSize = beginUploadBatch(files)
            var chain = Promise.resolve()
            files.forEach(function (file, index) {
              chain = chain.then(function () {
                return uploadDroppedFile(file, targetParentId, '', index < batchSize ? index : -1)
              })
            })
            // 0.5.3：finally 收尾 —— 中途抛错也不会把批次永远挂在「进行中」
            return chain
              .then(function () {
                return null
              })
              .finally(function () {
                finishUploadBatch()
              })
          }

          /** webkitRelativePath 'F/sub/b.txt' → 'F/sub'；没有斜杠 = 当前目录。 */
          function relativeDirOf(file) {
            var rel = file && typeof file.webkitRelativePath === 'string' ? file.webkitRelativePath : ''
            var text = rel.replace(/\\/g, '/')
            var cut = text.lastIndexOf('/')
            return cut > 0 ? text.slice(0, cut) : ''
          }

          /** 选中的那个文件夹叫什么（webkitRelativePath 的第一段）。 */
          function pickedFolderName(files) {
            for (var i = 0; i < files.length; i += 1) {
              var rel = files[i] && typeof files[i].webkitRelativePath === 'string'
                ? files[i].webkitRelativePath.replace(/\\/g, '/')
                : ''
              if (rel) return rel.split('/')[0]
            }
            return t('upload')
          }

          /**
           * 0.6.7：按「父先子后」把一批相对目录建到 targetParentId 下。
           *
           * 以前两条文件夹上传路径（选文件夹 / 拖文件夹）都是对每个相对目录
           * 调 `api.mkdirPath(targetParentId, dir)`，而 `dir` 是从顶层算起的整条路径
           * （例如先 `照片`，再 `照片/2024`）。宿主 `/mkdir-path` 会从 targetParentId
           * 起把整条路径逐段 ensure 一遍，于是第二层又把「照片」ensure 了一次；
           * 一旦宿主列表缓存或 139 索引滞后没认出刚建好的「照片」，就会再建一个同名
           * 文件夹，内层内容跑到复制出来的那个里（用户报的「内层被弄到外面」）。
           *
           * 现在每个目录只用「**已解析出的父目录 id + 当前末级名**」调 /mkdir-path：
           * 祖先目录不会重复 ensure；仍然父在前、子在后，每个目录只建一次。
           * 返回 `{ '': targetParentId, '照片': id1, '照片/2024': id2, ... }`。
           */
          function createRemoteFolderTree(targetParentId, inputDirs) {
            /**
             * 先把每个目录的**所有祖先**补齐：
             * 选文件夹时 webkitRelativePath 只给出文件所在目录，比如
             * `照片/2024/a.jpg` 只会带来 `照片/2024`，不会单独列出 `照片`；
             * 缺了祖先就会把 `2024` 直接建到当前目录，同样会造成层级错位。
             */
            var dirs = []
            ;(Array.isArray(inputDirs) ? inputDirs : []).forEach(function (raw) {
              var clean = String(raw || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
              if (!clean) return
              var parts = clean.split('/').filter(Boolean)
              for (var i = 1; i <= parts.length; i += 1) {
                dirs.push(parts.slice(0, i).join('/'))
              }
            })
            // 去重 + 父目录一定排在子目录之前
            var unique = []
            var seen = Object.create(null)
            dirs.forEach(function (dir) {
              if (seen[dir]) return
              seen[dir] = true
              unique.push(dir)
            })
            unique.sort(function (a, b) {
              var depthA = a.split('/').length
              var depthB = b.split('/').length
              if (depthA !== depthB) return depthA - depthB
              return a < b ? -1 : (a > b ? 1 : 0)
            })
            var dirIds = { '': targetParentId }
            var chain = Promise.resolve()
            unique.forEach(function (dir) {
              var cut = dir.lastIndexOf('/')
              var parentRel = cut >= 0 ? dir.slice(0, cut) : ''
              var leaf = cut >= 0 ? dir.slice(cut + 1) : dir
              chain = chain.then(function () {
                var parentId = dirIds[parentRel]
                if (parentId === undefined) parentId = targetParentId
                return api.mkdirPath(parentId, leaf).then(function (doc) {
                  var id = doc && doc.fileId !== undefined && doc.fileId !== null ? doc.fileId : null
                  if (id === null) throw new Error('mkdir-path 没有返回 fileId')
                  dirIds[dir] = id
                })
              })
            })
            return chain.then(function () { return dirIds })
          }

          /**
           * 「上传文件夹」：webkitRelativePath 带着层级，先把远端目录按「父先子后」建出来
           * （每个目录只建一次；Host 的 /mkdir-path 会复用已存在的同名目录），
           * 再把每个文件塞进它自己那一层。
           */
          function uploadPickedFolder(files, targetParentId) {
            var folderName = pickedFolderName(files)
            showNotice(t('uploadFolderStarted', { name: folderName }), NOTICE_LINGER_MS)
            var dirs = []
            var seen = {}
            files.forEach(function (file) {
              var dir = relativeDirOf(file)
              if (!seen[dir]) {
                seen[dir] = true
                dirs.push(dir)
              }
            })
            // 前缀一定排在扩展之前（'F' < 'F/sub'）；再按层数兜一次：父目录先建。
            dirs.sort(function (a, b) {
              var depthA = a ? a.split('/').length : 0
              var depthB = b ? b.split('/').length : 0
              if (depthA !== depthB) return depthA - depthB
              return a < b ? -1 : (a > b ? 1 : 0)
            })
            var chain = createRemoteFolderTree(targetParentId, dirs).then(function (dirIds) {
              // 文件夹上传天然是「一批文件」→ 整批算一条进度（0.5.2）
              var batchSize = beginUploadBatch(files)
              var uploads = Promise.resolve()
              files.forEach(function (file, index) {
                var dir = relativeDirOf(file)
                var parent = dirIds[dir] === undefined ? targetParentId : dirIds[dir]
                // 目录已经由 mkdirPath 建好了，所以这里传 '' 而不是 dir，
                // 免得每传一个文件又去问一次 /mkdir-path。
                uploads = uploads.then(function () {
                  return uploadDroppedFile(file, parent, '', index < batchSize ? index : -1)
                })
              })
              // 0.5.3：finally 收尾 —— 中途抛错也不会把批次永远挂在「进行中」
              return uploads
                .then(function () {
                  return null
                })
                .finally(function () {
                  finishUploadBatch()
                })
            })
            return chain
              .then(function () {
                showNotice(t('uploadFolderDone', { name: folderName, count: files.length }), NOTICE_LINGER_MS)
                return refreshAfterUpload()
              })
              .catch(function (failure) {
                setListError(t('uploadFolderFailed', { detail: messageOf(failure) }))
                logWarn('folder upload failed', failure)
                return null
              })
          }

          // ------------------------------------------------------ 投放到右侧文件区
          /**
           * 打开面板的逻辑已经删掉了（0.3.5）：拖拽直接投到右侧文件区。
           * 这两个函数名保留下来只是为了让「收起拖拽态」这件事有个统一入口。
           */
          function resetDragState() {
            dragDepthRef.current = 0
            setDragOver(false)
          }

          /** 起完上传就重拉列表 + 任务面板：新任务要出现在传输面板里。 */
          function refreshAfterUpload() {
            return fetchTransfers()
              .then(function () { return reload() })
              .catch(function (failure) {
                logWarn('refresh after upload failed', failure)
                return null
              })
          }

          /** 拖进来的「文件夹占位」长这样：没有大小、没有 MIME、名字里连点都没有。 */
          function looksLikeFolder(file) {
            if (!file) return false
            if (Number(file.size) !== 0) return false
            if (file.type) return false
            var name = typeof file.name === 'string' ? file.name : ''
            return name !== '' && name.indexOf('.') < 0
          }

          // ------------------------------------------------------ 拖入文件夹（0.4.4）
          /**
           * 🔴 0.4.4 第 1 条：支持把**文件夹**直接拖进来上传。
           *
           * 以前只能拖文件，拖文件夹会被礼貌拒绝（提示改用「上传文件夹…」）。
           * 现在按 Chromium 的 File and Directory Entries API 递归展开：
           *
           *   dataTransfer.items[i].webkitGetAsEntry()
           *     → FileSystemDirectoryEntry
           *     → createReader().readEntries()   （一次最多返回 100 条，要循环到空）
           *     → 子目录继续递归 / 文件 entry.file() 拿 File
           *
           * 拿到的 File **没有** `webkitRelativePath`（那是 <input webkitdirectory>
           * 才有的），所以这里自己维护一个相对路径 `dir`，后面建远端目录时用它。
           *
           * ⚠️ 两个必须注意的点：
           *   · `readEntries()` 单次最多给 100 条，只在第一次调用时能拿到 ——
           *     不循环就会「文件夹里只上传了前 100 个文件」；
           *   · 拖进来的目录深度可能很深，加个上限防止软链接环把内存撑爆。
           */
          var DROP_MAX_DEPTH = 24
          var DROP_MAX_FILES = 20_000

          /** 把一个目录的 entries 全部读出来（readEntries 每次最多 100 条）。 */
          function readAllEntries(directoryEntry) {
            return new Promise(function (resolve, reject) {
              var reader = directoryEntry.createReader()
              var all = []
              var rounds = 0
              function next() {
                rounds += 1
                if (rounds > 500) {
                  resolve(all)
                  return
                }
                reader.readEntries(function (batch) {
                  if (!batch || batch.length === 0) {
                    resolve(all)
                    return
                  }
                  for (var i = 0; i < batch.length; i += 1) all.push(batch[i])
                  next()
                }, reject)
              }
              next()
            })
          }

          /** 递归展开一个 entry，把文件塞进 out（带相对目录）。 */
          function walkDroppedEntry(entry, dir, out, depth) {
            if (!entry) return Promise.resolve()
            if (out.files.length >= DROP_MAX_FILES) return Promise.resolve()
            if (entry.isDirectory) {
              if (depth >= DROP_MAX_DEPTH) return Promise.resolve()
              var childDir = dir ? dir + '/' + entry.name : entry.name
              out.dirs.push(childDir)
              if (typeof entry.createReader !== 'function') return Promise.resolve()
              return readAllEntries(entry).then(function (children) {
                var chain = Promise.resolve()
                children.forEach(function (child) {
                  chain = chain.then(function () {
                    return walkDroppedEntry(child, childDir, out, depth + 1)
                  })
                })
                return chain
              }).catch(function () {
                /* 某个子目录读不动就跳过它 */
              })
            }
            if (typeof entry.file === 'function') {
              return new Promise(function (resolve) {
                entry.file(function (file) {
                  if (file) out.files.push({ file: file, dir: dir })
                  resolve()
                }, function () {
                  // 单个文件读不到（权限/占用）就跳过，别让整棵树失败
                  resolve()
                })
              })
            }
            return Promise.resolve()
          }

          /**
           * 从一次拖放里收集「文件 + 目录」。
           *
           * 返回 { files:[{file, dir}], dirs:[相对路径], folderCount, refusedFolder }。
           * folderCount > 0 表示这次拖进来确实有目录（提示语要跟着变）。
           */
          function collectDroppedTree(dataTransfer) {
            var items = dataTransfer && dataTransfer.items ? dataTransfer.items : null
            var entries = []
            var refusedFolder = false
            if (items && items.length) {
              for (var i = 0; i < items.length; i += 1) {
                /**
                 * 🔴 0.6.0 修的真 bug：**`var` 在 for 循环里只有一份**。
                 *
                 * 原来的写法是
                 *     var file = item.getAsFile()
                 *     entries.push({ file: function (cb) { cb(file) } })
                 * 而 `file` 是 `var`（函数作用域），循环每轮都覆盖同一个变量。
                 * 于是所有 entry 的 `file()` 回调读到的都是**最后一个文件的 File** ——
                 * 拖两个文件进去，传上去的是两份「最后一个文件」的内容，
                 * 名字还可能对（因为 name 是取值时立刻取的），内容却是错的。
                 *
                 * 这个坑和 12.1 那个 `var task` 是同一类。用 IIFE 把每一轮的
                 * item / entry / file 锁进闭包，或者干脆抽成个小函数。
                 */
                ;(function (currentItem) {
                  if (!currentItem || (currentItem.kind && currentItem.kind !== 'file')) return
                  var entry = null
                  if (typeof currentItem.webkitGetAsEntry === 'function') {
                    try {
                      entry = currentItem.webkitGetAsEntry()
                    } catch (failure) {
                      entry = null
                    }
                  }
                  if (entry && entry.isDirectory) {
                    entries.push(entry)
                    return
                  }
                  // 老浏览器没有 entry API（或者 entry 不完整）：只能当文件用
                  var file = typeof currentItem.getAsFile === 'function' ? currentItem.getAsFile() : null
                  if (file) {
                    if (looksLikeFolder(file)) {
                      refusedFolder = true
                      return
                    }
                    /**
                     * 🔴 即使有 entry，只要它**没有 .file()**，也要用 getAsFile() 拿到的
                     * File 包一个可用的条目 —— 否则「拖了文件却什么都没上传」。
                     */
                    ;(function (thisFile) {
                      entries.push({
                        isFile: true,
                        name: thisFile.name,
                        file: function (cb) { cb(thisFile) },
                      })
                    }(file))
                    return
                  }
                  if (entry && typeof entry.file === 'function') entries.push(entry)
                }(items[i]))
              }
            }

            if (!entries.length) {
              var plain = dataTransfer && dataTransfer.files ? dataTransfer.files : null
              if (plain && plain.length) {
                for (var j = 0; j < plain.length; j += 1) {
                  // 同上：`var one` 会被下一轮覆盖，必须用 IIFE 锁住
                  ;(function (thisFile) {
                    if (!thisFile) return
                    if (looksLikeFolder(thisFile)) {
                      refusedFolder = true
                      return
                    }
                    entries.push({ isFile: true, name: thisFile.name, file: function (cb) { cb(thisFile) } })
                  }(plain[j]))
                }
              }
            }

            var out = { files: [], dirs: [] }
            var folderCount = 0
            var chain = Promise.resolve()
            entries.forEach(function (entry) {
              chain = chain.then(function () {
                if (entry && entry.isDirectory) folderCount += 1
                return walkDroppedEntry(entry, '', out, 0)
              })
            })
            return chain.then(function () {
              return {
                files: out.files,
                dirs: out.dirs,
                folderCount: folderCount,
                refusedFolder: refusedFolder,
              }
            })
          }

          /**
           * ⚠️ 0.4.4 起 `collectDroppedFiles` 已经删掉了。
           *
           * 它原来的职责是「只挑文件、文件夹一律拒绝」，已经被 `collectDroppedTree`
           * 完全取代（后者会递归展开目录）。留着会让下一个人以为拖文件夹还是被拒的。
           */

          /**
           * 进度行的字段白名单。
           *
           * 0.6.2 第 2 条把这条行从「只有 percent」扩成「和传输记录一样的信息量」：
           *   · dir        'up' / 'down'            —— 决定文案方向（0.6.1 的 bug）
           *   · stage      'browser' / 'host'       —— 现在这段是谁在传
           *   · phase      宿主任务的 phase 原值     —— 直接映射成「校验哈希 / 创建任务 / 上传中」
           *   · doneBytes / totalBytes              —— 真实字节，不是估算
           *   · speed      字节/秒（滑动平均）        —— 用户要的「速度」
           *   · eta        剩余秒数（算不出来就是 0）
           *   · jobId      宿主任务 id               —— 轮询按它把真实进度灌回来
           *   · settled    是否已经报过终态（防止重复排消失定时器）
           *   · error      失败原因
           *   · sampleAt / sampleBytes               —— 算速率的采样点，不参与渲染
           *
           * ⚠️ updateUrlItem 必须把这里每一项都搬过去。0.6.1 就踩过「dir 没搬 →
           * 进度一更新文案退回上传」，这次字段更多，漏一个就又是一处「看着不真实」。
           */
          var URL_ITEM_FIELDS = [
            'id', 'name', 'percent', 'state', 'dir', 'kind', 'stage', 'phase',
            'doneBytes', 'totalBytes', 'speed', 'eta', 'jobId', 'settled', 'error',
            'sampleAt', 'sampleBytes',
            // 0.6.3：卡片上的「中止 / 删除」按钮状态
            'cancelRequested', 'canCancel', 'canCleanup', 'partialCount',
            // 0.6.7：删除残留时被跳过的原因说明（挂在那行上，不随 Banner 一闪而过）
            'cleanupNote',
          ]

          /**
           * 进度行唯一的提交口（0.6.2）。
           *
           * 为什么不再直接用 `setUrlItems(function (previous) { ... })`：
           *   · 轮询里的 syncUrlItemsWithJobs 要按「当前这批行」算下一批，
           *     而 interval 里的 setState updater 拿到的 previous 是**最新的**，
           *     两者一旦并行（用户刚点下载 + 轮询正好回来），结果会互相覆盖；
           *   · updater 里做副作用（排定时器）在严格模式下会重复执行。
           *
           * 所以统一成：ref 是唯一真相 → 算出 next → ref 和 state 一起写。
           * 所有改 urlItems 的地方都必须走这里（push / update / drop）。
           */
          function commitUrlItems(next) {
            var list = Array.isArray(next) ? next : []
            urlItemsRef.current = list
            setUrlItems(list)
          }

          function pushUrlItem(entry) {
            var previous = urlItemsRef.current || []
            var next = previous.concat([entry])
            commitUrlItems(next.length > URL_LINE_VISIBLE ? next.slice(next.length - URL_LINE_VISIBLE) : next)
          }

          function updateUrlItem(id, patch) {
            var previous = urlItemsRef.current || []
            var changed = false
            var next = previous.map(function (entry) {
              if (!entry || entry.id !== id) return entry
              changed = true
              var merged = {}
              for (var i = 0; i < URL_ITEM_FIELDS.length; i += 1) {
                var field = URL_ITEM_FIELDS[i]
                merged[field] = entry[field]
              }
              if (patch) {
                for (var key in patch) {
                  if (Object.prototype.hasOwnProperty.call(patch, key)) merged[key] = patch[key]
                }
              }
              return merged
            })
            if (changed) commitUrlItems(next)
          }

          /** 把这条进度行接到宿主任务上：之后进度 / 速度 / 结局全由轮询灌回来。 */
          /**
           * 把这条进度行接到宿主任务上：之后进度 / 速度 / 结局全由轮询灌回来。
           *
           * 🔴 这里必须**主动拉一次任务**，不能只等下一轮轮询。
           *
           * 踩过的时序（小文件下载必现）：`/download` 回来 → 绑定 jobId →
           * 可任务已经 done 了 → 轮询里 `hasRunningJob(list)` 为 false →
           * `stopTransferPolling()` 把表停了 → 这一行**永远等不到 sync**，
           * 卡片停在 0% 不动，用户以为卡死。
           *
           * 所以绑定的同时立刻 fetchTransfers 一次：要么当场把终态灌进来，
           * 要么在「还在跑」的情况下把轮询重新拉起来。
           */
          function bindUrlItemJob(lineId, jobId) {
            var id = jobId === null || jobId === undefined ? '' : String(jobId)
            if (!id) return
            /**
             * 0.6.4：先认领，再绑。认领必须发生在**任何** fetchTransfers 之前，
             * 否则 adoptOrphanJobs 会把它当成孤儿再补一行（0.6.3 的「两个相同进度」）。
             */
            claimJobId(id)
            /**
             * 第二道防线：同一个 jobId 只允许占一行。
             *
             * 万一还有别的路径把同一任务补成两行（比如接管和 bind 撞车），
             * 这里把**旧的那行**摘掉，只留当前这一行 —— 界面上永远看不到两个
             * 一模一样的进度条。
             */
            var previous = urlItemsRef.current || []
            var deduped = previous.filter(function (row) {
              if (!row || row.id === lineId) return true
              return String(row.jobId || '') !== id
            })
            if (deduped.length !== previous.length) commitUrlItems(deduped)
            updateUrlItem(lineId, {
              jobId: id,
              // 浏览器 → 宿主那段已经结束，现在轮到宿主往网盘传：采样点重新起算。
              stage: 'host',
              percent: 0,
              doneBytes: 0,
              totalBytes: 0,
              speed: 0,
              eta: 0,
              sampleAt: 0,
              sampleBytes: 0,
              state: 'running',
            })
            // 立刻问一次，别等下一轮（下一轮可能已经被 stopTransferPolling 关掉了）
            try {
              var kick = typeof fetchRef.current === 'function' ? fetchRef.current() : null
              if (kick && typeof kick.catch === 'function') {
                kick.catch(function (failure) {
                  logWarn('kick transfer poll after bind failed', failure)
                  return null
                })
              }
            } catch (failure) {
              logWarn('kick transfer poll after bind failed', failure)
            }
          }

          /**
           * 用宿主任务算这一行的真实进度（0.6.2 第 2 条的核心）。
           *
           * 为什么必须读任务而不是自己猜：下载是宿主在写盘、上传是宿主在分片 PUT，
           * 浏览器这两段都看不到字节流。任务里的 done / total 是**真实字节**，
           * 传输记录页显示的就是它 —— 右上角这张卡要和那一页说同一件事。
           *
           * 速率用「两次采样之间的字节差 / 时间差」，再做一次滑动平均（新值占 40%），
           * 免得 1 秒一次轮询带来的抖动让数字乱跳。采样点存在行上，不额外开表。
           */
          function jobPatchForUrlItem(entry, job, now) {
            var totalBytes = Math.max(0, Number(job.total) || 0)
            var doneBytes = Math.max(0, Number(job.done) || 0)
            var state = String(job.state || '')
            var settled = state === 'done' || state === 'error' ||
              state === 'cancelled' || state === 'canceled'
            var percent
            if (totalBytes > 0) {
              percent = Math.min(100, Math.max(0, (doneBytes / totalBytes) * 100))
            } else if (state === 'done') {
              percent = 100
            } else {
              // 还不知道总量（比如服务端还在打包）：不要假装 0%，交给不确定态动画。
              percent = Number(entry.percent) || 0
            }

            var lastAt = Number(entry.sampleAt) || 0
            var lastBytes = Number(entry.sampleBytes) || 0
            var speed = Math.max(0, Number(entry.speed) || 0)
            var sampleAt = lastAt
            var sampleBytes = lastBytes
            if (!settled) {
              if (lastAt > 0 && now > lastAt && doneBytes >= lastBytes) {
                var seconds = (now - lastAt) / 1000
                // 采样间隔太短（同一轮里被调两次）就不更新，避免除以 0 得到无穷大
                if (seconds >= 0.3) {
                  var instant = (doneBytes - lastBytes) / seconds
                  speed = speed > 0 ? speed * 0.6 + instant * 0.4 : instant
                  sampleAt = now
                  sampleBytes = doneBytes
                }
              } else {
                sampleAt = now
                sampleBytes = doneBytes
              }
            }

            var eta = 0
            if (!settled && speed > 0 && totalBytes > doneBytes) {
              eta = (totalBytes - doneBytes) / speed
            }

            var patch = {
              percent: percent,
              doneBytes: doneBytes,
              totalBytes: totalBytes,
              phase: String(job.phase || ''),
              /**
               * 宿主任务的 kind（upload / upload-folder / download / download-folder）。
               * 它是「这一行到底是上传还是下载」的**权威答案** —— 卡片标题和行文案
               * 万一丢了 dir，就靠它兜底，绝不会把下载说成上传（0.6.2 第 1 条）。
               */
              kind: String(job.kind || '').indexOf('download') === 0 ? 'download' : 'upload',
              speed: settled ? 0 : speed,
              eta: settled ? 0 : eta,
              sampleAt: sampleAt,
              sampleBytes: sampleBytes,
              /**
               * 0.6.3：宿主说「能不能中止 / 能不能删残留」。
               *
               * 🔴 三态，不是两态：`true` / `false` / **`undefined`（老宿主没这个字段）**。
               *
               * 踩过的坑：一开始写成 `canCancel: job.canCancel === true`，于是
               * 宿主没发这个字段时一律变 false → 卡片上的「中止」永远不出现。
               * 而客户端和宿主是分开更新的，用户很可能先用上新客户端、旧宿主。
               * 所以「不知道」必须当成「先给按钮」，点了宿主会说实话（cancelJob
               * 会回 cancelled:false + reason，界面如实提示）。
               */
              canCancel: typeof job.canCancel === 'boolean' ? job.canCancel : undefined,
              canCleanup: typeof job.canCleanup === 'boolean' ? job.canCleanup : undefined,
              partialCount: Number(job.partialCount) || 0,
            }
            if (state === 'done') {
              patch.percent = 100
              patch.state = 'done'
            } else if (state === 'error') {
              patch.state = 'error'
              patch.error = job.error ? String(job.error) : ''
            } else if (state === 'cancelled' || state === 'canceled') {
              patch.state = 'error'
              patch.error = t('lineCancelled')
            } else if (entry.state !== 'done') {
              patch.state = 'running'
            }
            return patch
          }

          /**
           * 轮询里调：把每条「挂着 jobId」的进度行按任务真实状态刷新一遍。
           *
           * 🔴 这里**故意不在 setUrlItems 的 updater 里做副作用**（排定时器、push 结果）。
           *
           * React 的 updater 是在渲染阶段跑的，而且严格模式下会跑两遍；在里面排定时器
           * 就等于给同一行排两个「消失」定时器。所以：
           *   1. 先拿 urlItemsRef.current（最近一次渲染提交后的真实行）纯函数算出新数组；
           *   2. 一次 setUrlItems(next) 提交；
           *   3. 再在外面按算出来的终态排定时器。
           */
          function syncUrlItemsWithJobs(list) {
            var previous = urlItemsRef.current || []
            if (!previous.length) return 0
            var now = Date.now()
            var finished = []
            var changed = false
            var next = previous.map(function (entry) {
              if (!entry || !entry.jobId) return entry
              var job = jobById(list, entry.jobId)
              if (!job) return entry
              var patch = jobPatchForUrlItem(entry, job, now)
              if ((patch.state === 'done' || patch.state === 'error') && !entry.settled) {
                patch.settled = true
                finished.push({ id: entry.id, state: patch.state })
              }
              changed = true
              var merged = {}
              for (var i = 0; i < URL_ITEM_FIELDS.length; i += 1) {
                var field = URL_ITEM_FIELDS[i]
                merged[field] = entry[field]
              }
              for (var key in patch) {
                if (Object.prototype.hasOwnProperty.call(patch, key)) merged[key] = patch[key]
              }
              return merged
            })
            if (!changed) return 0
            commitUrlItems(next)
            for (var k = 0; k < finished.length; k += 1) {
              /**
               * 🔴 0.6.3：有残留可删的行**不许自动消失**。
               *
               * 用户点了「中止」，宿主那边留下一个下到一半的 .part 文件；
               * 这张卡正是唯一能点「删除」清掉它的入口。要是 12 秒后自己消失了，
               * 那个半成品就永久躺在硬盘上，用户再也找不到入口。
               *
               * 所以：canCleanup=true 的行留着，等用户点「删除」；
               * 其余（传成功 / 失败但没残留）照旧自动消失。
               */
              var settledRow = null
              for (var m = 0; m < next.length; m += 1) {
                if (next[m] && next[m].id === finished[k].id) { settledRow = next[m]; break }
              }
              if (settledRow && settledRow.canCleanup === true) continue
              scheduleUrlItemDrop(
                finished[k].id,
                finished[k].state === 'error' ? URL_LINE_ERR_LINGER_MS : undefined,
              )
            }
            return finished.length
          }

          // ------------------------------------------------------ 多文件整批进度
          /**
           * 开一个上传批次（只在**一次传多个文件**时调用）。
           *
           * 为什么要它：多文件上传是一条串行链，宿主那边是「一个文件一个 job」，
           * 前一个 done 之后下一个才 running。底部传输条如果直接读 jobs，
           * 就会「0→100% → 又从 0 开始」，每换一个文件抖一次 —— 用户看到的
           * 就是「不停地显示每一个文件的进度」。
           *
           * 这里把整批文件记下来（只要 size），之后每个文件把 percent 写回自己那格，
           * 底部进度条就能算「整批已完成字节 / 整批总字节」，从头到尾只走一遍。
           */
          function beginUploadBatch(fileList) {
            var list = Array.isArray(fileList) ? fileList : []
            if (list.length <= 1) return -1
            var files = []
            var totalBytes = 0
            for (var i = 0; i < list.length; i += 1) {
              var size = Math.max(0, Number(list[i] && list[i].size) || 0)
              files.push({ size: size, percent: 0, state: 'pending' })
              totalBytes += size
            }
            uploadBatchRef.current = { files: files, totalBytes: totalBytes }
            /**
             * 🔴 0.5.3：**批次开始就是一轮传输的开始**，必须在这里记下起点。
             *
             * 踩过的坑（用户报「28/28 · 100% 一直卡着不消失」）：拖拽上传这条路
             * 从来没设过 `transBeganAtRef`，只有 startJob（右键下载 / 宿主上传）设。
             * 于是进度 effect 走到收尾分支时 `began === 0` → 直接 return，
             * **收尾链一次都没排过**，进度条永远停在最后一帧。
             *
             * 而且拖拽上传经常「传得太快」：第一次观察到批次时它就已经 settled 了，
             * 所以不能指望「先看到进行中、再看到结束」—— 起点必须由我们主动打。
             */
            if (transBeganAtRef.current === 0) transBeganAtRef.current = Date.now()
            transSettlingRef.current = false
            publishUploadBatch()
            return files.length
          }

          /** 把 ref 里的批次算成一个可渲染的快照（total / done / failed / percent）。 */
          function publishUploadBatch() {
            var batch = uploadBatchRef.current
            if (!batch || !batch.files.length) {
              setUploadBatch(null)
              return
            }
            var total = batch.files.length
            var done = 0
            var failed = 0
            var doneBytes = 0
            for (var i = 0; i < batch.files.length; i += 1) {
              var item = batch.files[i]
              if (item.state === 'done') {
                done += 1
                doneBytes += item.size
              } else if (item.state === 'error') {
                // 失败的也算「结束了」，否则整批永远到不了 100%
                failed += 1
                doneBytes += item.size
              } else {
                doneBytes += item.size * (Math.min(100, Math.max(0, Number(item.percent) || 0)) / 100)
              }
            }
            setUploadBatch({
              total: total,
              done: done,
              failed: failed,
              totalBytes: batch.totalBytes,
              doneBytes: doneBytes,
              settled: done + failed,
            })
          }

          /** 批次里第 index 个文件的进度（index < 0 表示这次没开批次，直接忽略）。 */
          function updateUploadBatchFile(index, patch) {
            var batch = uploadBatchRef.current
            if (!batch || index < 0 || index >= batch.files.length) return
            var item = batch.files[index]
            if (patch && patch.percent !== undefined) item.percent = patch.percent
            if (patch && patch.state !== undefined) item.state = patch.state
            publishUploadBatch()
          }

          /** 批次结束：保留快照（底部条要靠它走完成态），只是不再累加。 */
          function finishUploadBatch() {
            var batch = uploadBatchRef.current
            if (!batch) return
            // 还没报过结局的（比如被中途取消）统一按「已结束」收尾，别让进度卡住。
            for (var i = 0; i < batch.files.length; i += 1) {
              var item = batch.files[i]
              if (item.state === 'pending' || item.state === 'uploading') item.state = 'done'
            }
            publishUploadBatch()
          }

          function clearUploadBatch() {
            uploadBatchRef.current = null
            setUploadBatch(null)
          }

          /**
           * 进度行别当场消失：留几秒让用户看到「完成 / 失败」。
           *
           * ms 可省：成功用 URL_LINE_LINGER_MS，失败由调用方给 URL_LINE_ERR_LINGER_MS
           * （原因要让人读得完，见那个常量的注释）。
           */
          function scheduleUrlItemDrop(id, ms) {
            var wait = Number(ms)
            if (!isFinite(wait) || wait <= 0) wait = URL_LINE_LINGER_MS
            try {
              var timer = setTimeout(function () {
                var previous = urlItemsRef.current || []
                var next = previous.filter(function (entry) { return !entry || entry.id !== id })
                if (next.length !== previous.length) commitUrlItems(next)
                // 这一行的速率采样点也一起清掉，别让它无限长
                if (urlItemsSampleRef.current) delete urlItemsSampleRef.current[id]
                if (urlAbortRef.current) delete urlAbortRef.current[id]
              }, wait)
              urlTimersRef.current.push(timer)
            } catch (failure) {
              logWarn('schedule url line removal failed', failure)
            }
          }

          function clearUrlTimers() {
            var timers = urlTimersRef.current || []
            for (var i = 0; i < timers.length; i += 1) {
              try {
                clearTimeout(timers[i])
              } catch (failure) {
                logWarn('clear url line timer failed', failure)
              }
            }
            urlTimersRef.current = []
          }

          /**
           * 一个文件的拖拽上传：进度行 + XHR（上行进度只有 XHR 给得了）。
           * 失败走文件区那条错误 banner，任务本身的成败仍然看传输面板。
           *
           * dir（可选）= 它在被拖进来的那棵目录树里的相对路径（空 = 当前目录）。
           * 拖文件夹上传时会用到，普通文件上传不传。
           *
           * batchIndex（可选）= 它在这次多文件批次里的下标。给了就同步更新批次进度，
           * 底部那条传输条读的是批次而不是逐个 host job（见 beginUploadBatch 注释）。
           *
           * 🔴 0.6.2 第 2 条：上传其实有**两段**，以前被混成一段。
           *
           *   stage='browser'  XHR 把字节从浏览器送进宿主 —— 只有这一段浏览器量得到，
           *                    用 xhr.upload.onprogress 的真实 loaded/total 报进度和速率；
           *   stage='host'     宿主把临时文件分片 PUT 到 139 —— 这一段只有 /transfers 量得到，
           *                    所以 upload-body 一回 jobId 就把这条行挂上去（bindUrlItemJob），
           *                    之后由轮询按任务的 done/total 灌真实进度。
           *
           * 以前 /upload-body 一返回就写「100% · 已上传」，可那只是「字节进宿主了」——
           * 用户在大文件上看到的就是「秒到 100%，然后卡着不动」，正是第 1、2 条要修的东西。
           */
          function uploadDroppedFile(file, targetParentId, dir, batchIndex) {
            var id = nextUrlLineId()
            var inBatch = typeof batchIndex === 'number' && batchIndex >= 0
            var name = file && file.name ? String(file.name) : 'upload.bin'
            var relDir = typeof dir === 'string' ? dir : ''
            var label = relDir ? relDir + '/' + name : name
            var fileSize = Math.max(0, Number(file && file.size) || 0)
            pushUrlItem({
              id: id,
              name: label,
              percent: 0,
              state: 'running',
              dir: 'up',
              stage: 'browser',
              phase: '',
              doneBytes: 0,
              totalBytes: fileSize,
              // 浏览器这一段自己有字节流，采样从第一帧开始
              sampleAt: Date.now(),
              sampleBytes: 0,
            })
            setJobBusy('drop')
            if (inBatch) updateUploadBatchFile(batchIndex, { state: 'uploading' })
            // 文件要落到自己在远端的那一层目录里，不是一个都堆在当前目录
            var parentPromise = relDir && typeof api.mkdirPath === 'function'
              ? api.mkdirPath(targetParentId, relDir).then(function (doc) {
                  var id2 = doc && doc.fileId !== undefined && doc.fileId !== null ? doc.fileId : null
                  if (id2 === null) throw new Error('mkdir-path 没有返回 fileId')
                  return id2
                })
              : Promise.resolve(targetParentId)
            return parentPromise
              .then(function (remoteParent) {
                return api.uploadBody(file, remoteParent, function (percent, loaded, total) {
                  /**
                   * 「浏览器 → 宿主」这一段：真实字节 + 真实速率。
                   *
                   * 这里自己算速率（和 jobPatchForUrlItem 同一套滑动平均），
                   * 因为这一段没有宿主任务可读。
                   */
                  var done = Math.max(0, Number(loaded) || 0)
                  var whole = Math.max(0, Number(total) || 0) || fileSize
                  var now = Date.now()
                  var last = urlItemsSampleRef.current[id]
                  var speed = 0
                  if (last && now > last.at && done >= last.bytes) {
                    var seconds = (now - last.at) / 1000
                    if (seconds >= 0.2) {
                      speed = (done - last.bytes) / seconds
                      urlItemsSampleRef.current[id] = { at: now, bytes: done }
                    } else {
                      speed = last.speed || 0
                    }
                  } else {
                    urlItemsSampleRef.current[id] = { at: now, bytes: done }
                  }
                  if (!urlItemsSampleRef.current[id]) urlItemsSampleRef.current[id] = { at: now, bytes: done }
                  urlItemsSampleRef.current[id].speed = speed
                  updateUrlItem(id, {
                    percent: percent,
                    doneBytes: done,
                    totalBytes: whole,
                    speed: speed,
                    eta: speed > 0 && whole > done ? (whole - done) / speed : 0,
                    stage: 'browser',
                    state: 'running',
                  })
                  if (inBatch) updateUploadBatchFile(batchIndex, { percent: percent })
                }, currentDirPath(), function (abort) {
                  /**
                   * 0.6.3：这一段还没有 jobId，所以「中止」只能直接 abort 这一发 XHR。
                   * 句柄按进度行 id 存，cancelUrlItem 拿它用。
                   */
                  if (abort) urlAbortRef.current[id] = abort
                })
              })
              .then(function (doc) {
                setJobBusy('')
                delete urlItemsSampleRef.current[id]
                delete urlAbortRef.current[id]
                if (inBatch) updateUploadBatchFile(batchIndex, { percent: 100, state: 'done' })
                /**
                 * 🔴 关键：把 Host 返回的 jobId 记进「我要盯的上传任务」。
                 *
                 * /upload-body 传完字节后只回 { jobId } —— 真正的落盘在那之后才完成。
                 * 不记下来的话，轮询里就认不出「这条是我起的、它刚刚完成了」，
                 * 于是永远不会 reload()，用户要等很久或者手动刷新才看到文件。
                 */
                if (doc && doc.jobId) {
                  watchUploadJob(doc.jobId)
                  // 0.6.2：字节已经进了宿主，第二段（宿主 → 139）交给轮询报进度。
                  bindUrlItemJob(id, doc.jobId)
                  showNotice(t('lineBrowserUpDone', { name: label }), NOTICE_LINGER_MS)
                } else {
                  // 没有 jobId 就没法跟踪真实结局，只能按「这一行结束了」收尾
                  updateUrlItem(id, { percent: 100, state: 'done' })
                  scheduleUrlItemDrop(id)
                }
                return refreshAfterUpload()
              })
              .catch(function (failure) {
                setJobBusy('')
                delete urlItemsSampleRef.current[id]
                delete urlAbortRef.current[id]
                updateUrlItem(id, { state: 'error', error: messageOf(failure) })
                if (inBatch) updateUploadBatchFile(batchIndex, { state: 'error' })
                setListError(t('urlUploadFailed', { detail: messageOf(failure) }))
                scheduleUrlItemDrop(id, URL_LINE_ERR_LINGER_MS)
                logWarn('drop upload failed', failure)
                return null
              })
          }

          /**
           * 拖拽投放。HTML 默认不允许 drop：onDragOver/onDrop 都必须 preventDefault，
           * 否则浏览器只会「打开」那个文件，永远到不了这里。
           *
           * ⚠️ 还要 stopPropagation：DSH 的会话输入框也监听拖放，
           * 不拦住的话文件会同时被它接走（一边上传、一边在会话里生成附件）。
           * 注意**不要**用 stopImmediatePropagation —— 那是「同一元素上的其他监听也别跑」，
           * 在某些实现里会连自己的后续处理一起掐掉。stopPropagation 足够：
           * 事件已经到达我们的目标节点，阻止它继续往外冒就行。
           */
          function stopDragEvent(event) {
            if (!event) return
            if (typeof event.preventDefault === 'function') event.preventDefault()
            if (typeof event.stopPropagation === 'function') event.stopPropagation()
          }

          /**
           * 拖进来的东西按顺序一个一个传（不并发，进度条也看得清）。
           *
           * 🔴 0.4.1：**第一件事必须是拦事件**。
           *
           * DSH 自己在 `document` 上注册了 dragenter / dragover / dragleave / drop
           * （见 dsh-client-ui-attachment 的 registerFileDrop），用来把拖进来的文件
           * 变成对话附件。只 preventDefault 是不够的 —— 那只是不让浏览器去做默认动作
           * （比如导航到那个文件），事件**照样会往 document 冒泡**。
           *
           * 所以之前的表现是：文件既被插件上传了，又出现在对话的附件里。
           * 用 stopPropagation 在插件这一层就把事件掐断，document 上的监听器就收不到了。
           *
           * ⚠️ 只在插件自己的拖放区里拦。插件面板之外、在会话输入框上拖文件，
           * 仍然应该正常变成对话附件 —— 那是 DSH 本来的行为，不能被插件抢掉。
           *
           * 🔴 0.4.4（第 1 条）：文件夹也能拖了。
           * 走 collectDroppedTree 递归展开目录，先按「父先子后」把远端目录建出来
           * （复用 /mkdir-path，同名会复用而不是再建一个），再把每个文件传进它自己那一层。
           */
          function handleDrop(event) {
            stopDragEvent(event)
            resetDragState()
            var dataTransfer = event && event.dataTransfer ? event.dataTransfer : null
            // 目标目录必须在「开始异步展开」之前钉死：展开目录可能要几百毫秒，
            // 期间用户可能已经点进别的目录了。
            var targetParentId = parentId
            var targetPath = currentDirPath()
            setDropNote('')
            setListError('')
            return collectDroppedTree(dataTransfer)
              .then(function (picked) {
                if (!picked.files.length) {
                  // 有目录但里面一个文件都没有 / 完全读不到：说清楚，别静默失败
                  if (picked.folderCount > 0) {
                    setDropNote(t('listDropFolderEmpty'))
                  } else if (picked.refusedFolder) {
                    setDropNote(t('listDropFolder'))
                  }
                  return null
                }
                var first = picked.files[0].dir ? picked.files[0].dir + '/' + picked.files[0].file.name : picked.files[0].file.name
                showNotice(t('uploadStarted', { name: picked.files.length > 1
                  ? first + ' 等 ' + picked.files.length + ' 个文件'
                  : first }), 0)
                if (picked.folderCount > 0) {
                  setDropNote(t('listDropFolderQueued', {
                    count: picked.files.length,
                    path: targetPath,
                  }))
                }
                /**
                 * 先把远端目录按「父先子后」建好，再传文件。
                 *
                 * 为什么不干脆每个文件传之前各自 mkdirPath：
                 *   · 那样建目录的顺序取决于「文件遍历顺序」，可能出现
                 *     「先建 照片/2024、再建 照片」这种倒挂；
                 *   · 同一个目录会被问很多次（/mkdir-path 每次都要列一遍同名检查）；
                 *   · 失败时报错定位也更清楚。
                 *
                 * 先把整棵目录树建完，每个文件就只需要「传到哪个 id」这一个事实。
                 */
                var dirs = picked.dirs.slice().sort(function (a, b) {
                  var depthA = a ? a.split('/').length : 0
                  var depthB = b ? b.split('/').length : 0
                  if (depthA !== depthB) return depthA - depthB
                  return a < b ? -1 : (a > b ? 1 : 0)
                })
                return createRemoteFolderTree(targetParentId, dirs)
                  .then(function (dirIds) {
                    /**
                     * 多文件 → 开一个批次，底部进度条从头到尾只走一遍（0.5.2）。
                     * 单个文件不开批次（那就没必要，直接看它自己的进度）。
                     */
                    var batchSize = beginUploadBatch(picked.files.map(function (entry) { return entry.file }))
                    var chain = Promise.resolve()
                    picked.files.forEach(function (entry, index) {
                      var parent = dirIds[entry.dir] === undefined ? targetParentId : dirIds[entry.dir]
                      chain = chain.then(function () {
                        // 目录已经建好了，这里不再逐文件重复建（dir 传 ''）
                        return uploadDroppedFile(entry.file, parent, '', index < batchSize ? index : -1)
                      })
                    })
                    return chain
                      .then(function () {
                        return null
                      })
                      /**
                       * 🔴 0.5.3：批次收尾放进 finally。
                       *
                       * 以前是 `chain.then(finishUploadBatch)` —— 中间任何一个文件
                       * 抛出去（比如建目录失败）收尾就不会跑，批次永远停在
                       * 「进行中」，底部进度条也就永远卡着不消失。
                       */
                      .finally(function () {
                        finishUploadBatch()
                        // 「正在上传文件夹里的 N 个文件…」这条横幅只在排队/上传期间有效，
                        // 批次结束（完成/失败/被中止）后必须清掉，否则它会一直挂着，
                        // 用户删掉这次上传后还看到「正在上传…」，以为没停下来。
                        setDropNote('')
                      })
                  })
              })
              .catch(function (failure) {
                setListError(t('urlUploadFailed', { detail: messageOf(failure) }))
                setDropNote('')
                logWarn('drop collect failed', failure)
                return null
              })
          }

          function onDragEnter(event) {
            stopDragEvent(event)
            dragDepthRef.current += 1
            setDragOver(true)
          }

          // HTML 默认不让 drop：不 preventDefault 就永远收不到。
          function onDragOver(event) {
            stopDragEvent(event)
            if (event && event.dataTransfer) {
              try {
                event.dataTransfer.dropEffect = 'copy'
              } catch (failure) {
                logWarn('set dropEffect failed', failure)
              }
            }
            if (!dragOver) setDragOver(true)
          }

          function onDragLeave(event) {
            stopDragEvent(event)
            dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
            if (dragDepthRef.current === 0) setDragOver(false)
          }

          // ------------------------------------------------------ 右键菜单
          /**
           * 在光标处开菜单；item 为空 = 列表空白处那一套。
           *
           * 🔴 0.4.4（第 5 条）：右键要尊重当前的选择。
           *
           * 资源管理器的约定：右键点在**已选中的某一项**上 → 菜单针对整个选择；
           * 右键点在**没选中的项**上 → 先把它变成唯一选中，再针对它。
           * 不这么做的话，「多选之后右键」会把选择丢掉，只对那一行生效。
           */
          function openMenu(event, item) {
            if (event) {
              if (typeof event.preventDefault === 'function') event.preventDefault()
              if (typeof event.stopPropagation === 'function') event.stopPropagation()
            }
            var x = event ? Number(event.clientX) || 0 : 0
            var y = event ? Number(event.clientY) || 0 : 0
            // 键盘呼出（Shift+F10 / 菜单键）没有坐标：退到这一行的左下角。
            if (event && x === 0 && y === 0 && event.currentTarget &&
                typeof event.currentTarget.getBoundingClientRect === 'function') {
              var rect = event.currentTarget.getBoundingClientRect()
              x = Math.round(Number(rect.left) || 0) + 12
              y = Math.round(Number(rect.bottom) || 0)
            }

            // 右键落在未选中的行上：先切选择，菜单里就是「这一行」
            if (item && item.id && !isSelected(item.id)) {
              setSelectedIds([item.id])
              selectAnchorRef.current = item.id
            }

            // 这一行属于多选集合，而且选了不止一项 → 菜单进入「多选模式」
            var multi = item && item.id && isSelected(item.id) && selectedIds.length > 1
            setMenu({
              x: x,
              y: y,
              item: item || null,
              placed: false,
              count: multi ? selectedIds.length : 0,
            })
          }

          function closeMenu() {
            setMenu(null)
          }

          function menuItem(key, label, run, extraClass) {
            // 用 onMouseDown 而不是 onClick：
            // 菜单外面的「点别处就关」监听挂在 document 的 mousedown 捕获阶段。
            // 如果只监听 click，按下鼠标的那一刻菜单就被卸载了，click 永远到不了按钮 ——
            // 表现就是「点菜单项完全没反应」。面板里的按钮没有这个机制，所以一直正常。
            var fired = false
            function trigger(event) {
              if (event && typeof event.preventDefault === 'function') event.preventDefault()
              if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
              if (fired) return
              fired = true
              closeMenu()
              try {
                run()
              } catch (failure) {
                logWarn('menu item failed', failure)
              }
            }
            return h('button', {
              key: key,
              type: 'button',
              role: 'menuitem',
              className: 'mc-menuItem' + (extraClass ? ' ' + extraClass : ''),
              onMouseDown: trigger,
              // 键盘可达：回车/空格走 click，但 mousedown 已经处理过就不重复触发。
              onClick: function (event) {
                if (fired) return
                trigger(event)
              },
              onKeyDown: function (event) {
                if (event && (event.key === 'Enter' || event.key === ' ')) trigger(event)
              },
            }, label)
          }

          /**
           * 菜单上的两个上传入口：目标在点下去这一刻定下来（文件行/空白处 = 此刻打开的这个目录）。
           * 之后用户翻目录也不改。
           *
           * ⚠️ 0.3.5 起**没有**「拖动上传」这一项了 —— 拖拽不再是「打开一个面板」，
           * 而是直接把文件松手放到右侧文件区里（见 renderExMain 的投放层）。
           */
          function pushUploadItems(items, item) {
            // 上传目标永远是「当前打开的这个目录」，与右键在哪一行无关。
            // 注意：这里必须调 pickFiles / pickFolder（浏览器的原生 <input type="file">），
            // 不能再调已经删掉的 runPick —— 那会抛 ReferenceError，
            // 在 React 事件处理器里抛出来就是「点了完全没反应」。
            items.push(menuItem('upload-file', t('menuUploadFile'), function () {
              pickFiles(parentId)
            }))
            items.push(menuItem('upload-folder', t('menuUploadFolder'), function () {
              pickFolder(parentId)
            }))
          }

          function renderMenu() {
            if (!menu) return null
            var items = []
            /**
             * 多选模式（0.4.4 第 5 条）：右键点在「选中集合里的某一行」且集合大于 1。
             *
             * 这时菜单只留「删除选中的 N 项 / 转移选中的 N 项」，以及一条
             * 「取消选择」；单行专属的操作（下载直链、重命名、复制单条路径）
             * 在多选下没有意义，直接不出现 —— 免得用户以为只对一个生效。
             */
            var multiCount = Number(menu.count) || 0
            if (menu.item && multiCount > 1) {
              items.push(menuItem('multi-move', t('menuMultiMove', { count: multiCount }), function () {
                moveSelected()
              }))
              items.push(menuItem(
                'multi-remove',
                t('menuMultiRemove', { count: multiCount }),
                function () { removeSelected() },
                'mc-menuItemDanger',
              ))
              items.push(h('hr', { key: 'menu-sep-multi', className: 'mc-menuSep' }))
              items.push(menuItem('multi-clear', t('clearSelection'), function () { clearSelection() }))
            } else if (menu.item) {
              var item = menu.item
              /**
               * 复制中的占位行（0.6.1 问题 1）：菜单里**一个操作项都不给**。
               *
               * 它的 id 还不是服务端副本的 id —— 0.6.0 那版甚至就是源文件 id，
               * 点「删除」会删到原文件。所以这里只留一句说明，等复制完再说。
               */
              if (item.pending || isPendingRowId(item.id)) {
                items.push(h('div', { key: 'menu-pending', className: 'mc-menuNote' }, t('copyPendingBlocked')))
                return h('div', {
                  className: 'mc-menu',
                  role: 'menu',
                  ref: menuRef,
                  style: {
                    left: menu.x + 'px',
                    top: menu.y + 'px',
                    visibility: menu.placed ? 'visible' : 'hidden',
                  },
                  onContextMenu: function (event) {
                    if (event && typeof event.preventDefault === 'function') event.preventDefault()
                  },
                },
                  h('div', { key: 'menu-head', className: 'mc-menuHead', title: item.name },
                    (item.type === 'folder' ? '📁 ' : '📄 ') + item.name),
                  items
                )
              }
              if (item.type === 'folder') {
                // 文件夹右键（0.4.0）：加回「下载整个文件夹」——
                // 以前这个功能只存在于代码里，菜单里根本没有入口，用户点不到。
                items.push(menuItem('download-folder', t('menuDownloadFolder'), function () {
                  downloadFolder(item)
                }))
                items.push(h('hr', { key: 'menu-sep-folder', className: 'mc-menuSep' }))
                // 进入文件夹靠点名字/双击，增删改移走其他入口。
                items.push(menuItem('copy-path', t('menuCopyPath'), function () { copyItemPath(item) }))
                items.push(menuItem('move', t('menuMove'), function () { openMovePicker(item) }))
                items.push(menuItem('rename', t('menuRename'), function () { renameEntry(item) }))
                items.push(menuItem('remove', t('menuRemove'), function () { removeEntry(item) }, 'mc-menuItemDanger'))
              } else {
                items.push(menuItem('link', t('menuDownloadLink'), function () { openLink(item) }))
                // 0.6.2 第 3 条：拿到直链直接写进剪贴板，不弹新窗口
                items.push(menuItem('copy-link', t('menuCopyLink'), function () { copyLink(item) }))
                items.push(menuItem('download', t('menuDownloadLocal'), function () { downloadFile(item) }))
                items.push(h('hr', { key: 'menu-sep-upload', className: 'mc-menuSep' }))
                pushUploadItems(items, item)
                items.push(h('hr', { key: 'menu-sep', className: 'mc-menuSep' }))
                items.push(menuItem('move', t('menuMove'), function () { openMovePicker(item) }))
                items.push(menuItem('copy-path', t('menuCopyPath'), function () { copyItemPath(item) }))
                items.push(menuItem('rename', t('menuRename'), function () { renameEntry(item) }))
                items.push(menuItem('remove', t('menuRemove'), function () { removeEntry(item) }, 'mc-menuItemDanger'))
              }
            } else {
              items.push(menuItem('new-folder', t('menuNewFolder'), function () {
                setFolderOpen(true)
                setFolderName('')
              }))
              items.push(menuItem('refresh', t('menuRefresh'), function () { reload() }))
              items.push(menuItem('copy-dir-path', t('menuCopyPath'), function () { copyItemPath(null) }))
              if (multiSelectionActive()) {
                // 空白处右键也能对现有多选批量操作，和资源管理器一致。
                // （普通模式下只点了一行不算多选，这里不给入口 —— 见 multiSelectionActive）
                items.push(h('hr', { key: 'menu-sep-blank-multi', className: 'mc-menuSep' }))
                items.push(menuItem('multi-move', t('menuMultiMove', { count: selectedIds.length }), function () {
                  moveSelected()
                }))
                items.push(menuItem(
                  'multi-remove',
                  t('menuMultiRemove', { count: selectedIds.length }),
                  function () { removeSelected() },
                  'mc-menuItemDanger',
                ))
                items.push(menuItem('multi-clear', t('clearSelection'), function () { clearSelection() }))
              }
              items.push(h('hr', { key: 'menu-sep-upload', className: 'mc-menuSep' }))
              pushUploadItems(items, null)
            }
            return h('div', {
              className: 'mc-menu',
              role: 'menu',
              ref: menuRef,
              style: {
                left: menu.x + 'px',
                top: menu.y + 'px',
                visibility: menu.placed ? 'visible' : 'hidden',
              },
              onContextMenu: function (event) {
                if (event && typeof event.preventDefault === 'function') event.preventDefault()
              },
            },
              menu.item ? h('div', {
                key: 'menu-head',
                className: 'mc-menuHead',
                title: menu.item.name,
              }, multiCount > 1
                ? (t('selectedCount', { count: multiCount }) + '（' + menu.item.name + '）')
                : ((menu.item.type === 'folder' ? '📁 ' : '📄 ') + menu.item.name)) : null,
              items
            )
          }

          // ------------------------------------------------------ 授权卡
          /** 标签栏：账号密码 / 手动授权。当前那个有下划线 + 加粗。 */
          function renderAuthTabs() {
            function tab(key, id, label) {
              var active = authTab === id
              return h('button', {
                key: key,
                type: 'button',
                role: 'tab',
                'aria-selected': active ? 'true' : 'false',
                className: 'mc-tab' + (active ? ' mc-tabActive' : ''),
                onClick: function () {
                  if (authTab === id) return
                  setAuthTab(id)
                  // 切标签时把另一边的提示清掉，免得旧错误挂在新表单上。
                  setLoginError('')
                  setLoginNotice('')
                  setAuthError('')
                  setAuthNotice('')
                },
              }, label)
            }
            return h('div', { className: 'mc-tabs', role: 'tablist' },
              tab('tab-scan', 'scan', t('tabScan')),
              tab('tab-login', 'login', t('tabLogin'))
            )
          }

          /**
           * 扫码登录面板（0.6.0 重做）。
           *
           * 🔴 用户要求：「点开始扫码登录就在那个授权页面多一个二维码，不是再弹出浏览器扫码」。
           *
           * 流程：点「生成二维码」→ 宿主自己按网页版协议开一个二维码会话
           * （不拉浏览器、不监听端口）→ 这里轮询 /scan/status 拿到 PNG（data URL）
           * 直接画在授权卡里 → 手机扫码确认后宿主保存凭据 → 这里刷新整页。
           *
           * 二维码的有效期 / 剩余秒数都来自宿主（snapshotScan 的 expiresAt），
           * 前端只负责显示，不自己猜。
           */
          function renderScanForm() {
            var st = scanState || {}
            var waiting = st.state === 'waiting'
            var starting = st.state === 'starting'
            var qrData = typeof st.qrDataUrl === 'string' ? st.qrDataUrl : ''
            var phaseText = ''
            if (starting) phaseText = t('scanLaunching')
            else if (waiting) phaseText = st.message || t('scanWaiting')
            else if (st.state === 'done') phaseText = t('scanDone')
            else if (st.state === 'expired') phaseText = t('scanExpiredHint')
            else if (st.state === 'cancelled') phaseText = t('scanCancelled')
            else if (st.state === 'error') phaseText = st.message || t('scanFailed')

            var expiresAt = Number(st.expiresAt) || 0
            var leftSeconds = expiresAt > 0 ? Math.max(0, Math.round((expiresAt - Date.now()) / 1000)) : 0

            // ① 二维码本体：有图就画图，没图就明说「生成失败」，别留一个空框
            var qrBlock = null
            if (waiting && qrData) {
              qrBlock = h('div', { className: 'mc-qrBox' },
                h('img', {
                  className: 'mc-qrImg',
                  src: qrData,
                  alt: t('scanQrAlt'),
                  width: 180,
                  height: 180,
                }),
                h('div', { className: 'mc-qrHint' }, phaseText),
                expiresAt > 0
                  ? h('div', { className: 'mc-qrMeta' }, t('scanExpiresIn', { seconds: leftSeconds }))
                  : null,
                h('p', { className: 'mc-hint mc-qrTip' }, t('scanBrowserHint')),
                h('div', { className: 'mc-cardActions' },
                  h('button', { type: 'button', className: 'mc-btn mc-btnSmall', onClick: cancelScan }, t('cancel'))
                )
              )
            } else if (waiting && !qrData) {
              qrBlock = h('div', { className: 'mc-banner mc-bannerErr' }, t('scanNoImage'))
            }

            return h('div', { className: 'mc-tabPanel', key: 'scanForm', role: 'tabpanel' },
              h('p', { className: 'mc-hint' }, t('scanIntro')),

              starting
                ? h('div', { className: 'mc-scanBox' },
                  h('div', { className: 'mc-scanSpinner' }, '⟳'),
                  h('div', { className: 'mc-scanText' }, phaseText)
                )
                : null,

              qrBlock,

              // ② 没在等扫码时才给「生成 / 重新生成」按钮
              !starting && !waiting
                ? h('div', { className: 'mc-cardActions' },
                  h('button', {
                    type: 'button',
                    className: 'mc-btn mc-btnPrimary',
                    onClick: beginScan,
                  }, st.state === 'error' || st.state === 'cancelled' || st.state === 'expired'
                    ? t('scanRetry')
                    : t('scanStart'))
                )
                : null,

              st.state === 'expired'
                ? h('div', { className: 'mc-banner mc-bannerErr' }, t('scanExpiredHint'))
                : null,
              st.state === 'done' ? h('div', { className: 'mc-banner mc-bannerOk' }, t('scanDoneHint')) : null,
              st.state === 'error' ? h('div', { className: 'mc-banner mc-bannerErr' }, st.message || t('scanFailed')) : null,
              loginError ? h('div', { className: 'mc-banner mc-bannerErr' }, loginError) : null,

              h('p', { className: 'mc-securityNote' }, t('scanSecurityNote'))
            )
          }

          /** 账号密码登录表单。 */
          function renderLoginForm() {
            return h('div', { className: 'mc-tabPanel', key: 'loginForm', role: 'tabpanel' },
              h('div', { className: 'mc-field' },
                h('label', { className: 'mc-label' }, t('loginAccount')),
                h('input', {
                  className: 'mc-input',
                  type: 'text',
                  name: 'mc-login-account',
                  autoComplete: 'username',
                  spellCheck: false,
                  value: loginAccount,
                  placeholder: t('loginAccountPlaceholder'),
                  onChange: function (event) { setLoginAccount(event.target.value) },
                  onKeyDown: onEnterKey(submitLogin),
                })
              ),
              h('div', { className: 'mc-field' },
                h('label', { className: 'mc-label' }, t('loginPassword')),
                h('div', { className: 'mc-pwWrap' },
                  h('input', {
                    className: 'mc-input',
                    // 👁 只切 type，值不动。
                    type: showPassword ? 'text' : 'password',
                    name: 'mc-login-password',
                    autoComplete: 'current-password',
                    spellCheck: false,
                    value: loginPassword,
                    placeholder: t('loginPasswordPlaceholder'),
                    onChange: function (event) { setLoginPassword(event.target.value) },
                    onKeyDown: onEnterKey(submitLogin),
                  }),
                  h('button', {
                    key: 'pw-toggle',
                    type: 'button',
                    className: 'mc-pwToggle',
                    title: showPassword ? t('hidePassword') : t('showPassword'),
                    'aria-label': showPassword ? t('hidePassword') : t('showPassword'),
                    'aria-pressed': showPassword ? 'true' : 'false',
                    onClick: function () { setShowPassword(function (previous) { return !previous }) },
                  }, showPassword ? '🙈' : '👁')
                )
              ),
              h('label', { className: 'mc-checkRow' },
                h('input', {
                  type: 'checkbox',
                  checked: rememberPassword === true,
                  onChange: function (event) { setRememberPassword(event.target.checked === true) },
                }),
                h('span', { className: 'mc-checkText' }, t('rememberPassword'))
              ),
              h('p', { className: 'mc-formNote' }, t('rememberPasswordHint')),
              savedHint ? h('div', { className: 'mc-banner mc-bannerOk' }, savedHint) : null,
              loginError ? h('div', { className: 'mc-banner mc-bannerErr' }, loginError) : null,
              loginNotice ? h('div', { className: 'mc-banner mc-bannerOk' }, loginNotice) : null,
              h('div', { className: 'mc-submitRow' },
                h('button', {
                  className: 'mc-btn mc-btnPrimary mc-submit',
                  type: 'button',
                  disabled: loginBusy,
                  onClick: submitLogin,
                }, loginBusy ? t('loginBusy') : t('loginSubmit'))
              ),
              h('p', { className: 'mc-formNote' }, t('loginSecurityNote')),
              /**
               * 0.6.5 问题 4：凭据存储方式如实告知。
               *
               * 非 Windows 上宿主回 `credentialStorage.warning`（"没有系统凭据库，
               * 凭据由本机密钥加密"），这里直接展示 —— 安全提示不能只在文档里。
               */
              status && status.credentialStorage && status.credentialStorage.warning
                ? h('p', { className: 'mc-formNote' },
                    t('credentialStorageWarning', { detail: status.credentialStorage.warning }))
                : null
            )
          }

          
          function renderAuthCard() {
            return h('section', { className: 'mc-card', key: 'auth' },
              h('h2', { className: 'mc-cardTitle' }, t('loginTitle')),
              renderAuthTabs(),
              authTab === 'scan' ? renderScanForm() : renderLoginForm()
            )
          }

          // ------------------------------------------------------ 状态卡
function renderExpires() {
            var expiresAt = status ? status.expiresAt : null
            if (!expiresAt) return '—'
            var text = formatDateTime(expiresAt)
            if (Number(expiresAt) < Date.now()) return t('expired') + ' · ' + text
            return text
          }

          /**
           * 账号行：只显示脱敏手机号（Host 侧已裁成「后 4 位」）。
           * ⚠️ 绝不渲染 status.account —— 那是完整手机号。
           */
// ------------------------------------------------------ 文件浏览
          // ================================================================
          // 0.3.0 资源管理器渲染
          // ================================================================

          /**
           * 顶部两行（0.6.0 第 6 / 7 条布局）。
           *
           * 用户要的最终形态（照 Windows 资源管理器）：
           *
           *   ① 账号行：`手机号 · 有效期 · 下载到 <路径>`
           *      —— 「下载到」从原来的第二行挪到**有效期右侧**；
           *   ② 命令栏（两条横线之间）：新建 | 剪切 | 复制 | 粘贴 | 重命名 | 分享 | 删除
           *      ‖ 授权 退出 传输记录 刷新
           *   ③ 地址栏：`[←][→][↑][↻]  [ 面包屑 ]  [ 搜索 ]`
           *
           * 容量条不再在这里 —— 用户要求挪到**最下面**（见 renderExQuota）。
           */
          function renderExTop() {
            // ---- ① 账号行 ----
            var accountBlock = h('div', { className: 'mc-exAcctRow' },
              // mc-exAcct 这个类名保留：账号行的语义就是「号码 + 有效期」，
              // 0.4.x 起的样式和测试都按它找这一行。0.6.0 只是把它改成
              // 「可收缩、不换行」，好让右边的「下载到」一直在同一行。
              h('div', { className: 'mc-exAcct' },
                h('span', { className: 'mc-exAcctName', title: accountMasked || '' },
                  hasAccount ? accountMasked : t('notAuthorized')
                ),
                hasAccount
                  ? h('span', { className: 'mc-exExpiry' },
                      h('span', {}, t('expiresShort')),
                      h('span', { className: expiresSoon() ? 'mc-exExpiryWarn' : '' }, renderExpires())
                    )
                  : null,
                /**
                 * 🔴 第二轮 第 5 条：「退出按钮放到有效日期后面」。
                 *
                 * 上一版它在命令栏最右边，用户觉得和「账号」离得太远 ——
                 * 退出登录本来就是账号操作，紧挨着账号/有效期最顺手。
                 * 这里做完一个小的文本按钮：不带框、不抢戏，但点得中。
                 */
                hasAccount
                  ? h('button', {
                      type: 'button',
                      className: 'mc-exLogout',
                      title: t('clearAuth'),
                      disabled: authBusy,
                      onClick: clearAuth,
                    }, t('cmdLogout'))
                  : null
              ),
              /**
               * 「下载到」：紧跟在有效期右边（用户第 7 条）。
               * 0.6.5 问题 9：完整路径现在可能还没拿到（`/status` 只回末级目录名），
               * 这时显示宿主的默认目录**名字**，比显示「—」有用得多。
               */
              h('button', {
                type: 'button',
                className: 'mc-exChip',
                title: (t('downloadDir') + '：' + (downloadDir || '—')),
                onClick: openDirModal,
              },
                h('span', { className: 'mc-exChipIcon' }, renderCmdIcon('download')),
                h('span', { className: 'mc-exChipLabel' }, t('downloadDirShort')),
                h('span', { className: 'mc-exChipValue' }, downloadDir ||
                  (status && status.defaultDownloadDirName ? status.defaultDownloadDirName : '—'))
              )
            )

            return h('div', { className: 'mc-exTop' },
              accountBlock,
              renderExCommandBar(),
              renderExTools()
            )
          }

          /** 授权剩余天数是否已不足 7 天（用于把有效期标红）。 */
          function expiresSoon() {
            var expiresAt = status ? Number(status.expiresAt) : 0
            if (!expiresAt) return false
            return expiresAt - Date.now() < 7 * 24 * 3600 * 1000
          }

          /**
           * ② 命令栏（0.6.0 第 6 条）。
           *
           * 用户原话：「我想把新建，授权，退出，传输记录，刷新按钮做成如图
           * 新建到详情信息这一行，也就是说划两条横线然后把东西放到这里面」。
           *
           * 顺序（用户逐条点名）：
           *   新建 | 剪切 | 复制 | 粘贴 | 重命名 | 分享 | 删除 ⟂ 授权 退出 传输记录 刷新
           *
           * 「新建 / 剪切 / 复制 / 粘贴 / 重命名 / 分享 / 删除」都作用在**当前选中的项**上，
           * 所以它们的 disabled 判据统一走 selectionTargetsForCommand()：
           *   · 新建 / 粘贴 → 不需要选中（粘贴需要剪贴板非空）；
           *   · 剪切 / 复制 / 删除 → 需要至少 1 项；
           *   · 重命名 / 分享 → 恰好 1 项（多选时没意义）。
           *
           * 图标全部用 SVG 细线，和资源管理器那一行一个观感。
           */
          function renderExCommandBar() {
            var picked = selectedItems()
            var count = picked.length
            var one = count === 1
            var clip = clipboard || null
            var clipCount = clip && Array.isArray(clip.items) ? clip.items.length : 0

            function cmd(key, label, hint, icon, onClick, options) {
              var opts = options || {}
              var disabled = opts.disabled === true
              var extra = opts.danger ? ' mc-cmdBtnDanger' : ''
              if (opts.armed) extra += ' mc-cmdBtnArmed'
              if (opts.className) extra += ' ' + opts.className
              return h('button', {
                key: key,
                type: 'button',
                className: 'mc-cmdBtn' + extra,
                title: hint || label,
                'aria-label': label,
                disabled: disabled,
                onClick: function (event) {
                  if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                  onClick()
                },
              },
                h('span', { className: 'mc-cmdIcon' }, renderCmdIcon(icon)),
                h('span', { className: 'mc-cmdLabel' }, label)
              )
            }

            return h('div', { className: 'mc-exCmd', role: 'toolbar' },
              cmd('new', t('cmdNewFolder'), t('newFolderInTree'), 'newFolder', function () {
                setFolderOpen(true)
                setFolderName('')
              }, { disabled: busy }),

              // 剪切 / 复制：作用于当前选中
              cmd('cut', t('cmdCut'), t('cmdCutHint'), 'cut', function () {
                setClipboardFromSelection('cut')
              }, { disabled: busy || count === 0 }),
              cmd('copy', t('cmdCopy'), t('cmdCopyHint'), 'copy', function () {
                setClipboardFromSelection('copy')
              }, { disabled: busy || count === 0 }),
              cmd('paste', t('cmdPaste'), t('cmdPasteHint'), 'paste', function () {
                pasteClipboard()
              }, { disabled: busy || clipCount === 0, armed: clipCount > 0 }),

              // 重命名 / 分享：正好一项才有意义
              cmd('rename', t('cmdRename'), t('cmdRenameHint'), 'rename', function () {
                renameEntry(picked[0])
              }, { disabled: busy || !one }),
              cmd('share', t('cmdShare'), t('cmdShareHint'), 'share', function () {
                openShare(picked[0])
              }, { disabled: busy || !one }),
              // 0.6.5 问题 8：查看 / 取消已创建的分享（不依赖选中项）
              cmd('shareList', t('shareMine'), t('shareListTitle'), 'share', function () {
                openShareList()
              }, { disabled: authBusy }),
              cmd('remove', t('cmdDelete'), t('cmdDeleteHint'), 'remove', function () {
                if (multiSelectionActive()) removeSelected()
                else if (one) removeEntry(picked[0])
              }, { disabled: busy || count === 0, danger: true }),

              h('span', { className: 'mc-cmdSep' }),
              h('span', { className: 'mc-cmdGap' }),

              // 右侧三个：授权 / 传输记录 / 刷新（用户点名要放这一行）
              // 「退出」已经挪到账号行、有效期后面（第二轮 第 5 条）
              cmd('auth', t('cmdAuth'), t('reauthorize'), 'auth', openReauth, { disabled: authBusy }),
              cmd('history', t('cmdHistory'), t('historyTitle'), 'history', function () {
                fetchTransfers()
                openHistory()
              }, { className: 'mc-exHistoryBtn' }),
              cmd('refresh', t('cmdRefresh'), t('refresh'), 'refresh', function () {
                invalidateTreeKnowledge()
                loadStatus()
                reload()
              }, { disabled: statusLoading })
            )
          }

          /**
           * 命令栏的图标集合（14×14 细线 SVG）。
           *
           * 为什么不用 emoji：资源管理器那一行是统一的单色细线图标，
           * emoji 一堆彩色图形放在一起会花得没法看，而且不同字体下大小不一。
           */
          function renderCmdIcon(kind) {
            var stroke = {
              fill: 'none',
              stroke: 'currentColor',
              strokeWidth: '1.3',
              strokeLinecap: 'round',
              strokeLinejoin: 'round',
            }
            var paths = []
            if (kind === 'newFolder') {
              // 文件夹 + 右下角加号（和资源管理器「新建文件夹」一样）
              paths.push(h('path', Object.assign({ key: 'f', d: 'M1.5 3.2h4l1.2 1.4h5.8v6.4H1.5z' }, stroke)))
              paths.push(h('path', Object.assign({ key: 'a', d: 'M10.4 8.2v3.4M8.7 9.9h3.4' }, stroke)))
            } else if (kind === 'cut') {
              // 剪刀
              paths.push(h('path', Object.assign({ key: 'c1', d: 'M4.4 1.6 9.6 9.4M9.6 1.6 4.4 9.4' }, stroke)))
              paths.push(h('circle', { key: 'c2', cx: 3.4, cy: 11.2, r: 1.5, fill: 'none', stroke: 'currentColor', strokeWidth: '1.3' }))
              paths.push(h('circle', { key: 'c3', cx: 10.6, cy: 11.2, r: 1.5, fill: 'none', stroke: 'currentColor', strokeWidth: '1.3' }))
            } else if (kind === 'copy') {
              // 两张纸
              paths.push(h('rect', { key: 'r1', x: 4.6, y: 1.6, width: 7.6, height: 8.6, rx: 1.2, fill: 'none', stroke: 'currentColor', strokeWidth: '1.3' }))
              paths.push(h('path', Object.assign({ key: 'r2', d: 'M2.4 4.4v7.2a1.2 1.2 0 0 0 1.2 1.2h6.2' }, stroke)))
            } else if (kind === 'paste') {
              // 剪贴板
              paths.push(h('rect', { key: 'b', x: 2.6, y: 2.6, width: 8.8, height: 10, rx: 1.4, fill: 'none', stroke: 'currentColor', strokeWidth: '1.3' }))
              paths.push(h('rect', { key: 'c', x: 5.2, y: 1.2, width: 3.6, height: 2.4, rx: 0.7, fill: 'none', stroke: 'currentColor', strokeWidth: '1.3' }))
              paths.push(h('path', Object.assign({ key: 'l1', d: 'M4.8 7h4.4M4.8 9.6h4.4' }, stroke)))
            } else if (kind === 'rename') {
              // 铅笔
              paths.push(h('path', Object.assign({ key: 'p', d: 'M2 12l0.8-2.8 7-7a1.1 1.1 0 0 1 1.6 0l0.4 0.4a1.1 1.1 0 0 1 0 1.6l-7 7z' }, stroke)))
              paths.push(h('path', Object.assign({ key: 'q', d: 'M9.2 3.6l1.6 1.6' }, stroke)))
            } else if (kind === 'share') {
              // 一个节点连出两个节点（分享）
              paths.push(h('circle', { key: 'n1', cx: 10.6, cy: 3.2, r: 1.6, fill: 'none', stroke: 'currentColor', strokeWidth: '1.3' }))
              paths.push(h('circle', { key: 'n2', cx: 3.4, cy: 7, r: 1.6, fill: 'none', stroke: 'currentColor', strokeWidth: '1.3' }))
              paths.push(h('circle', { key: 'n3', cx: 10.6, cy: 10.8, r: 1.6, fill: 'none', stroke: 'currentColor', strokeWidth: '1.3' }))
              paths.push(h('path', Object.assign({ key: 'e1', d: 'M4.8 6.2l4.4-2.2M4.8 7.8l4.4 2.2' }, stroke)))
            } else if (kind === 'remove') {
              // 垃圾桶
              paths.push(h('path', Object.assign({ key: 'lid', d: 'M2.2 3.8h9.6M5.6 3.8V2.2h2.8v1.6' }, stroke)))
              paths.push(h('path', Object.assign({ key: 'body', d: 'M3.4 3.8l0.7 8.2h5.8l0.7-8.2' }, stroke)))
              paths.push(h('path', Object.assign({ key: 'l1', d: 'M5.8 6.2v4M8.2 6.2v4' }, stroke)))
            } else if (kind === 'auth') {
              // 人 + 勾（登录授权）
              paths.push(h('circle', { key: 'h', cx: 5.4, cy: 4.6, r: 2.4, fill: 'none', stroke: 'currentColor', strokeWidth: '1.3' }))
              paths.push(h('path', Object.assign({ key: 'b', d: 'M1.6 12.4c0.4-2.4 2-3.6 3.8-3.6s3.4 1.2 3.8 3.6' }, stroke)))
              paths.push(h('path', Object.assign({ key: 'k', d: 'M9.6 9.6l1.3 1.4 2.5-2.8' }, stroke)))
            } else if (kind === 'logout') {
              // 门 + 右箭头
              paths.push(h('path', Object.assign({ key: 'd', d: 'M7.6 1.8H2.4v10.4h5.2' }, stroke)))
              paths.push(h('path', Object.assign({ key: 'a', d: 'M6.2 7h6.2M10 4.8l2.4 2.2-2.4 2.2' }, stroke)))
            } else if (kind === 'history') {
              // 传输记录：上箭头 + 下箭头（用户要求「上传箭头和下载箭头合一起」）
              paths.push(h('path', Object.assign({ key: 'u', d: 'M4.4 11.2V2.6M2 5l2.4-2.4L6.8 5' }, stroke)))
              paths.push(h('path', Object.assign({ key: 'd', d: 'M9.6 2.8v8.6M7.2 9l2.4 2.4L12 9' }, stroke)))
            } else if (kind === 'refresh') {
              paths.push(h('path', Object.assign({ key: 'a', d: 'M12 7a5 5 0 1 1-1.6-3.7' }, stroke)))
              paths.push(h('path', Object.assign({ key: 'b', d: 'M12.2 1.6v3.2H9' }, stroke)))
            } else if (kind === 'download') {
              paths.push(h('path', Object.assign({ key: 'a', d: 'M7 1.6v7.4M4.2 6.4L7 9.4l2.8-3' }, stroke)))
              paths.push(h('path', Object.assign({ key: 'b', d: 'M2.2 11.2v1.2h9.6v-1.2' }, stroke)))
            } else if (kind === 'up') {
              paths.push(h('path', Object.assign({ key: 'a', d: 'M7 12V4.4M3.6 7.6L7 4.2l3.4 3.4' }, stroke)))
            } else if (kind === 'back') {
              paths.push(h('path', Object.assign({ key: 'a', d: 'M11.4 7H2.6M6.4 3.2L2.6 7l3.8 3.8' }, stroke)))
            } else if (kind === 'forward') {
              paths.push(h('path', Object.assign({ key: 'a', d: 'M2.6 7h9.8M7.6 3.2L11.4 7l-3.8 3.8' }, stroke)))
            } else if (kind === 'upLevel') {
              /**
               * 「上一级」= 一个**纯上箭头**（用户第 1 条：上一级按钮改成上箭头）。
               *
               * 以前画的是「↰ 带一条横线的拐弯箭头」（资源管理器里那个 ↑ 加横杠），
               * 用户看图说这不叫上箭头。现在就是一支干净的 ↑：
               * 竖线 + 上面一个箭头尖，左右对称、和旁边 ← → 同一套线宽。
               */
              paths.push(h('path', Object.assign({
                key: 'a',
                d: 'M7 12.2V2.4M2.9 6.5L7 2.4l4.1 4.1',
              }, stroke)))
            }
            return h('svg', { viewBox: '0 0 14 14', width: 14, height: 14, 'aria-hidden': 'true' }, paths)
          }

          /**
           * ③ 地址栏（0.6.0 第 7 条）—— 照 Windows 资源管理器那一行做。
           *
           *   [←][→][↑][↻]   [ 面包屑（当前路径） ……………………… ]   [ 搜索 ]
           *
           * 用户原话：「如图1做同样的⬅➡⬆刷新和右边的位置显示，右边的搜索文件，照抄就行」。
           *
           * 四个按钮的作用：
           *   ←  后退：沿**浏览历史**往回走（不是「上一级」）；
           *   →  前进：历史回退之后可以再前进；
           *   ↑  上一级：等价于资源管理器的「向上」；
           *   ↻  刷新：重拉当前目录 + 作废树知识（和用户原来点的那个刷新一样）。
           *
           * 历史用 navHistoryRef / navFutureRef 两个栈维护，栈里存的是**完整的目录栈快照**
           * （因为网盘只能按 id 定位，面包屑的名字也得跟着存）。
           */
          function renderExTools() {
            var canBack = navHistoryRef.current.length > 0
            var canForward = navFutureRef.current.length > 0
            var canUp = stack.length > 0
            // 类名同时保留 mc-exTools：老测试/老样式都按这个名字找这一行，
            // 换成新名字会让「这一行里不该有新建按钮」那条断言失去意义。
            return h('div', { className: 'mc-exAddr mc-exTools' },
              h('button', {
                type: 'button',
                className: 'mc-exNavBtn',
                title: t('back'),
                'aria-label': t('back'),
                disabled: !canBack,
                onClick: goBack,
              }, renderCmdIcon('back')),
              h('button', {
                type: 'button',
                className: 'mc-exNavBtn',
                title: t('forward'),
                'aria-label': t('forward'),
                disabled: !canForward,
                onClick: goForward,
              }, renderCmdIcon('forward')),
              h('button', {
                type: 'button',
                className: 'mc-exNavBtn',
                title: t('upOneLevel'),
                'aria-label': t('upOneLevel'),
                disabled: !canUp,
                onClick: goUp,
              }, renderCmdIcon('upLevel')),
              h('button', {
                type: 'button',
                className: 'mc-exNavBtn',
                title: t('refresh'),
                'aria-label': t('refresh'),
                disabled: statusLoading,
                onClick: function () {
                  invalidateTreeKnowledge()
                  loadStatus()
                  reload()
                },
              }, renderCmdIcon('refresh')),
              // 路径显示区：面包屑（点哪一级回哪一级）
              // 前面保留一个「当前路径：」小标签 —— 0.4.4 起就有，用户没让删，
              // 而且地址栏里有个标签更好认（和资源管理器左侧那行文件名一个作用）。
              h('span', { className: 'mc-exPathLabel', title: currentDirPath() }, t('currentPath')),
              h('div', { className: 'mc-exAddrBox', title: currentDirPath() }, renderCrumbs()),
              // 搜索：和资源管理器一样放在这一行最右边
              h('div', { className: 'mc-exSearch' },
                h('input', {
                  className: 'mc-exSearchInput',
                  type: 'search',
                  spellCheck: false,
                  autoComplete: 'off',
                  placeholder: t('searchPlaceholder'),
                  'aria-label': t('search'),
                  value: searchKeyword,
                  onChange: function (event) { setSearchKeyword(event.target.value) },
                  onKeyDown: function (event) {
                    if (event.key === 'Enter') runSearch(searchKeyword)
                    if (event.key === 'Escape') clearSearch()
                  },
                }),
                searchKeyword
                  ? h('button', {
                      type: 'button',
                      className: 'mc-exSearchClear',
                      title: t('searchClear'),
                      onClick: clearSearch,
                    }, '×')
                  : null
              )
            )
          }

          /**
           * 容量条 —— 0.6.0 挪到**最下面**（用户第 7 条：「容量条移动到最下面」）。
           *
           * 它现在和资源管理器窗口最底下那条状态栏一个位置：
           * 高度 26px、贯通的进度填充 + 居中的「已用 / 总容量 · 百分比」。
           */
          function renderExQuota() {
            var quota = status ? status.quota : null
            var total = quota && isFinite(Number(quota.totalBytes)) ? Number(quota.totalBytes) : 0
            var used = quota && isFinite(Number(quota.usedBytes)) ? Number(quota.usedBytes) : 0
            var percent = total > 0 ? Math.min(100, Math.max(0, (used / total) * 100)) : 0
            return h('div', {
              className: 'mc-exQuotaLine',
              title: total > 0
                ? t('quota') + '：' + formatBytes(used) + ' / ' + formatBytes(total) + ' · ' + percent.toFixed(1) + '%'
                : t('quotaUnavailable'),
            },
              h('div', {
                className: 'mc-exQuotaLineFill',
                style: { width: (total > 0 ? percent : 0).toFixed(1) + '%' },
              }),
              h('div', { className: 'mc-exQuotaLineText' },
                total > 0
                  ? formatBytes(used) + ' / ' + formatBytes(total) + ' · ' + percent.toFixed(1) + '%'
                  : t('quotaUnavailable')
              )
            )
          }

          /** 左树的一个节点（含子节点，递归）。 */
          /**
           * 左树的一个节点。
           *
           * 箭头这块踩过坑：一开始用 ▼ / ▶ / · 三个字符表示「展开 / 收起 / 加载中」，
           * 结果是
           *   · 三个字符宽度不同，切换时整行左右跳；
           *   · 没子目录时用 visibility:hidden 把字藏了，用户就看见箭头「点了消失」；
           *   · 字符切换没有过渡，观感很卡。
           *
           * 现在改成：固定 9px 的格子 + 一个 SVG 折角，展开靠 rotate 过渡。
           * 任何状态都不改宽度，所以永远不跳。没有子目录时格子留白（不是消失）。
           */
          /**
           * 三角标格子（固定宽度，任何状态都不跳）。
           *
           * 🔴 只有两种可见状态，**没有「未知占位」这种东西**：
           *   · 有子目录 → 三角标（展开时 rotate 90°）
           *   · 没有 / 还不知道 → 留白
           *
           * 0.4.0 把未知当「有」先画三角标，空文件夹会先长出来再消失；
           * 0.4.2 改成未知画一个淡点，本质还是「先占位再撤销」——
           * 用户两次都否掉了，说「越改越史」。
           *
           * 结论：**未知就老老实实留白，什么都不画。**
           * 探测结果回来之前，这一格看起来就是空的；回来了要是有下级，
           * 三角标自然出现（带一点淡入，不会突兀）。
           *
           * 「等」这件事不再靠 UI 糊弄，而是靠探测够快 + 结果缓存来缩短（见 probeKid）。
           */
          function renderCaret(node, hasKids) {
            // 用户已经点了、正在拉子目录：小转圈（占同样宽度）
            if (node.loading) {
              return h('span', { className: 'mc-exCaretSlot' },
                h('span', { className: 'mc-exTreeSpinner' })
              )
            }
            // 没有子目录，或者还不知道：一律留白。位置永远在，不会跳。
            if (!hasKids) {
              return h('span', { className: 'mc-exCaretSlot' })
            }
            return h('span', { className: 'mc-exCaretSlot' },
              h('svg', {
                className: 'mc-exCaret' + (node.open ? ' mc-exCaretOpen' : ''),
                viewBox: '0 0 10 10',
                width: 10,
                height: 10,
                'aria-hidden': 'true',
              },
                h('path', {
                  d: 'M3.5 2 L7 5 L3.5 8',
                  fill: 'none',
                  stroke: 'currentColor',
                  strokeWidth: '1.6',
                  strokeLinecap: 'round',
                  strokeLinejoin: 'round',
                })
              )
            )
          }

          function renderTreeNode(node, depth) {
            var isActive = treeFocusId === node.id
            var kids = node.children || []

            /**
             * 「有没有下一级」是三态：true / false / null（未知）。
             *
             * 🔴 只有两种可见结果，**没有占位符**：
             *   · true  → 三角标
             *   · false → 留白
             *   · null  → 也留白（什么都不画）
             *
             * 这条被否定过两次，别再走回去：
             *   0.4.0 把 null 当「有」先画三角标 → 空文件夹先长出来再消失；
             *   0.4.2 改成 null 画一个淡点 → 本质还是「先占位再撤销」，用户说更糟。
             *
             * 现在：未知就老老实实留白，结果回来自动出现（带 120ms 淡入）。
             * 「等」的时间靠探测够快 + 列表复用（rememberListing）来压，
             * 不靠 UI 糊弄。
             */
            var known = node.hasKids
            var hasKids = known === true
            var canToggle = known !== false
            // 展开过一次并且拿到了子节点，就一定是有下级的
            if (node.loaded && kids.length > 0) {
              hasKids = true
              canToggle = true
            }
            // 0.3.5：刷新会把节点标成 loaded:false 但**保留 children**，
            // 这时上一行不成立，已知的 hasKids 又可能还是 null —— 结果箭头消失。
            // 只要手里还有子节点，就认定它有下级，箭头不该因为一次刷新而不见。
            if (kids.length > 0) {
              hasKids = true
              canToggle = true
            }
            var showKids = node.open && kids.length > 0

            return h('div', { key: 'tn' + node.id },
              h('div', {
                className: 'mc-exTreeNode' + (isActive ? ' mc-exTreeNodeActive' : ''),
                style: { paddingLeft: String(depth * 14 + 2) + 'px' },
              },
                h('button', {
                  type: 'button',
                  className: 'mc-exTreeToggle',
                  tabIndex: -1,
                  title: hasKids ? (node.open ? t('collapse') : t('expand')) : '',
                  'aria-label': hasKids ? (node.open ? t('collapse') : t('expand')) : '',
                  disabled: !canToggle,
                  onClick: function (event) {
                    event.stopPropagation()
                    if (!canToggle) return
                    toggleTreeNode(node.id)
                  },
                }, renderCaret(node, hasKids)),
                h('button', {
                  type: 'button',
                  className: 'mc-exTreeLabel',
                  title: node.id === '/' ? '/' : node.name,
                  onClick: function () { selectTreeNode(node.id) },
                  // 左树里也能右键：把它当成一个文件夹项交给同一套菜单，
                  // 这样「上传到这儿 / 新建文件夹 / 复制路径 / 改名 / 删除」在树里也能用。
                  onContextMenu: function (event) {
                    if (node.id === '/' || node.id === '') return
                    event.preventDefault()
                    event.stopPropagation()
                    openMenu(event, { id: node.id, name: node.name, type: 'folder' })
                  },
                  onDoubleClick: function () {
                    // 双击 = 展开（资源管理器里双击目录就是展开）
                    if (canToggle && !node.open) toggleTreeNode(node.id)
                  },
                },
                  h('span', { className: 'mc-exTreeIcon' }, node.open && kids.length ? '📂' : '📁'),
                  /**
                   * 第二轮 第 8 条：根的**显示名**是「中国移动云盘」，不是 `/`。
                   * node.id 仍然是 '/'（接口按它定位），这里只换显示。
                   */
                  h('span', { className: 'mc-exTreeName' }, node.id === '/' ? t('rootName') : node.name)
                )
              ),
              node.open && kids.length
                ? h('div', { className: 'mc-exTreeKids' },
                    kids.map(function (kid) { return renderTreeNode(kid, depth + 1) })
                  )
                : null
            )
          }

          function renderExTree() {
            // 拖过就用用户选的固定宽度，没拖过就让 CSS 自适应
            var treeStyle = treeWidth !== null ? { width: treeWidth + 'px', flex: '0 0 ' + treeWidth + 'px' } : undefined
            return h('aside', {
              className: 'mc-exTree' + (treeShown ? '' : ' mc-exTreeHidden'),
              style: treeStyle,
            },
              /**
               * 树头：只留「文件夹」两个字。
               *
               * 🔴 0.6.0 第 8 条：用户要求「删除文件夹右侧的新建文件夹按钮」。
               *
               * 那个按钮从 0.4.4 起就在这儿（当时是「+」，0.5.2 改成「创建文件夹」），
               * 但它和**命令栏最左边那个「新建文件夹」**、以及**右键菜单**是完全等价的
               * 三个入口 —— 同一件事在同一个屏幕上给了三个按钮，纯属冗余。
               *
               * 现在删掉它，新建文件夹只剩两个入口：
               *   · 命令栏   [新建文件夹]（主入口，带图标，和资源管理器一致）
               *   · 空白处右键 → 新建文件夹
               *
               * ⚠️ 只删按钮，`setFolderOpen / setFolderName` 那套逻辑一件没动 ——
               *    上面两个入口仍然走同一条路，功能没有任何减损。
               */
              h('div', { className: 'mc-exTreeHead' },
                h('span', {}, t('folders'))
              ),
              h('div', { className: 'mc-exTreeScroll' },
                renderTreeNode(treeRoot, 0)
              )
            )
          }

          /**
           * 可拖动的分隔线。
           *
           * 单独成一个 6px 宽的窄条：中间画 2px 的竖线，
           * 平时几乎看不见，hover / 拖动时才明显 —— 这样既有可拖区域又不占视觉。
           */
          function renderTreeSplitter() {
            if (!treeShown) return null
            return h('div', {
              className: 'mc-exSplitter' + (resizing ? ' mc-exSplitterActive' : ''),
              role: 'separator',
              'aria-orientation': 'vertical',
              title: t('treeResizeHint'),
              onMouseDown: beginTreeResize,
              onDoubleClick: resetTreeWidth,
            },
              h('span', { className: 'mc-exSplitterBar' })
            )
          }

          /**
           * 资源管理器风格的一行（0.4.4 多选；0.4.5 加了复选框）。
           *
           * 🔴 0.4.5 用户反馈「我怎么没看到多选删除和多选移动功能」——
           * 功能其实在，但**入口完全不可见**：只有按住 Ctrl 点几行才会冒出来。
           * 资源管理器不会让人去猜快捷键，它在每行前面放一个复选框。
           *
           * 所以这里加了复选框列：
           *   · 平时淡一点，鼠标移到行上或该行已选中时变明显（不抢视觉）；
           *   · 点它 = 切换这一行的选中状态（Ctrl 点击那一行的等价物）；
           *   · 全选复选框在列头里（见 renderExMain）。
           */
          function renderExRow(item) {
            var isFolder = item && item.type === 'folder'
            var selected = isSelected(item.id)
            /**
             * 复制中的占位行（0.6.1 问题 1）：画成半透明 + 「复制中」小字。
             *
             * 它还没有真实 id，所以**任何写操作都不能对它生效** ——
             * 视觉上先让人看出来「这一行还不能动」，点击 / 右键由各入口守卫拦下。
             */
            var pending = Boolean(item && item.pending) || isPendingRowId(item && item.id)
            /** 复制已成功、只在等服务端索引出现副本行（0.6.1）：标签换成「同步中」。 */
            var syncing = pending && item && item.phase === 'syncing'
            // 搜索结果多带 parentPath，用于告诉用户它在哪
            var where = item.parentPath && item.parentPath !== '/' ? item.parentPath : ''
            return h('div', {
              className: 'mc-exRow' + (selected ? ' mc-exRowSelected' : '') + (pending ? ' mc-exRowPending' : ''),
              key: item.id,
              /** 行 id 落到 DOM 上：排查「这一行到底是哪个文件」时不用猜（也是测试的抓手）。 */
              'data-row-id': String(item.id || ''),
              title: (pending ? t(syncing ? 'copySyncing' : 'copyPending') : item.name) + (where ? '\n' + where : ''),
              onContextMenu: function (event) { openMenu(event, item) },
              onClick: function (event) { clickRow(item, event) },
              onDoubleClick: pending
                ? function () { showNotice(t('copyPendingBlocked'), NOTICE_LINGER_MS) }
                : (isFolder
                  ? function () { enterFolder(item) }
                  : function () { downloadFile(item) }),
            },
              // 第 1 格：名称（左边距已在 CSS 里给足，不再贴左线）
              h('div', { className: 'mc-exRowName' },
                h('span', { className: 'mc-exRowIcon' }, isFolder ? '📁' : '📄'),
                isFolder && !pending
                  ? h('button', {
                      type: 'button',
                      className: 'mc-exRowTextBtn',
                      onClick: function (event) {
                        event.stopPropagation()
                        enterFolder(item)
                      },
                    }, item.name)
                  : h('span', { className: 'mc-exRowText' }, item.name),
                pending ? h('span', { className: 'mc-exRowPendingTag' }, t(syncing ? 'copySyncingTag' : 'copyPendingTag')) : null
              ),
              /**
               * 第 2 格：复选框，**紧贴「大小」左边线**（用户要求）。
               *
               * 这一格永远渲染（哪怕未开多选也占位），
               * 否则又会犯 0.4.12 的错：格子数比列数少 → 整行错位。
               */
              h('div', { className: 'mc-exRowCheckCell' },
                multiSelectMode
                  ? h('input', {
                      type: 'checkbox',
                      className: 'mc-exRowCheck',
                      checked: selected,
                      title: t('selectRow'),
                      'aria-label': t('selectRow'),
                      onClick: function (event) {
                        // 别让复选框的点击再冒泡成「点行」——那会把刚选上的又清掉
                        if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                      },
                      onChange: function () { toggleSelected(item.id) },
                    })
                  : null
              ),
              h('span', { className: 'mc-exRowSize' }, isFolder ? '—' : formatBytes(item.size)),
              h('span', { className: 'mc-exRowTime' }, formatDateTime(item.updatedAt))
            )
          }

          /** 右侧内容区：搜索结果 / 当前目录 / 空态。 */
          function renderExMain() {
            var searching = searchOpen && searchKeyword.trim() !== ''
            var rows = searching ? searchItems : items
            var rowNodes = rows.map(renderExRow)

            // 列宽走 CSS 变量，行和列头共用同一套，保证永远对齐
            var colVars = {
              '--mc-col-size': colSize + 'px',
              '--mc-col-time': colTime + 'px',
              /**
               * 🔴 第三轮 第 7 条：多选那一列**按状态收放**。
               *
               * 没开多选时那一列只有一个「☑ 多选」按钮、下面整条都是空的 ——
               * 用户看到的就是「多选下面一大块黑色遮挡区域」，还白占 34px。
               * 收窄到按钮实际需要的宽度，把地方还给名称列。
               */
              '--mc-multi-w': (multiSelectMode ? COL_MULTI_W : COL_MULTI_W_IDLE) + 'px',
            }

            return h('main', {
              className: 'mc-exMain' + (mainNarrow ? ' mc-narrow' : '') + (dragOver ? ' mc-exMainDrop' : '') +
                (multiSelectMode ? ' mc-multiOn' : ''),
              style: colVars,
              ref: mainRef,
              /**
               * 整个右侧区域就是拖放上传的投放面（用户要求）：
               * 「把文件拖到文件夹和名称那一条竖线右边、容量条下面这两个重合的区域内」
               * —— 列头、每一行、空白处都在这个 <main> 里，所以挂在这里一次就全覆盖。
               *
               * 事件必须在这里 preventDefault + stopPropagation：
               *   · preventDefault 才能拿到 drop；
               *   · stopPropagation 才不会被宿主的会话输入框接走（那会变成对话附件）。
               */
              onDragEnter: onDragEnter,
              onDragOver: onDragOver,
              onDragLeave: onDragLeave,
              onDrop: handleDrop,
            },
              /**
               * 列头（0.4.13）：4 个格子，和行完全同构。
               *
               *   [ 名称 1fr ] [ ☑全选 + 多选按钮 ] [ 大小 ] [ 修改时间 ]
               *
               * 第 2 格是「复选框 + 多选按钮」合在一格里，因为它俩要一起
               * **紧贴「大小」左边线**（用户要求）。这一格内容右对齐，
               * 所以最后那个控件就贴着右边线，也就是「大小」那条竖线。
               */
              h('div', {
                className: 'mc-exCols' + (colResizing ? ' mc-exColsResizing' : ''),
                ref: colsRef,
                // 和列表滚动条同宽，保证列头与行的可用宽度一致（否则固定列会错位）
                style: scrollbarW > 0 ? { paddingRight: scrollbarW + 'px' } : undefined,
              },
                h('span', { className: 'mc-exColsName' }, t('colName')),
                // 第 2 格：复选框 + 多选按钮，紧贴「大小」左边线
                /**
                 * 第 2 格：多选按钮 + 复选框，**紧贴「大小」左边线**。
                 *
                 * 🔴 0.4.14 按用户要求**对调**了顺序。
                 *
                 * 0.4.13 是「全选框在前、多选按钮在后」，由于这一格是
                 * `justify-content:flex-end`（靠右对齐），视觉上是
                 *    [ ☑全选 ][ 多选 ]  ← 全选框在左
                 *
                 * 用户要求「点击多选后，多选和多选左边的一键选择框交换位置」，
                 * 也就是让**多选按钮在左、全选框在右**：
                 *    [ 多选 ][ ☑全选 ]
                 *
                 * 好处：按钮的位置固定（贴着左边的那个位置），
                 * 进入多选后全选框从它右侧长出来，按钮本身不会因为
                 * 多了一个控件而被挤着移位。
                 */
                h('div', { className: 'mc-exColsMultiCell' },
                  // ① 多选按钮（靠左）
                  h('button', {
                    type: 'button',
                    className: 'mc-exMultiBtn' + (multiSelectMode ? ' mc-exMultiBtnOn' : ''),
                    title: multiSelectMode ? t('multiExit') : t('multiEnter'),
                    'aria-pressed': multiSelectMode ? 'true' : 'false',
                    onClick: toggleMultiSelectMode,
                  },
                    h('span', { className: 'mc-exMultiIcon' }, multiSelectMode ? '✓' : '☑'),
                    h('span', { className: 'mc-exMultiLabel' }, t('multiBtn'))
                  ),
                  // ② 全选框（靠右，进入多选后才出现）
                  multiSelectMode
                    ? h('input', {
                        type: 'checkbox',
                        className: 'mc-exRowCheck',
                        checked: isAllVisibleSelected(),
                        title: t('selectAll'),
                        'aria-label': t('selectAll'),
                        disabled: (searching ? searchItems : items).length === 0,
                        onChange: toggleSelectAll,
                      })
                    : null
                ),
                h('span', { className: 'mc-exColsSize' }, t('colSize')),
                h('span', { className: 'mc-exColsTime' }, t('colModified')),
                /**
                 * 「大小」左边界：拖它改大小列宽。
                 *
                 * 🔴 第三轮 第 3 / 7 条的第二个真凶：窄栏模式下**时间列是藏起来的**，
                 * 网格只剩 `[名称 1fr][多选][大小]`，所以大小列的左边界就是
                 * `100% - size` —— 根本没有 time 参与。
                 *
                 * 但这里原来无条件写 `100% - size - time`，于是在窄栏里这条线
                 * 整整偏移了一个时间列的宽度（132px）：实测面板 528px 时，
                 * 真实边界在 444px，把手却画在 312px 处 —— 正好压在多选按钮和名称列上。
                 *
                 * 用户的两句抱怨其实是同一件事：
                 *   「大小右侧竖线向右移会遮住时间」→ 线在错的位置，拖起来完全对不上；
                 *   「多选右侧竖线向左会遮住文件名」→ 这条错位的线本来就画在名称列里。
                 *
                 * 现在按 mainNarrow 分开算：藏了时间列就不减它。
                 */
                h('div', {
                  className: 'mc-exColHandle' + (colResizing === 'size' ? ' mc-exColHandleActive' : ''),
                  style: {
                    left: mainNarrow
                      ? 'calc(100% - var(--mc-col-size))'
                      : 'calc(100% - var(--mc-col-size) - var(--mc-col-time))',
                  },
                  role: 'separator',
                  'aria-orientation': 'vertical',
                  title: t('colResizeHint'),
                onMouseDown: function (event) { beginColResize('size', event) },
                onDoubleClick: resetColWidth,
              }, h('span', { className: 'mc-exColHandleBar' })),
              // 「大小」右边界：拖它改时间列宽
              h('div', {
                className: 'mc-exColHandle mc-exColHandleTime' + (colResizing === 'time' ? ' mc-exColHandleActive' : ''),
                style: { left: 'calc(100% - var(--mc-col-time))' },
                role: 'separator',
                'aria-orientation': 'vertical',
                title: t('colResizeHint'),
                onMouseDown: function (event) { beginColResize('time', event) },
                onDoubleClick: resetColWidth,
              }, h('span', { className: 'mc-exColHandleBar' }))
              ),
              searching
                ? h('div', { className: 'mc-exSearchHint' },
                    h('span', {},
                      searchBusy
                        ? t('searching')
                        : h('span', {}, t('searchIn', { path: currentDirPath() })),
                      searchNote ? h('span', { className: 'mc-exSearchHit' }, ' · ' + searchNote) : null
                    ),
                    h('button', {
                      type: 'button',
                      className: 'mc-btn mc-btnSmall',
                      onClick: clearSearch,
                    }, t('searchExit'))
                  )
                : null,
              listError ? h('div', { className: 'mc-exBanner mc-exBannerErr' }, listError) : null,
              notice ? h('div', { className: 'mc-exBanner' }, notice) : null,
              dropNote ? h('div', { className: 'mc-exBanner mc-exBannerWarn' }, dropNote) : null,
              searchError ? h('div', { className: 'mc-exBanner mc-exBannerErr' }, searchError) : null,
              /**
               * 多选提示条（0.4.4 引入，0.5.2 再修一次）。
               *
               * 显示判据见 multiSelectionActive()：普通模式只点了一行**不显示**
               * （那只是「当前行」，不是多选），多选模式或真的加选了 2 项才显示。
               */
              multiSelectionActive()
                ? h('div', { className: 'mc-exBanner mc-exSelectBar' },
                    h('span', { className: 'mc-exSelectText' },
                      t('selectedCount', { count: selectedIds.length })),
                    h('button', {
                      type: 'button',
                      className: 'mc-btn mc-btnSmall',
                      onClick: moveSelected,
                    }, t('menuMultiMove', { count: selectedIds.length })),
                    h('button', {
                      type: 'button',
                      className: 'mc-btn mc-btnSmall mc-btnDanger',
                      onClick: removeSelected,
                    }, t('menuMultiRemove', { count: selectedIds.length })),
                    h('button', {
                      type: 'button',
                      className: 'mc-btn mc-btnSmall',
                      onClick: clearSelection,
                    }, t('clearSelection'))
                  )
                : null,
              folderOpen
                ? h('div', { className: 'mc-exBanner' },
                    h('div', { className: 'mc-inlineForm' },
                      h('input', {
                        className: 'mc-input',
                        type: 'text',
                        autoFocus: true,
                        value: folderName,
                        placeholder: t('folderName'),
                        onChange: function (event) { setFolderName(event.target.value) },
                        onKeyDown: onEnterKey(createFolder),
                      }),
                      h('button', {
                        type: 'button',
                        className: 'mc-btn mc-btnSmall mc-btnPrimary',
                        disabled: busy || !folderName.trim(),
                        onClick: createFolder,
                      }, t('create')),
                      h('button', {
                        type: 'button',
                        className: 'mc-btn mc-btnSmall',
                        disabled: busy,
                        onClick: function () { setFolderOpen(false); setFolderName('') },
                      }, t('cancel'))
                    )
                  )
                : null,
              h('div', {
                className: 'mc-exScroll',
                ref: listScrollRef,
                onScroll: maybeLoadMore,
                onContextMenu: function (event) { openMenu(event, null) },
              },
                (!searching && listLoading && items.length === 0) || (searching && searchBusy && searchItems.length === 0)
                  ? h('div', { className: 'mc-exEmpty' }, t('loading'))
                  : null,
                !searching && !listLoading && items.length === 0
                  ? h('div', { className: 'mc-exEmpty' }, t('empty'))
                  : null,
                searching && !searchBusy && searchItems.length === 0
                  ? h('div', { className: 'mc-exEmpty' }, searchNote || t('searchNoResult'))
                  : null,
                h('div', { className: 'mc-exRows' }, rowNodes),
                // 触底自动加载的提示：只有真的还有下一批时才出现，且是一行小字，不是按钮
                !searching && nextCursor
                  ? h('div', { className: 'mc-exFeedFoot' },
                      h('span', { className: 'mc-exFeedDot' }),
                      h('span', {}, listLoading ? t('loading') : t('feedMoreHint'))
                    )
                  : null
              ),
              // 拖放蒙层 + 逐文件上行进度卡：都浮在这块区域上，不参与布局
              renderListDropLayer(),
              renderListUploadProgress()
            )
          }

          /**
           * 底部传输进度条 —— **0.6.0 按用户要求删掉了**。
           *
           * 用户原话：「刚进入这个插件最下面的进度显示条会显示几个任务失败/成功，
           * 就比如现在我的就是 2 个任务失败（我删除了传输记录现在变成了已完成 0 个传输任务），
           * 你可能以为我要让你修这个，但不是，你把这个进度显示删了」。
           *
           * 所以这里**不再渲染任何底部进度条 / 摘要文字**。传输的进度与结果
           * 只从「传输记录」弹层里看 —— 那里有分页、有状态、有进度条、有失败原因，
           * 也不会因为历史记录而一进面板就显示出「N 个任务失败」。
           *
           * 保留这个空函数是为了让组装处不用改结构（调用它什么也不画），
           * 也免得以后有人以为「进度条被谁删了」又加回来。
           */
          function renderExTransfers() {
            return null
          }

          /**
           * 0.6.0：底部进度条删掉之后，`totalOf()` / `sortedJobs()` / `TRANSFER_VISIBLE`
           * 这些只服务它的辅助函数和常量也一起清掉了，免得以后有人看到它们
           * 又以为「进度条还在，只是没渲染」。
           *
           * ⚠️ 别把「删进度条」误当成「删传输记录」——
           * 记录弹层、轮询、批次结算（uploadBatch*）都还在，一条都没动。
           */

          /**
           * 历史传输记录弹层（0.4.0 重做）。
           *
           * 用户要求：
           *   1. 分成「上传」「下载」两个页面；
           *   2. 记录**永不删除**（所以去掉了「清空记录」按钮，
           *      改成「打开记录文件所在文件夹」，让用户自己去管理那个文件）。
           *
           * 数据来源是 /transfers?family=upload|download&offset&limit：
           * 宿主把记录持久化在 ~/.dsh-mcloud/transfers.json，重启也不会丢。
           */
          function renderHistoryModal() {
            if (!historyOpen) return null

            var family = historyTab === 'upload' ? 'upload' : 'download'
            var state = historyStateFor(family)
            var rows = (state && Array.isArray(state.items) ? state.items : []).slice()
            // 宿主已经按 startedAt 倒序给了；这里不再排序，避免「加载更多」时前后顺序打架。
            var total = Number(state && state.total) || rows.length
            var hasMore = rows.length < total

            /**
             * 任务类型图标：上传=向上箭头，下载=向下箭头。
             *
             * 用 SVG 而不是 emoji —— 箭头这类字形在不同字体下大小和粗细差别很大，
             * 而这两个图标在列表里是**对齐参照**，必须稳定。
             */
            function kindIcon(kind) {
              var k = String(kind || '')
              var isUpload = k.indexOf('upload') === 0
              var isDownload = k.indexOf('download') === 0
              if (!isUpload && !isDownload) return h('span', { className: 'mc-exHistIcon' }, '⇄')
              return h('span', {
                className: 'mc-exHistIcon' + (isUpload ? ' mc-exHistIconUp' : ' mc-exHistIconDown'),
                title: isUpload ? t('upload') : t('menuDownloadLocal'),
              },
                h('svg', { viewBox: '0 0 10 12', width: 9, height: 11, 'aria-hidden': 'true' },
                  // 竖线
                  h('path', {
                    d: 'M5 10.5 L5 2',
                    fill: 'none',
                    stroke: 'currentColor',
                    strokeWidth: '1.5',
                    strokeLinecap: 'round',
                  }),
                  // 箭头（上传朝上，下载朝下）
                  h('path', {
                    d: isUpload ? 'M2 4.6 L5 1.6 L8 4.6' : 'M2 7.4 L5 10.4 L8 7.4',
                    fill: 'none',
                    stroke: 'currentColor',
                    strokeWidth: '1.5',
                    strokeLinecap: 'round',
                    strokeLinejoin: 'round',
                  })
                )
              )
            }

            function stateText(job) {
              var s = String(job.state || '')
              if (s === 'done') return t('jobDone')
              if (s === 'error') return t('jobFailed')
              if (s === 'cancelled' || s === 'canceled') return t('jobCancelled')
              if (s === 'queued') return t('jobQueued')
              if (s === 'scan') return t('jobScanning')
              return t('jobRunning')
            }

            function progressText(job) {
              var totalBytes = Number(job.total) || 0
              var doneBytes = Number(job.done) || 0
              if (totalBytes > 0) {
                return formatBytes(doneBytes) + ' / ' + formatBytes(totalBytes) +
                  ' · ' + Math.min(100, Math.round((doneBytes / totalBytes) * 100)) + '%'
              }
              return formatBytes(doneBytes)
            }

            /**
             * 这条记录能不能「定位」，以及点了该干什么。
             *
             *   · 下载类（download / download-folder）→ 本机有落点：
             *     交给宿主在资源管理器里选中它（POST /reveal）。
             *   · 上传类（upload / upload-folder）→ 网盘那边有父目录：
             *     把面板切到那个目录，用户就在文件列表里看到它。
             *
             * 传过来之前先看任务里有没有记下位置 —— 老版本留下的记录没有这些字段，
             * 那种就干脆不显示按钮，别给一个点了会报错的入口。
             */
            function revealKindOf(job) {
              var s = String(job && job.kind ? job.kind : '')
              var isUpload = s.indexOf('upload') === 0
              var isDownload = s.indexOf('download') === 0
              if (!isUpload && !isDownload) return ''
              if (isDownload) {
                // 记过本机落点就显示按钮：文件还在 → canRevealLocal=true，点开资源管理器；
                // 文件已经被移走 → canRevealLocal=false，点了明确告诉用户「无法定位」。
                // 完全没记过位置的老记录才不显示（那种点了必然报错，纯粹是坑）。
                return job && job.hasLocalPath ? 'local' : ''
              }
              return job && job.parentFileId ? 'remote' : ''
            }

            /**
             * 定位到网盘里的那个目录（上传记录）。
             *
             * 🔴 0.4.5 第 1 条：**必须重建完整路径，不能再「只放一级、其余退回根」。**
             *
             * 老实现的问题是：上传记录里的 `parentPath` 经常是 null（老记录 / 拖拽上传），
             * 于是这里只能 setStack([]) 退回根目录 —— 照片其实在
             * `/Windows/实验/数字图像实验/第一周实验结果` 里，点「定位」却跳回 `/`，
             * 用户看到的现象就是「传输记录里定位不到上传的图片」。
             *
             * 现在宿主会在 `/transfers/check` 里用 BFS 反查出完整 trail
             * （每一级都带真实 fileId），这里照着把 stack 整条铺出来：
             * 面包屑是完整的，左树也会跟着展开到那一级。
             *
             * 兜底顺序：trail（最准）→ parentPath 字符串拆段（只有名字、没有中间层 id）→ 根。
             */
            function revealRemoteJob(job, located) {
              var parentId = job && job.parentFileId ? String(job.parentFileId) : ''
              if (!parentId) {
                showHistoryNotice(t('revealUnavailable'), true)
                return
              }
              closeHistory()

              // 1) 宿主反查出来的完整 trail：每一级都有 id，直接整条铺
              var trail = located && Array.isArray(located.trail) ? located.trail : null
              if (trail && trail.length) {
                setStack(trail.map(function (entry) {
                  return { id: String(entry.id), name: String(entry.name) }
                }))
                showNotice(t('revealUploadDone', { path: located.path || parentId }), NOTICE_LINGER_MS)
                clearListingCache()
                return
              }

              // 2) 没有 trail：至少把 parentPath 的字面路径铺出来（末级用真实 id）
              if (parentId === parentIdOf()) {
                showNotice(t('revealUploadHere', { path: currentDirPath() }), NOTICE_LINGER_MS)
                clearListingCache()
                reload()
                return
              }
              var path = (located && typeof located.path === 'string' && located.path) ||
                (job && typeof job.parentPath === 'string' ? job.parentPath.trim() : '')
              var segments = path.split('/').filter(function (part) { return part !== '' })
              if (parentId === '/' || segments.length === 0) {
                setStack([])
              } else {
                // 中间层的 id 拿不到，只能铺「末级」这一段（点「/」仍然回得去根）
                setStack([{ id: parentId, name: segments[segments.length - 1] }])
              }
              showNotice(t('revealUploadDone', { path: path || parentId }), NOTICE_LINGER_MS)
              clearListingCache()
            }

            /**
             * 点「定位」（0.4.0，0.4.4 调整提示位置）。
             *
             * 上传记录：先让宿主复核「这个文件还在原来的目录吗」——
             * 用户要求「如果上传的文件移动了位置就显示无法定位」。
             * 下载记录：宿主自己复核本机文件还在不在，不在就回 400 + 明确文案。
             *
             * ⚠️ 宿主是老版本（没有 /transfers/check）时降级：
             *   · 上传记录 → 直接切目录（老宿主只能做到这一步）；
             *   · 下载记录 → 照常调 /reveal，由老宿主的 existsSync 兜底报错。
             * 绝不让用户看到裸的 HTTP 404。
             *
             * 🔴 0.4.4 第 2 条：**失败提示必须显示在传输记录页面里**。
             *
             * 以前这里所有失败都调 showNotice()，而它渲染的是 `.mc-exBanner` ——
             * 那是文件区（列表上方）的横幅，被这个弹层整个盖住。用户看到的现象就是
             * 「定位失败的提示跑到名称下面去了」/根本看不见。
             *
             * 现在失败走 showHistoryNotice()（显示在页签下面、弹层内部），
             * 成功则是「切到网盘目录」这种动作本身能看见结果，仍然用原来的方式。
             */
            function revealJob(job) {
              if (!job || !job.id) return
              var kind = revealKindOf(job)
              showHistoryNotice('', false)
              if (kind !== 'local' && kind !== 'remote') {
                showHistoryNotice(t('revealUnavailable'), true)
                return
              }
              setRevealBusy(job.id)
              if (kind === 'remote') {
                return detectHostCapabilities()
                  .then(function (caps) {
                    // 老宿主没有复核接口：直接切过去，不为难用户。
                    if (!caps.locatable) {
                      setRevealBusy('')
                      revealRemoteJob(job, null)
                      return
                    }
                    return api
                      .checkLocatable(job.id)
                      .then(function (doc) {
                        setRevealBusy('')
                        if (!doc || doc.ok === false || doc.canReveal === false) {
                          showHistoryNotice(t('historyRevealRemoteMoved'), true)
                          return
                        }
                        // 宿主会带回 path / trail，用来铺完整面包屑
                        revealRemoteJob(job, doc)
                      })
                      .catch(function (failure) {
                        setRevealBusy('')
                        logWarn('check locatable failed', failure)
                        showHistoryNotice(messageOf(failure) || t('revealUnavailable'), true)
                      })
                  })
              }
              api.reveal(job.id)
                .then(function (doc) {
                  setRevealBusy('')
                  if (doc && doc.ok === false) {
                    showHistoryNotice(doc.error || t('revealUnavailable'), true)
                    return
                  }
                  // 资源管理器已经被拉起来了，这里不用再刷界面。
                })
                .catch(function (failure) {
                  setRevealBusy('')
                  // 宿主会把「文件已被移动/删除」这种话说清楚，直接用它的文案。
                  var text = messageOf(failure) || t('revealUnavailable')
                  showHistoryNotice(/无法定位|移动|删除/.test(text) ? text : t('historyRevealMoved'), true)
                  logWarn('reveal failed', failure)
                })
            }

            /**
             * 删掉一条传输记录（0.4.7）。
             *
             * 🔴 删的是**记录**，不是文件。确认框里也把这句话写出来了，
             * 免得用户以为点了会把网盘里的文件删掉。
             *
             * 正在跑的任务不允许删：宿主那边会拒，这里先拦一道，
             * 并把原因说清楚（「先取消再删记录」）。
             */
            function removeOneRecord(job) {
              if (!job || !job.id) return
              if (isJobActive(job)) {
                showHistoryNotice(t('historyRemoveRunning'), true)
                return
              }
              if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
                if (!window.confirm(t('historyRemoveOneConfirm', { name: job.label || job.id }))) return
              }
              setHistoryBusy(true)
              showHistoryNotice('', false)
              api.removeTransfer(job.id)
                .then(function () {
                  setHistoryBusy(false)
                  showHistoryNotice(t('historyRemoveOneDone'), false)
                  var current = historyStateFor(family)
                  setHistoryStateFor(family, {
                    items: (current.items || []).filter(function (row) { return row && row.id !== job.id }),
                    total: Math.max(0, (Number(current.total) || 0) - 1),
                    offset: Math.max(0, (Number(current.offset) || 0) - 1),
                    loading: false,
                    error: '',
                  })
                  // 另一页签的计数也跟着少一个，免得页签上的数字对不上
                  var other = family === 'upload' ? 'download' : 'upload'
                  var otherState = historyStateFor(other)
                  if (Array.isArray(otherState.items) && otherState.items.length) {
                    patchHistoryState(other, {
                      items: otherState.items.filter(function (row) { return row && row.id !== job.id }),
                      total: Math.max(0, (Number(otherState.total) || 0) - 1),
                    })
                  }
                  return fetchTransfers()
                })
                .catch(function (failure) {
                  setHistoryBusy(false)
                  showHistoryNotice(messageOf(failure) || t('actFailed', { detail: '' }), true)
                  logWarn('remove transfer record failed', failure)
                })
            }

            /**
             * 一键删掉当前页签的全部记录（0.4.7）。
             *
             * 只删这一个 family（上传页就只删上传记录），另一页不受影响。
             * 同样：只删记录，文件一个都不动。
             */
            function clearCurrentTabRecords() {
              var list = (historyStateFor(family).items || []).filter(function (row) {
                return row && !isJobActive(row)
              })
              if (!list.length) {
                showHistoryNotice(t('historyClearTabNone', { family: familyLabel() }), true)
                return
              }
              if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
                if (!window.confirm(t('historyClearTabConfirm', {
                  count: Number(historyStateFor(family).total) || list.length,
                  family: familyLabel(),
                }))) return
              }
              setHistoryBusy(true)
              showHistoryNotice('', false)
              api.clearTransfers(family)
                .then(function (doc) {
                  setHistoryBusy(false)
                  var removed = Number(doc && doc.removed) || 0
                  showHistoryNotice(t('historyClearTabDone', { count: removed, family: familyLabel() }), false)
                  setHistoryStateFor(family, { items: [], total: 0, offset: 0, loading: false, error: '' })
                  return fetchTransfers()
                })
                .catch(function (failure) {
                  setHistoryBusy(false)
                  showHistoryNotice(messageOf(failure) || t('actFailed', { detail: '' }), true)
                  logWarn('clear transfer records failed', failure)
                })
            }

            /** 当前页签的中文名（给提示文案用）。 */
            function familyLabel() {
              return family === 'upload' ? t('historyFamilyUpload') : t('historyFamilyDownload')
            }

            function renderItem(job) {
              var isErr = job.state === 'error'
              var isDone = job.state === 'done'
              var running = isJobActive(job)
              var totalBytes = Number(job.total) || 0
              var pct = totalBytes > 0 ? Math.min(100, ((Number(job.done) || 0) / totalBytes) * 100) : 0
              var revealKind = isDone || isErr ? revealKindOf(job) : ''
              var revealBusyHere = revealBusy === job.id
              return h('div', { className: 'mc-exHistItem', key: job.id },
                h('div', { className: 'mc-exHistRow' },
                  h('span', { className: 'mc-exHistIcon' }, kindIcon(job.kind)),
                  h('span', { className: 'mc-exHistName', title: job.label || '' }, job.label || '—'),
                  h('span', {
                    className: 'mc-exHistState' + (isErr ? ' mc-exHistStateErr' : isDone ? ' mc-exHistStateOk' : ''),
                  }, stateText(job))
                ),
                h('div', { className: 'mc-exHistMeta' },
                  h('span', {}, progressText(job)),
                  h('span', {}, formatDateTime(job.finishedAt || job.startedAt))
                ),
                running
                  ? h('div', { className: 'mc-exHistBar' },
                      h('div', { className: 'mc-exHistBarFill', style: { width: pct.toFixed(1) + '%' } })
                    )
                  : null,
                isErr && job.error
                  ? h('div', { className: 'mc-exHistErr', title: String(job.error) }, String(job.error))
                  : null,
                /**
                 * 记录底部：左边「定位」，右边「删除这条记录」（0.4.7）。
                 *
                 * 注意「删除」永远有这个按钮（不管有没有定位按钮），
                 * 因为用户清的是记录，跟文件在不在没关系。
                 * 正在跑的任务把按钮置灰，title 里说明先取消。
                 */
                h('div', { className: 'mc-exHistFoot' },
                  revealKind
                    ? h('button', {
                        type: 'button',
                        className: 'mc-exHistReveal',
                        disabled: revealBusyHere,
                        title: revealKind === 'local' ? t('historyRevealDown') : t('historyRevealUp'),
                        onClick: function (event) {
                          if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                          revealJob(job)
                        },
                      },
                        h('span', { className: 'mc-exHistRevealIcon' },
                          h('svg', { viewBox: '0 0 10 10', width: 9, height: 9, 'aria-hidden': 'true' },
                            h('path', {
                              d: 'M2 5 h6 M5.4 2.4 L8 5 L5.4 7.6',
                              fill: 'none',
                              stroke: 'currentColor',
                              strokeWidth: '1.4',
                              strokeLinecap: 'round',
                              strokeLinejoin: 'round',
                            })
                          )
                        ),
                        revealBusyHere ? t('historyRevealMoving') : t('historyReveal')
                      )
                    : null,
                  h('button', {
                    type: 'button',
                    className: 'mc-exHistRemove',
                    disabled: running || historyBusy,
                    title: running ? t('historyRemoveRunning') : t('historyRemoveOne'),
                    'aria-label': t('historyRemoveOne'),
                    onClick: function (event) {
                      if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                      removeOneRecord(job)
                    },
                  },
                    h('span', { className: 'mc-exHistRevealIcon' },
                      h('svg', { viewBox: '0 0 10 10', width: 9, height: 9, 'aria-hidden': 'true' },
                        h('path', {
                          d: 'M2.5 2.5 L7.5 7.5 M7.5 2.5 L2.5 7.5',
                          fill: 'none',
                          stroke: 'currentColor',
                          strokeWidth: '1.5',
                          strokeLinecap: 'round',
                        })
                      )
                    ),
                    t('menuRemove')
                  )
                )
              )
            }

            /** 一个页签按钮。 */
            function renderHistoryTab(id, label, count) {
              var active = family === id
              return h('button', {
                key: 'hist-tab-' + id,
                type: 'button',
                role: 'tab',
                'aria-selected': active ? 'true' : 'false',
                className: 'mc-tab mc-exHistTab' + (active ? ' mc-tabActive' : ''),
                onClick: function () { switchHistoryTab(id) },
              }, label + (count > 0 ? ' · ' + count : ''))
            }

            var body
            if (state && state.loading && !rows.length) {
              body = h('div', { className: 'mc-exHistEmpty' }, t('loading'))
            } else if (state && state.error && !rows.length) {
              body = h('div', { className: 'mc-exHistEmpty' }, state.error)
            } else if (!rows.length) {
              body = h('div', { className: 'mc-exHistEmpty' }, t('historyEmpty'))
            } else {
              body = h('div', { className: 'mc-exHistBody' },
                h('div', { className: 'mc-exHistSection' },
                  h('div', { className: 'mc-exHistSectionHead' }, t('historyCount', { count: total })),
                  rows.map(renderItem),
                  hasMore
                    ? h('div', { className: 'mc-exHistMore' },
                        h('button', {
                          type: 'button',
                          className: 'mc-btn mc-btnSmall',
                          disabled: !!(state && state.loading),
                          onClick: function () { loadHistoryPage(family, true) },
                        }, state && state.loading ? t('historyLoadMoreBusy') : t('historyLoadMore'))
                      )
                    : null
                )
              )
            }

            var uploadCount = family === 'upload' ? total : (Number(historyUpload.total) || 0)
            var downloadCount = family === 'download' ? total : (Number(historyDownload.total) || 0)

            return h('div', {
              className: 'mc-overlay',
              onMouseDown: function (event) {
                if (event.target === event.currentTarget) closeHistory()
              },
            }, h('div', { className: 'mc-panel mc-exHistPanel' },
              h('div', { className: 'mc-exModalHead' },
                h('h2', { className: 'mc-exModalTitle' }, t('historyTitle')),
                h('button', {
                  type: 'button',
                  className: 'mc-btn mc-btnSmall mc-panelClose',
                  title: t('cancel'),
                  onClick: function () { closeHistory() },
                }, '×')
              ),
              // 两个页签：上传 / 下载（用户要求分页）
              h('div', { className: 'mc-tabs mc-exHistTabs', role: 'tablist' },
                renderHistoryTab('upload', t('historyTabUpload'), uploadCount),
                renderHistoryTab('download', t('historyTabDownload'), downloadCount)
              ),
              /**
               * 0.4.4 第 2 条：定位失败的理由显示在**这个页面里**。
               *
               * 以前它走的是文件区的 showNotice（.mc-exBanner），被弹层整块盖住，
               * 用户只能看到它在名称下面闪一下。现在这条横幅就在页签正下方，
               * 点完「定位」失败会立刻在这里说明原因（文件被移动/删除、
               * 或者它在网盘里已经不在原位）。
               */
              historyNotice
                ? h('div', {
                    className: 'mc-banner ' + (historyNoticeErr ? 'mc-bannerErr' : 'mc-bannerOk') + ' mc-exHistNotice',
                    role: 'status',
                  },
                    h('span', { className: 'mc-exHistNoticeText', title: historyNotice }, historyNotice),
                    h('button', {
                      type: 'button',
                      className: 'mc-btn mc-btnSmall',
                      title: t('close'),
                      'aria-label': t('close'),
                      onClick: function () { showHistoryNotice('', false) },
                    }, '×')
                  )
                : null,
              body,
              h('div', { className: 'mc-panelFoot mc-exHistFoot2' },
                // 一键删掉**当前页签**的全部记录（0.4.7）：只删记录，不删文件。
                h('button', {
                  type: 'button',
                  className: 'mc-btn mc-btnSmall mc-btnDanger',
                  disabled: historyBusy || total === 0,
                  title: t('historyClearTab', { family: familyLabel() }),
                  onClick: clearCurrentTabRecords,
                }, t('historyClearTab', { family: familyLabel() })),
                h('span', { className: 'mc-exHistFootGap' }),
                /**
                 * 0.6.0 第 3 条：「打开下载文件所在文件夹」，点了在资源管理器里
                 * 定位到当前下载目录。
                 *
                 * 🔴 第三轮 第 1 条：用户要求「上传页面删除打开下载文件所在文件夹按钮」。
                 *
                 * 这个按钮只在**下载页签**下有意义（上传记录跟本机下载目录没有关系），
                 * 但在上传页签里也一直显示着 —— 点了会打开一个跟当前列表毫无关系的文件夹。
                 * 现在按页签条件渲染：只有 family === 'download' 才出现。
                 */
                family === 'download'
                  ? h('button', {
                      type: 'button',
                      className: 'mc-btn mc-btnSmall',
                      disabled: historyBusy,
                      title: t('historyOpenDownloadFolderHint'),
                      onClick: openDownloadFolder,
                    }, t('historyOpenDownloadFolder'))
                  : null,
                h('button', {
                  type: 'button',
                  className: 'mc-btn mc-btnSmall',
                  disabled: historyBusy,
                  title: t('historyOpenFolderHint'),
                  onClick: openTransfersFolder,
                }, t('historyOpenFolder')),
                h('button', {
                  type: 'button',
                  className: 'mc-btn mc-btnSmall',
                  disabled: !!(state && state.loading),
                  onClick: function () { loadHistoryPage(family, false) },
                }, t('refresh'))
              )
            ))
          }

          /**
           * 打开「下载文件所在文件夹」（0.6.0 第 3 条）。
           *
           * 和 openTransfersFolder 一个套路：只发「当前下载目录」这个字符串，
           * 真正 spawn explorer 的是宿主（本机路径不出接口）。
           *
           * 目录还没建出来也没关系 —— 宿主会先 mkdir 再打开（第一次点也能用）。
           */
          function openDownloadFolder() {
            if (historyBusy) return
            setHistoryBusy(true)
            /**
             * 0.6.5 问题 9：`/status` 不再回完整默认下载目录，所以 `downloadDir`
             * 刚进来时可能是空串（用户还没手选过目录）。宿主打开默认目录后会
             * 通过 `resolvedDir` 把它交回来一次（写权限路由），这里记住并写进
             * localStorage，之后下载落点 / 界面展示就都有完整路径了。
             */
            api.openDownloadFolder(downloadDir || '')
              .then(function (doc) {
                setHistoryBusy(false)
                if (doc && doc.ok === false) {
                  showHistoryNotice((doc && doc.error) || t('openDownloadFolderFailed', { detail: '' }), true)
                  return
                }
                if (doc && typeof doc.resolvedDir === 'string' && doc.resolvedDir && !downloadDir) {
                  updateDownloadDir(doc.resolvedDir)
                }
                showHistoryNotice(t('openDownloadFolderDone'), false)
              })
              .catch(function (failure) {
                setHistoryBusy(false)
                showHistoryNotice(t('openDownloadFolderFailed', { detail: messageOf(failure) }), true)
                logWarn('open download folder failed', failure)
              })
          }

          /** 打开宿主那边存传输记录的文件夹（记录永不删除，用户自己管理）。 */
          function openTransfersFolder() {
            if (historyBusy) return
            setHistoryBusy(true)
            detectHostCapabilities()
              .then(function (caps) {
                if (!caps.recordsFolder) {
                  throw new Error(t('historyOpenFolderUnsupported'))
                }
                return api.openTransfersFolder()
              })
              .then(function (doc) {
                setHistoryBusy(false)
                if (doc && doc.ok === false) {
                  setListError((doc && doc.error) || t('actFailed', { detail: '' }))
                }
              })
              .catch(function (failure) {
                setHistoryBusy(false)
                setListError(messageOf(failure))
                logWarn('open transfers folder failed', failure)
              })
          }

          /**
           * 分享弹层（0.6.0 第 6 条）。
           *
           * 用户要求：「点击分享后显示分享直链，云盘分享（你先看看能不能实现云盘分享
           * 如果可以的话，把分享设置密码时长等也加进去）」。
           *
           * 实测（真实账号）**可以**创建云盘分享，所以这里做成两步：
           *   ① 设置：要不要提取码、有效期（长期 / 1 天 / 7 天）；
           *   ② 结果：链接 + 提取码，各给一个「复制」按钮，
           *      再给一个「复制链接 + 提取码」（发微信时最常要的那个）。
           *
           * 有效期只给 1 / 7 / 长期三种 —— 网页端也只有这三个选项，
           * 而且实测传别的值会被服务端忽略（等于长期），不如不让人选。
           */
          function renderShareModal() {
            if (!shareTarget) return null
            var result = shareResult || null
            var hasLink = Boolean(result && result.url)

            var settings = !hasLink
              ? h('div', { className: 'mc-shareSettings' },
                  h('label', { className: 'mc-checkRow' },
                    h('input', {
                      type: 'checkbox',
                      checked: shareWithPwd === true,
                      onChange: function (event) { setShareWithPwd(event.target.checked === true) },
                    }),
                    h('span', { className: 'mc-checkText' }, t('shareWithPassword'))
                  ),
                  h('div', { className: 'mc-shareField' },
                    h('span', { className: 'mc-label' }, t('shareValidFor')),
                    h('div', { className: 'mc-shareOptions' },
                      [-1, 1, 7].map(function (days) {
                        var label = days === -1 ? t('shareLongTerm') : (days === 1 ? t('shareOneDay') : t('shareSevenDays'))
                        return h('button', {
                          key: 'days' + days,
                          type: 'button',
                          className: 'mc-shareOption' + (Number(shareDays) === days ? ' mc-shareOptionOn' : ''),
                          onClick: function () { setShareDays(days) },
                        }, label)
                      })
                    )
                  )
                )
              : null

            var resultBlock = hasLink
              ? h('div', { className: 'mc-shareResult' },
                  h('div', { className: 'mc-shareField' },
                    h('span', { className: 'mc-label' }, t('shareLink')),
                    h('div', { className: 'mc-shareCopyRow' },
                      h('input', {
                        className: 'mc-input',
                        type: 'text',
                        readOnly: true,
                        value: String(result.url || ''),
                        onFocus: function (event) {
                          try { event.target.select() } catch (failure) { /* 选不中就算了 */ }
                        },
                      }),
                      h('button', {
                        type: 'button',
                        className: 'mc-btn mc-btnSmall',
                        onClick: function () { copyShareText(false) },
                      }, t('shareCopyLink'))
                    )
                  ),
                  h('div', { className: 'mc-shareField' },
                    h('span', { className: 'mc-label' }, t('shareExtractCode')),
                    h('div', { className: 'mc-shareCopyRow' },
                      h('input', {
                        className: 'mc-input',
                        type: 'text',
                        readOnly: true,
                        value: result.code ? String(result.code) : t('shareNoPassword'),
                      })
                    )
                  ),
                  h('div', { className: 'mc-cardActions' },
                    h('button', {
                      type: 'button',
                      className: 'mc-btn mc-btnSmall mc-btnPrimary',
                      onClick: function () { copyShareText(true) },
                    }, t('shareCopyAll'))
                  )
                )
              : null

            var overlay = h('div', {
              className: 'mc-overlay',
              onMouseDown: function (event) {
                if (event && event.target !== event.currentTarget) return
                closeShare()
              },
            },
              h('div', { className: 'mc-panel', role: 'dialog', 'aria-modal': 'true' },
                h('div', { className: 'mc-panelHead' },
                  h('h2', { className: 'mc-panelTitle' }, t('shareTitle')),
                  h('button', {
                    type: 'button',
                    className: 'mc-btn mc-panelClose',
                    title: t('close'),
                    'aria-label': t('close'),
                    onClick: closeShare,
                  }, '✕')
                ),
                h('p', { className: 'mc-hint' }, t('shareSubtitle', { name: shareTarget.name })),
                settings,
                resultBlock,
                shareError ? h('div', { className: 'mc-banner mc-bannerErr' }, shareError) : null,
                h('p', { className: 'mc-formNote' },
                  shareWithPwd
                    ? '链接 + 提取码一起发给对方即可；提取码也可以单独发。'
                    : '公开链接，任何拿到链接的人都能打开。'
                ),
                /**
                 * 0.6.1 另注：分享没有列表 / 撤销入口，提前取消只能去网页端。
                 * 在结果页直接写出来，省得用户在这个面板里找。
                 */
                hasLink ? h('p', { className: 'mc-formNote' }, t('shareCancelHint')) : null,
                h('div', { className: 'mc-panelFoot' },
                  hasLink
                    ? h('button', {
                        type: 'button',
                        className: 'mc-btn',
                        onClick: function () { setShareResult(null); setShareError('') },
                      }, t('shareCreate'))
                    : h('button', {
                        type: 'button',
                        className: 'mc-btn mc-btnPrimary',
                        disabled: shareBusy,
                        onClick: submitShare,
                      }, shareBusy ? t('shareBusy') : t('shareCreate')),
                  h('button', { type: 'button', className: 'mc-btn', onClick: closeShare }, t('close'))
                )
              )
            )
            return portalToBody(overlay)
          }

          /**
           * 0.6.8 新功能：「分享给我的」页里的「粘贴分享链接 → 查看 → 选择保存位置」面板。
           * 只在这一页展示；查看结果给复选框（默认全选），底部选根目录后可逐级选子文件夹。
           */
          function renderShareIncomingPanel() {
            if (shareListType !== 2) return null
            var entries = shareInfo && Array.isArray(shareInfo.entries) ? shareInfo.entries : []
            var rows = entries.map(function (entry) {
              var checked = shareSelection[entry.id] === true
              return h('label', { key: 'sv-' + entry.id, className: 'mc-checkRow mc-shareViewRow' },
                h('input', {
                  type: 'checkbox',
                  checked: checked,
                  onChange: function () { toggleShareEntry(entry.id) },
                }),
                h('span', { className: 'mc-checkText' },
                  (entry.type === 'folder' ? '📁 ' : '📄 ') + String(entry.name || entry.id) +
                  (entry.type === 'file' && Number(entry.size) > 0 ? ' · ' + formatBytes(Number(entry.size)) : '')
                )
              )
            })
            return h('div', { className: 'mc-shareIncoming' },
              h('div', { className: 'mc-shareField' },
                h('span', { className: 'mc-label' }, t('shareLinkInputLabel')),
                h('div', { className: 'mc-shareCopyRow' },
                  h('input', {
                    className: 'mc-input',
                    type: 'text',
                    spellCheck: false,
                    placeholder: t('shareLinkInputPlaceholder'),
                    value: shareLinkInput,
                    onChange: function (event) { setShareLinkInput(event.target.value) },
                    onKeyDown: onEnterKey(viewShareLink),
                  }),
                  h('button', {
                    type: 'button',
                    className: 'mc-btn mc-btnSmall mc-btnPrimary',
                    disabled: shareViewBusy,
                    onClick: viewShareLink,
                  }, shareViewBusy ? t('shareLinkViewing') : t('shareLinkView'))
                )
              ),
              shareViewError ? h('div', { className: 'mc-banner mc-bannerErr' }, shareViewError) : null,
              shareInfo ? h('div', {},
                h('p', { className: 'mc-hint' },
                  (shareInfo.name ? String(shareInfo.name) + ' · ' : '') +
                  t('shareInfoCount', { count: String(entries.length) })),
                entries.length
                  ? h('div', { className: 'mc-shareResult mc-shareListScroll mc-shareViewList' }, rows)
                  : h('p', { className: 'mc-hint' }, t('shareListEmptyIncoming')),
                h('div', { className: 'mc-shareField' },
                  h('span', { className: 'mc-label' }, t('shareSaveTo', { path: String(shareSaveTargetName || shareSaveTargetId || '/') }))
                ),
                // 「选择文件夹」和「保存选项」分开放、留出明显间距，并加大按钮
                h('div', {
                  className: 'mc-shareSaveActions',
                  style: { display: 'flex', gap: '16px', flexWrap: 'wrap', marginTop: '10px', alignItems: 'center' },
                },
                  h('button', {
                    type: 'button',
                    className: 'mc-btn',
                    style: { padding: '9px 22px', fontSize: '14px' },
                    disabled: shareSaveBusy,
                    onClick: openShareSaveFolderPicker,
                  }, t('shareChooseFolder')),
                  h('button', {
                    type: 'button',
                    className: 'mc-btn mc-btnPrimary',
                    style: { padding: '9px 26px', fontSize: '14px' },
                    disabled: shareSaveBusy,
                    onClick: submitShareSave,
                  }, shareSaveBusy ? t('shareSaving') : t('shareSaveSelected'))
                ),
                shareSaveError ? h('div', { className: 'mc-banner mc-bannerErr' }, shareSaveError) : null,
                shareSaveNotice ? h('div', { className: 'mc-banner' }, shareSaveNotice) : null
              ) : null
            )
          }

          /** 0.6.5 问题 8：「我的分享」弹层（列表 + 逐条取消）。 */
          function renderShareListModal() {
            if (!shareListOpen) return null
            var rows = Array.isArray(shareListRows) ? shareListRows : []
            var tabs = h('div', { className: 'mc-shareOptions' },
              h('button', {
                type: 'button',
                className: 'mc-shareOption' + (shareListType === 1 ? ' mc-shareOptionOn' : ''),
                onClick: function () { loadShareList(1) },
              }, t('shareListOutgoing')),
              h('button', {
                type: 'button',
                className: 'mc-shareOption' + (shareListType === 2 ? ' mc-shareOptionOn' : ''),
                onClick: function () { loadShareList(2) },
              }, t('shareListIncoming'))
            )
            // 0.6.8：「分享给我的」页顶部的「粘贴链接查看 + 转存」面板
            var incomingPanel = renderShareIncomingPanel()
            var body = shareListBusy && rows.length === 0
              ? h('p', { className: 'mc-hint' }, t('shareListLoading'))
              : rows.length === 0
                ? h('p', { className: 'mc-hint' }, t(shareListType === 2 ? 'shareListEmptyIncoming' : 'shareListEmpty'))
                : h('div', { className: 'mc-shareResult mc-shareListScroll' },
                    rows.map(function (row) {
                      var key = String(row.linkId || row.url || row.name || '')
                      var cancelling = shareCancelBusy === row.linkId
                      // 只有「我分享的」才能取消；别人分享给我的走退出分享，这里不提供
                      var canCancel = shareListType === 1 && Boolean(row.linkId) && row.active !== false
                      return h('div', { key: 'share-' + key, className: 'mc-shareField' },
                        h('span', { className: 'mc-label' }, String(row.name || row.linkId || '')),
                        h('input', {
                          className: 'mc-input',
                          type: 'text',
                          readOnly: true,
                          value: String(row.url || ''),
                          onFocus: function (event) {
                            try { event.target.select() } catch (failure) { /* 选不中就算了 */ }
                          },
                        }),
                        h('div', { className: 'mc-shareCopyRow' },
                          h('span', { className: 'mc-hint' },
                            (row.withPassword && row.code ? t('shareExtractCode') + '：' + row.code + ' · ' : '') +
                            shareExpiryText(row)
                          ),
                          h('button', {
                            type: 'button',
                            className: 'mc-btn mc-btnSmall',
                            onClick: function () {
                              var text = String(row.url || '')
                              if (!text) {
                                setShareListError(t('shareCopyEmpty'))
                                return
                              }
                              if (row.withPassword && row.code) text += '\n' + t('shareExtractCode') + '：' + row.code
                              copyTextToClipboard(text).then(function () {
                                // 0.6.6：这是弹层里的提示，不能写到主面板的 notice（会被遮罩挡住、看不见）
                                setShareListNotice(t('shareCopied'))
                                setShareListError('')
                              }, function (failure) {
                                setShareListError(t('shareCopyFailed', { detail: messageOf(failure) }))
                              })
                            },
                          }, t('shareCopyLink')),
                          canCancel
                            ? h('button', {
                                type: 'button',
                                className: 'mc-btn mc-btnSmall',
                                disabled: cancelling,
                                onClick: function () { cancelShareRow(row) },
                              }, cancelling ? t('shareCancelBusy') : t('shareCancel'))
                            : null
                        )
                      )
                    })
                  )
            /**
             * 还有没拉完的：服务端总数 > 本次已拉取的原始条数。
             * busy 时按钮不消失（只禁用 + 换文案），免得点一下界面「跳」一下。
             */
            var loadedRaw = Number(shareListLoadedRef.current) || rows.length
            var hasMore = rows.length > 0 && shareListTotal > loadedRaw
            var totalHint = shareListTotal > 0
              ? h('span', { className: 'mc-hint' }, t('shareListTotal', { total: String(shareListTotal) }))
              : null
            var overlay = h('div', {
              className: 'mc-overlay',
              onMouseDown: function (event) {
                if (event && event.target !== event.currentTarget) return
                closeShareList()
              },
            },
              h('div', { className: 'mc-panel', role: 'dialog', 'aria-modal': 'true' },
                h('div', { className: 'mc-panelHead' },
                  h('h2', { className: 'mc-panelTitle' }, t('shareListTitle')),
                  h('button', {
                    type: 'button',
                    className: 'mc-btn mc-panelClose',
                    title: t('close'),
                    'aria-label': t('close'),
                    onClick: closeShareList,
                  }, '✕')
                ),
                tabs,
                incomingPanel,
                totalHint,
                shareListError ? h('div', { className: 'mc-banner mc-bannerErr' }, shareListError) : null,
                shareListNotice ? h('div', { className: 'mc-banner' }, shareListNotice) : null,
                body,
                hasMore
                  ? h('div', { className: 'mc-shareListMore' },
                      h('button', {
                        type: 'button',
                        className: 'mc-btn mc-btnSmall',
                        disabled: shareListBusy,
                        onClick: function () { loadShareList(shareListType, true) },
                      }, shareListAppending ? t('shareListMoreBusy') : t('shareListMore', { shown: String(rows.length), total: String(shareListTotal) }))
                    )
                  : null,
                h('div', { className: 'mc-panelFoot' },
                  h('button', {
                    type: 'button',
                    className: 'mc-btn mc-btnSmall',
                    disabled: shareListBusy,
                    onClick: function () { loadShareList(shareListType) },
                  }, t('shareListRefresh')),
                  h('button', { type: 'button', className: 'mc-btn', onClick: closeShareList }, t('close'))
                )
              )
            )
            return portalToBody(overlay)
          }

          /** 下载目录弹层：手填 + 系统选择目录。 */
          function renderDirModal() {
            if (!dirModal) return null
            var body = h('div', { className: 'mc-panel' },
              h('div', { className: 'mc-exModalHead' },
                h('h2', { className: 'mc-exModalTitle' }, t('downloadDir')),
                h('button', {
                  type: 'button',
                  className: 'mc-btn mc-btnSmall mc-panelClose',
                  title: t('cancel'),
                  onClick: closeDirModal,
                }, '×')
              ),
              h('div', { className: 'mc-exModalRow' },
                h('input', {
                  className: 'mc-input',
                  type: 'text',
                  spellCheck: false,
                  autoComplete: 'off',
                  value: dirDraft,
                  placeholder: 'D:\\Downloads',
                  'aria-label': t('downloadDir'),
                  onChange: function (event) { setDirDraft(event.target.value) },
                  onKeyDown: onEnterKey(saveDownloadDir),
                }),
                h('button', {
                  type: 'button',
                  className: 'mc-btn mc-btnSmall',
                  disabled: dirPickBusy,
                  onClick: pickDownloadDir,
                }, dirPickBusy ? t('loading') : t('chooseDir'))
              ),
              h('p', { className: 'mc-exModalNote' }, t('downloadDirHint')),
              dirError ? h('div', { className: 'mc-banner mc-bannerErr' }, dirError) : null,
              h('div', { className: 'mc-panelFoot' },
                h('button', {
                  type: 'button',
                  className: 'mc-btn mc-btnPrimary',
                  onClick: saveDownloadDir,
                }, t('save')),
                h('button', {
                  type: 'button',
                  className: 'mc-btn',
                  onClick: function () {
                    // 0.6.5 问题 9：只回末级名时清空草稿（空 = 用宿主默认目录）
                    setDirDraft(status && typeof status.defaultDownloadDir === 'string' ? status.defaultDownloadDir : '')
                  },
                }, t('resetDefault')),
                h('button', {
                  type: 'button',
                  className: 'mc-btn',
                  onClick: closeDirModal,
                }, t('cancel'))
              )
            )
            return h('div', {
              className: 'mc-overlay',
              onMouseDown: function (event) {
                if (event.target === event.currentTarget) closeDirModal()
              },
            }, body)
          }

          // ------------------------------------------------------ 文件浏览
          /**
           * 面包屑。
           *
           * ⚠️ 根节点的**显示名**和它的 **id** 是两件事：
           *   · id 永远是 '/'（所有接口都按它定位，改不得）；
           *   · 显示名 0.6.0 起改成「中国移动云盘」（用户第 8 条：总文件夹名字从 / 改成中国移动云盘）。
           *
           * 分隔符仍然只在两段之间出现，所以不会再拼成 `//windows/实验`
           * 那种双斜杠（0.4.x 用 t('root')='根目录' 时踩过）。
           */
          function renderCrumbs() {
            var crumbs = [
              h('button', {
                key: 'root',
                className: 'mc-crumb',
                // 悬停提示仍然给真实路径，用户想知道 id 时也能看到
                title: '/',
                onClick: goRoot,
              }, t('rootName')),
            ]
            for (var i = 0; i < stack.length; i += 1) {
              crumbs.push(h('span', { key: 'sep' + i, className: 'mc-crumbSep' }, '/'))
              crumbs.push(h('button', {
                key: 'crumb' + i,
                className: 'mc-crumb',
                title: stack[i].name,
                onClick: (function (index) {
                  return function () { goCrumb(index) }
                })(i),
              }, stack[i].name))
            }
            return h('nav', {
              className: 'mc-crumbs',
              title: t('rootName') + (stack.length ? '/' + stack.map(function (s) { return s.name }).join('/') : ''),
            }, crumbs)
          }

// ------------------------------------------------------ 下载目录 / 上传 / 传输
          /**
           * 这一行是「下载」还是「上传」—— 全卡片的唯一判据（0.6.2 第 1 条）。
           *
           * 三层兜底，任何一层有信息就不会说错话：
           *   1. `dir`（起这一行的人明确标的方向，最权威）；
           *   2. `kind`（轮询从宿主任务灌回来的 kind，upload* / download*）；
           *   3. 都没有 → 当上传（历史上这张卡只服务上传）。
           *
           * 为什么非要单独一个函数：0.6.0 的 bug 就是「标题和每行文案各判一次、
           * 有一处忘了判」，结果下载显示成「上传 / 已上传」。判据只留一份，就不会漏。
           */
          function urlLineIsDown(entry) {
            if (!entry) return false
            if (entry.dir === 'down') return true
            if (entry.dir === 'up') return false
            return entry.kind === 'download'
          }

          /**
           * 进度卡里的「阶段」文案。
           *
           * 直接复用 PHASE_KEYS（宿主任务的 phase 原值 → 词条），这样卡片和传输记录页
           * 说的是同一套话。两个例外：
           *   · stage='browser' → 这一段是「浏览器 → 宿主」，宿主还没有任务可看；
           *   · phase 为空 / 认不出 → 给「准备中」，不要留空白让人以为卡死了。
           */
          function lineStageText(entry) {
            if (!entry) return ''
            if (entry.state === 'done') return t(urlLineIsDown(entry) ? 'lineDoneDown' : 'lineDoneUp')
            if (entry.state === 'error') return t('lineFailed')
            if (entry.stage === 'browser') return t('lineBrowserUp')
            var key = PHASE_KEYS[String(entry.phase || '')]
            if (key) return t(key)
            return t('linePreparing')
          }

          /**
           * 进度行第二行的「真实传输情况」（0.6.2 第 2 条）。
           *
           * 和传输记录页（renderHistoryModal → progressText）对齐：都是
           * 「已传 / 总量 · 速率 · 剩余」，区别只是这里用 11px 单行小字。
           *
           * 三件事都只在**有数据**时才写：
           *   · 总量为 0（服务端还在打包 / 浏览器还没报 total）→ 只写已传字节；
           *   · 速率为 0（刚开始 / 已结束）→ 不写，避免「0 B/s」看着像卡死；
           *   · 剩余时间算不出 → 不写。
           */
          function lineMetaText(entry) {
            if (!entry) return ''
            var parts = [lineStageText(entry)]
            var done = Math.max(0, Number(entry.doneBytes) || 0)
            var total = Math.max(0, Number(entry.totalBytes) || 0)
            if (total > 0) {
              parts.push(formatBytes(done) + ' / ' + formatBytes(total))
            } else if (done > 0) {
              parts.push(formatBytes(done))
            }
            var speed = formatSpeed(entry.speed)
            if (speed && entry.state !== 'done' && entry.state !== 'error') parts.push(speed)
            var eta = formatEta(entry.eta)
            if (eta && entry.state !== 'done' && entry.state !== 'error') {
              parts.push(t('etaLeft', { time: eta }))
            }
            if (entry.state === 'error' && entry.error) parts.push(String(entry.error))
            return parts.join(' · ')
          }

          /** 拖拽上传的逐文件进度行（浏览器 → Host 这一段）。 */
          function renderUrlLines() {
            if (!urlItems || urlItems.length === 0) return null
            return h('div', { className: 'mc-urlLines' }, urlItems.map(function (entry) {
              var percent = Math.min(100, Math.max(0, Number(entry.percent) || 0))
              var failed = entry.state === 'error'
              /**
               * 🔴 第三轮 第 2 条：文案按**方向**取，不能再一律说「上传」。
               * 下载的时候写「上传中 / 已上传」是在说假话。
               *
               * 🔴 0.6.2 第 1 条（用户报「下载文件为什么右上角弹窗显示上传」）：
               * 方向在源码里已经分开过（0.6.1 的 dir 字段），但装到本机的那份是旧的，
               * 卡片标题还写死 t('upload')、每行写死 urlUploading/urlUploadDone。
               * 这次把方向的判定做成三层兜底，任何一层有信息就不会说错话：
               *   · 有 dir 就按 dir；
               *   · 没有 dir 但挂了 jobId，就按宿主任务的 kind 判（upload* / download*）；
               *   · 两边都没有才当上传（历史行都是上传来的）。
               */
              var isDown = urlLineIsDown(entry)
              var label = entry.state === 'done'
                ? t(isDown ? 'urlDownloadDone' : 'urlUploadDone', { name: entry.name })
                : failed
                  ? entry.name
                  : t(isDown ? 'urlDownloading' : 'urlUploading', { name: entry.name, percent: percent.toFixed(0) })
              var meta = lineMetaText(entry)
              /**
               * 0.6.7：删除残留被跳过时的说明（没删掉几个 / 为什么 / 大概在哪）。
               * 挂在行尾，不随 Banner 一闪而过，方便用户回头确认。
               */
              var cleanupNote = typeof entry.cleanupNote === 'string' && entry.cleanupNote ? entry.cleanupNote : ''
              /**
               * 总量还没拿到（打包中 / 还没开始）→ 进度条走不确定态，
               * 别显示一条停在 0% 的死条。已有总量就按真实百分比画。
               */
              var indeterminate = !failed && entry.state !== 'done' && !(Number(entry.totalBytes) > 0)
              /**
               * 0.6.3：「中止 / 删除」两个按钮。
               *
               * 用户要求很明确 —— **只在正在上传 / 下载的过程中**才出现：
               *   · 「中止」：这一行还在跑（`state !== 'done'` 且没失败）时给；
               *   · 「删除」：中止之后（或失败之后）**还有残留**时才给，靠宿主回的
               *     `canCleanup` 判断 —— 前端猜不了「磁盘上到底还剩什么」。
               *
               * 两个都不给的情况：传完了（没东西可中止，也没残留可删）。
               */
              var running = entry.state !== 'done' && !failed
              var cancelBusyHere = Boolean(entry.jobId && cancelBusy === entry.jobId)
              /**
               * 「中止」给不给：
               *   · 还在「浏览器 → 宿主」这一段（没有 jobId）→ 给，走 abort XHR；
               *   · 已经挂上宿主任务 → 听宿主的 `canCancel`（它才是权威）；
               *   · 宿主还没回过话（canCancel 是 undefined）→ 先给，点了宿主会说实话。
               */
              var showCancel = running && entry.state !== 'error' &&
                (entry.jobId ? entry.canCancel !== false : true)
              var showCleanup = !running && entry.canCleanup === true
              var footNodes = []
              if (showCancel) {
                footNodes.push(h('button', {
                  key: 'cancel',
                  type: 'button',
                  className: 'mc-urlLineBtn',
                  title: t('lineCancelHint'),
                  disabled: cancelBusyHere || entry.cancelRequested === true,
                  onMouseDown: function (event) {
                    // 卡片整体 pointer-events:none，按钮自己开了 auto；
                    // 但列表的「点别处取消选择」挂在 document 上，这里要拦住冒泡
                    if (event && typeof event.preventDefault === 'function') event.preventDefault()
                    if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                  },
                  onClick: function (event) {
                    if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                    cancelUrlItem(entry)
                  },
                }, entry.cancelRequested === true ? t('loading') : t('lineCancel')))
              }
              if (showCleanup) {
                footNodes.push(h('button', {
                  key: 'cleanup',
                  type: 'button',
                  className: 'mc-urlLineBtn mc-urlLineBtnDanger',
                  title: t('lineCleanupHint'),
                  disabled: cancelBusyHere,
                  onMouseDown: function (event) {
                    if (event && typeof event.preventDefault === 'function') event.preventDefault()
                    if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                  },
                  onClick: function (event) {
                    if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                    cleanupUrlItem(entry)
                  },
                }, t('lineCleanup')))
              }
              return h('div', { className: 'mc-urlLine', key: 'url' + entry.id },
                h('div', { className: 'mc-urlLineHead' },
                  h('span', { className: 'mc-urlLineName', title: entry.name }, label),
                  h('span', {
                    className: 'mc-urlLinePct' + (failed ? ' mc-urlLineErr' : ''),
                  }, failed ? '❌' : (indeterminate ? '' : percent.toFixed(0) + '%'))
                ),
                h('div', { className: 'mc-bar' + (indeterminate ? ' mc-barIndet' : '') },
                  h('div', {
                    className: 'mc-barFill',
                    style: indeterminate ? undefined : { width: percent.toFixed(0) + '%' },
                  })
                ),
                meta
                  ? h('div', {
                      className: 'mc-urlLineMeta' + (failed ? ' mc-urlLineMetaErr' : ''),
                      title: meta,
                    }, meta)
                  : null,
                footNodes.length ? h('div', { className: 'mc-urlLineFoot' }, footNodes) : null,
                cleanupNote
                  ? h('div', { className: 'mc-urlLineMeta mc-urlLineMetaErr' }, cleanupNote)
                  : null
              )
            }))
          }

          /**
           * 浮层挂到 document.body 上。
           * 插件根节点 `.mc-root` 是 overflow-y:auto 的滚动容器，直接在里面渲染 fixed 浮层
           * 会被祖先的层叠/裁剪上下文吃掉（同仓库的其他插件也踩过）。
           * 拿不到 react-dom 就退回内联。
           */
          var reactDom = null
          try {
            reactDom = require('react-dom')
          } catch (failure) {
            reactDom = null
          }

          function portalToBody(node) {
            if (reactDom && typeof reactDom.createPortal === 'function' &&
                typeof document !== 'undefined' && document && document.body) {
              return reactDom.createPortal(node, document.body)
            }
            return node
          }

          /**
           * 右侧文件区的投放蒙层（0.3.5）。
           *
           * 用户要求：把文件拖到「名称列那一条竖线右边、容量条下面」这一整块里就能上传。
           * 这块区域就是 `.mc-exMain`（列头 + 行 + 空白处都在里面），
           * 蒙层用 position:absolute 铺满它，pointer-events:none —— 只管看，不吃事件，
           * 事件由 `.mc-exMain` 自己接。
           */
          function renderListDropLayer() {
            if (!dragOver) return null
            return h('div', { className: 'mc-exDropLayer' },
              h('div', { className: 'mc-exDropCard' },
                h('div', { className: 'mc-exDropIcon' }, '⬆'),
                h('div', { className: 'mc-exDropTitle' }, t('listDropHere')),
                h('div', { className: 'mc-exDropPath', title: currentDirPath() }, currentDirPath()),
                h('div', { className: 'mc-exDropPath' }, t('listDropHint'))
              )
            )
          }

          /**
           * 拖拽上传的逐文件进度卡，钉在右侧文件区右上角。
           *
           * 以前这块在上传面板里，面板没了之后要有地方看「浏览器 → Host」这段的上行进度，
           * 所以挪到这里：绝对定位、不挡点击（pointer-events:none），传完自己消失。
           *
           * 🔴 第三轮 第 2 条：「下载时，右上角弹窗显示上传和已上传」。
           *
           * 0.6.0 让下载也复用这张卡（下载时确实会弹出来），但复用得太彻底 ——
           * 卡片标题写死成 t('upload')=「上传」，每行状态写死成 urlUploading/urlUploadDone
           * =「上传中 / 已上传」。于是**下载一个 PDF，卡片上写的是「上传 · 已上传 xxx.pdf」**，
           * 完全是在胡说。用户看到的就是这句话。
           *
           * 现在每条进度行带一个 `dir` 字段（'up' / 'down'），卡片标题和每行文案
           * 都按方向取对应的字符串：上传走「上传 / 上传中 / 已上传」，
           * 下载走「下载 / 下载中 / 已下载」。两种任务同时在跑就写「传输」，
           * 各行的文案仍然各按各的方向走。
           */
          function renderListUploadProgress() {
            if (!urlItems || urlItems.length === 0) return null
            var upCount = 0
            var downCount = 0
            for (var i = 0; i < urlItems.length; i += 1) {
              if (urlItems[i] && urlLineIsDown(urlItems[i])) downCount += 1
              else upCount += 1
            }
            var title = upCount > 0 && downCount > 0
              ? t('transfers')
              : (downCount > 0 ? t('phaseDownload') : t('phaseUpload'))
            return h('div', { className: 'mc-exDropProgress' },
              h('div', { className: 'mc-exDropProgressTitle' }, title),
              renderUrlLines()
            )
          }

// ------------------------------------------------------ 组装
          //
          // 两条完全不同的形态：
          //   · 未登录 / 首屏加载 → 原来的居中卡片流（登录页按用户要求**不改**）
          //   · 已登录         → 资源管理器（顶部栏 + 左树 + 右列表 + 底部传输条）
          if (!status && statusLoading) {
            return h('div', { className: 'mc-root' },
              h('div', { className: 'mc-loading' }, t('loading'))
            )
          }

          if (!authorized) {
            return h('div', { className: 'mc-root' },
              statusError ? h('div', { className: 'mc-banner mc-bannerErr' }, statusError) : null,
              h('div', { className: 'mc-head' },
                h('div', {},
                  h('h1', { className: 'mc-title' }, t('title')),
                  h('p', { className: 'mc-subtitle' }, t('subtitle'))
                )
              ),
              h('div', { className: 'mc-stack' }, renderAuthCard()),
              renderMenu(),
              renderMovePicker(),
              renderRenameModal()
            )
          }

          // ---- 已登录：资源管理器 ----
          /**
           * 根节点高度。
           *
           * 🔴 这里踩过大坑：CSS 的 `height:100%` 只有在**父元素有确定高度**时才生效。
           * DSH 的 view 容器不一定给高度，于是 `height:100%` 静默失效，
           * 面板按内容高度撑开 → 整个面板变成一条长页面 →
           *   · 列表内部永远滚不起来（它根本没被压缩）；
           *   · 底部进度条被推到内容最底下，要拖外层滚动条到底才看得见。
           * 这完全对得上用户看到的现象。
           *
           * 所以这里改成：挂载后**实测父容器的像素高度**，直接写死到根节点上，
           * 并用 ResizeObserver 跟随侧栏折叠/窗口缩放变化。CSS 的 100% 只当兜底。
           */
          return h('div', {
            className: 'mc-root mc-root-ide',
            ref: ideRootRef,
            /**
             * 只设 **maxHeight**，不设 height（0.6.4）。
             *
             * 实际高度由 CSS 的 `inset:0` 铺满定位祖先决定 —— 换显示器、改缩放、
             * 折叠侧栏都自动跟着变。这里只是**上限**，防止宿主的定位祖先比可视区
             * 高时面板顶出滚动条。
             *
             * 以前这里写的是 `height: ideHeight px`，那个值一旦量小就永久留白
             * （用户报的「容量条没在最下面」）。现在量偏了最多是多了个上限，
             * 不会把面板压矮。
             */
            style: ideHeight ? { height: ideHeight + 'px' } : undefined,
            /**
             * ⚠️ 这里**不要**挂 onWheel 去拦滚轮。
             *
             * 之前试过：为了不让滚动链把外层对话页带跑，在根节点上
             * stopPropagation 掐掉滚轮。结果列表直接滚不动了 ——
             * 滚动虽然主要是浏览器默认行为，但一旦中途 stopPropagation，
             * 依赖冒泡的滚动逻辑（以及某些输入法/手势路径）就断了。
             *
             * 现在改成纯 CSS 方案：所有滚动容器加 `overscroll-behavior: contain`，
             * 既能断开滚动链，又完全不干预原生滚动。
             */
          },
            h('div', { className: 'mc-explorer' },
              renderExTop(),
              // 重新授权时把登录卡以浮层形式盖上来，不打乱布局
              reauthOpen ? h('div', {
                className: 'mc-overlay',
                onMouseDown: function (event) {
                  if (event.target === event.currentTarget) setReauthOpen(false)
                },
              }, h('div', { className: 'mc-panel' },
                h('div', { className: 'mc-exModalHead' },
                  h('h2', { className: 'mc-exModalTitle' }, t('reauthorize')),
                  h('button', {
                    type: 'button',
                    className: 'mc-btn mc-btnSmall mc-panelClose',
                    title: t('cancel'),
                    onClick: function () { setReauthOpen(false) },
                  }, '×')
                ),
                renderAuthCard()
              )) : null,
              statusError ? h('div', { className: 'mc-exBanner mc-exBannerErr' }, statusError) : null,
              authError ? h('div', { className: 'mc-exBanner mc-exBannerErr' }, authError) : null,
              h('div', { className: 'mc-exBody' },
                renderExTree(),
                renderTreeSplitter(),
                renderExMain()
              ),
              /**
               * 容量条在最下面（0.6.0 第 7 条）。
               *
               * 原来它在顶部、又是顶部栏的「底线」；现在挪到外壳最后一格，
               * 变成资源管理器窗口底部那条状态栏。
               *
               * 原来这里还有一个 renderExTransfers()（底部传输进度条）——
               * 用户明确要求删掉，见那个函数的注释。
               */
              renderExQuota()
            ),
            // 浮层：菜单 / 转移 / 重命名 / 下载目录 / 历史记录 / 分享
            renderMenu(),
            renderRenameModal(),
            renderDirModal(),
            renderHistoryModal(),
            renderShareModal(),
            renderShareListModal(),
            /**
             * 0.6.8：转移/选文件夹面板放到**最后**渲染 —— 分享转存时要在「我的分享」
             * 弹层之上再开这个树面板，后渲染的 portal 才会盖在分享弹层上面
             * （同一 z-index 下后插入的 DOM 节点在上）。
             */
            renderMovePicker()
          )
        }
      }

      // ---------------------------------------------------------------- 入口
      function apply(ctx) {
        try {
          ensureStyle()

          var t = translate(ZH)
          try {
            if (ctx && ctx.locale && typeof ctx.locale.register === 'function') {
              ctx.effect(function () {
                return ctx.locale.register(NS, { zh: ZH, en: EN })
              }, 'dsh-mcloud: dictionaries')
            }
            if (ctx && ctx.locale && typeof ctx.locale.bind === 'function') {
              t = ctx.locale.bind(NS)
            }
          } catch (failure) {
            // 字典是锦上添花：拿不到就退回内置中文。
            logWarn('locale unavailable', failure)
          }

          var Panel = createPanel(t)

          /**
           * 收起/还原主输入框。
           *
           * 这个槽位只会渲染当前选中的那个页签，组件挂载即代表「本页签被选中」；
           * 所以本组件一挂载就等于「移动云盘」这个 tab 被选中 —— 这一页不需要
           * 输入框，收起来而不是把它挡住。
           */
          function setComposerHidden(hidden) {
            try {
              if (typeof document === 'undefined') return
              var body = document.querySelector('[data-conversation-content]')
              if (body === null) return
              var seats = body.querySelectorAll('[data-composer-seat]')
              for (var i = 0; i < seats.length; i += 1) {
                var seat = seats[i]
                if (hidden) {
                  if (seat.dataset.mcHidden !== '1') {
                    seat.dataset.mcHiddenBefore = seat.style.display
                    seat.style.display = 'none'
                    seat.dataset.mcHidden = '1'
                  }
                } else if (seat.dataset.mcHidden === '1') {
                  seat.style.display = seat.dataset.mcHiddenBefore || ''
                  delete seat.dataset.mcHidden
                  delete seat.dataset.mcHiddenBefore
                }
              }
            } catch (failure) {
              logWarn('composer toggle failed', failure)
            }
          }

          function clearComposerHidden() {
            setComposerHidden(false)
          }

          /**
           * 🔴 0.4.4 第 8 条：管住 DSH 那两条「拖动改变对话区宽度」的手柄。
           *
           * 现象：在移动云盘面板里，手指放在面板**左右边缘**附近一拖，
           * 变宽/变窄的却是外层对话区，而不是面板里的东西 —— 看起来像插件拖动失效。
           *
           * 根因（在 DSH 的 dsh-client-ui-conversation bundle 里确认）：
           * 对话列上铺了两条 `[data-width-handle=left|right]` 的绝对定位热区
           * （`.xxx_widthHandle`，`cursor:col-resize`，`top:0;bottom:0`），
           * 它们按「对话内容宽度」算位置，正好**压在插件面板的边缘上**。
           * 而且它那个宽度是写进 `--dsh-chat-user-width` 的全局偏好，
           * 拖一下就会影响所有对话页。
           *
           * 我们这一页不需要它：插件自己有左右分栏（左树 / 列表），
           * 面板宽度由 DSH 的侧栏决定。所以本页签挂载期间把这两条热区藏掉，
           * 切走时原样还原（记下原来的 display，不硬写值）。
           */
          function setWidthHandlesEnabled(enabled) {
            try {
              if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return
              var handles = document.querySelectorAll('[data-width-handle]')
              for (var i = 0; i < handles.length; i += 1) {
                var node = handles[i]
                if (!node || !node.style) continue
                if (!enabled) {
                  if (node.dataset.mcHandleOff !== '1') {
                    node.dataset.mcHandleOff = '1'
                    node.dataset.mcHandleBefore = node.style.display
                    node.style.display = 'none'
                  }
                } else if (node.dataset.mcHandleOff === '1') {
                  node.style.display = node.dataset.mcHandleBefore || ''
                  delete node.dataset.mcHandleOff
                  delete node.dataset.mcHandleBefore
                }
              }
            } catch (failure) {
              logWarn('width handle toggle failed', failure)
            }
          }

          function clearWidthHandles() {
            setWidthHandlesEnabled(true)
          }

          /**
           * View 的挂载点。
           *
           * 槽位只渲染当前选中的那个页签，所以「挂载」= 这个 tab 被选中：
           *   · 收起不需要的主输入框；
           *   · 关掉 DSH 的对话区宽度手柄（它们压在面板边缘上）；
           *   · 顺带把列宽手柄的全局样式也收一下（拖动时不影响外层）。
           * 卸载时全部还原。
           */
          function ViewMount() {
            React.useEffect(function () {
              setComposerHidden(true)
              setWidthHandlesEnabled(false)
              return function () {
                setComposerHidden(false)
                setWidthHandlesEnabled(true)
              }
            }, [])
            return h(Panel)
          }

          // 会话窗口顶部的 View 标签栏：内置页签是 对话(0) / 轨迹(10) / 划过的视频(20)，
          // 本插件用 order 30 排在它们后面；装了其他插件则按各自 order 插空。
          try {
            var registeredViews = []
            function registerView() {
              if (registeredViews.length > 0) return
              var dispose = ctx.slots.register({
                name: 'conversation.view',
                id: 'mobile-cloud-view',
                order: 30,
                scope: 'session',
                label: function () {
                  var resolved = t('nav')
                  return resolved === 'nav' ? '移动云盘' : resolved
                },
                locale: NS,
              }, ViewMount)
              registeredViews.push(typeof dispose === 'function' ? dispose : function () {})
            }
            function dropView() {
              for (var i = 0; i < registeredViews.length; i += 1) {
                try {
                  registeredViews[i]()
                } catch (failure) {
                  logWarn('view dispose failed', failure)
                }
              }
              registeredViews.length = 0
              clearComposerHidden()
              clearWidthHandles()
            }
            ctx.effect(function () {
              return ctx.slots.inject('conversation.view', function () {
                registerView()
                return dropView
              })
            }, 'dsh-mcloud: conversation view tab')
          } catch (failure) {
            logError('conversation view failed', failure)
          }
        } catch (failure) {
          // apply 绝不往外抛。
          logError('apply failed', failure)
        }
      }

      var module = { exports: {} }
      var exports = module.exports
      Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
      exports.inject = ['slots', 'locale']
      exports.apply = apply
      exports.ZH = ZH
      exports.EN = EN
      return module.exports
    },
  })
}
