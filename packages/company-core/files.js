// 用临时文件覆盖目标文件。Windows 上目标常被杀毒、同步盘或别的读者占住片刻，
// 这种「过一会儿就好」的错误才值得等；其它系统、其它错误一律立刻抛出。
//
// 等待用真实计时器（node:timers/promises），不用全局 setTimeout：应用里的时钟会被
// 测试冻住，文件系统的竞争不会。
import * as fsp from 'node:fs/promises'
import { setTimeout as wait } from 'node:timers/promises'

const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY'])
const STEP_MS = 40
// 首试之外再等 5 次，一共 6 次尝试。
const BACKOFF = [1, 2, 3, 4, 5].map(step => step * STEP_MS)

const temporary = error => process.platform === 'win32' && BUSY.has(error?.code)

/**
 * 把 `staged` 换成 `target`。每轮重来之前调 `verify`；`verify` 抛错就停手，目标保持原样。
 */
export async function replaceFile(staged, target, verify = () => {}) {
  try {
    await fsp.rename(staged, target)
    return
  } catch (error) {
    if (!temporary(error)) throw error
  }
  for (const delayMs of BACKOFF) {
    await wait(delayMs)
    verify()
    try {
      await fsp.rename(staged, target)
      return
    } catch (error) {
      if (!temporary(error)) throw error
    }
  }
  // 最后一试：失败就照原样抛出去，等下去也没用。
  await fsp.rename(staged, target)
}

