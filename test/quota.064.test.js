/**
 * 容量换算回归。
 *
 * 这里的判据只有一条：**用户账号是 4.6T**（本人确认）。
 * 不是「625 MB 看着比 625 GB 合理」那种主观感觉 —— 0.6.4 就是被那种感觉带偏，
 * 把正确的 MB 改成了 KB，把 4.6T 显示成了 4.6G。
 *
 * 跑法：node --test test/quota.064.test.js
 */

import { readFileSync } from 'node:fs'
import { strict as assert } from 'node:assert'
import { test, describe } from 'node:test'

const INDEX_SRC = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')

/** 真实抓到的 /user/disk/quota/detail 响应（数值原样保留）。 */
const REAL_QUOTA = {
  freeDiskSize: 4209451,
  diskSize: 4849664,
  quotaList: [
    { driveName: '个人云（我的文件）', usedSize: 640077 },
    { driveName: '家庭云', usedSize: 0 },
    { driveName: '共享群', usedSize: 0 },
    { driveName: '圈子', usedSize: 87 },
    { driveName: '笔记', usedSize: 49 },
    { driveName: '群组', usedSize: 0 },
  ],
}

const KB = 1024
const MB = 1024 * KB
const GB = 1024 * MB
const TB = 1024 * GB

describe('容量换算：单位是 MB（实际 4.6T）', () => {
  test('源码按 MB 换算，不是 KB', () => {
    const at = INDEX_SRC.indexOf('async function getQuota')
    assert.ok(at > 0, '找不到 getQuota')
    const body = INDEX_SRC.slice(at, at + 2600)
      .replace(/\/\*[\s\S]*?\*\//g, '')   // 剥注释，注释里会提到 KB
    assert.match(body, /diskSize \?\? 0\) \* MB/, 'diskSize 没有乘 MB')
    assert.match(body, /freeDiskSize \?\? 0\) \* MB/, 'freeDiskSize 没有乘 MB')
    assert.doesNotMatch(body, /diskSize \?\? 0\) \* KB/, 'diskSize 又被改成乘 KB 了（会缩成 4.6G）')
  })

  test('按 MB 解释后总量≈4.6T，与用户账号实际容量吻合', () => {
    const totalBytes = REAL_QUOTA.diskSize * MB
    const totalTB = totalBytes / TB
    /**
     * 判据：用户的账号就是 4.6T（本人确认）。
     * 这条是**唯一可信的锚点** —— 不能从数字本身推断单位。
     */
    assert.ok(
      totalTB > 4 && totalTB < 5,
      `按 MB 换算应得到 4~5T，实际 ${totalTB.toFixed(2)} T`,
    )

    const usedBytes = (REAL_QUOTA.diskSize - REAL_QUOTA.freeDiskSize) * MB
    const usedGB = usedBytes / GB
    assert.ok(usedGB > 500 && usedGB < 700, `已用应约 625 GB，实际 ${usedGB.toFixed(1)} GB`)
  })

  test('按 KB 解释会得到 4.6G —— 这正是 0.6.4 的错误，不能回到那条路', () => {
    const wrongGB = (REAL_QUOTA.diskSize * KB) / GB
    assert.ok(wrongGB > 4 && wrongGB < 5, `按 KB 会得到约 4.6G（实际 ${wrongGB.toFixed(2)} GB）`)
    // 两种解释差了整整 1024 倍 —— 记下来，免得以后又「感觉 KB 更合理」
    const ratio = (REAL_QUOTA.diskSize * MB) / (REAL_QUOTA.diskSize * KB)
    assert.equal(ratio, 1024, 'MB 与 KB 解释必须差 1024 倍')
  })

  test('三个字段单位相同（但这条证明不了单位是哪个）', () => {
    /**
     * 「diskSize - freeDiskSize === quotaList 合计」只能证明三者**同单位**，
     * 两种解释下都成立 —— 所以它**不能**当单位判据。
     * 保留它是为了在接口结构变化时报警，不是为了判断 MB/KB。
     */
    const diff = REAL_QUOTA.diskSize - REAL_QUOTA.freeDiskSize
    const listSum = REAL_QUOTA.quotaList.reduce((s, it) => s + (Number(it.usedSize) || 0), 0)
    assert.equal(diff, listSum, '接口结构可能变了：差值与 quotaList 合计对不上')
  })
})