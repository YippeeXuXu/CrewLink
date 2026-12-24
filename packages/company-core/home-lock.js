// Single writer lock with heartbeat and ownership token.
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import { hostname } from 'node:os'

const DEFAULTS = { staleMs: 60_000, beatMs: 15_000, pid: process.pid }
const TAKEOVER_TRIES = 3

export function pidAlive(pid) {
  try {
    globalThis.process.kill(pid, 0)
  } catch (error) {
    return error?.code === 'EPERM'
  }
  return true
}

export function homeLock(path, options = {}) {
  const { staleMs, beatMs, pid } = { ...DEFAULTS, ...options }
  const host = options.host ?? hostname()
  const isAlive = options.isAlive ?? pidAlive
  const now = options.now ?? Date.now
  const token = randomUUID()
  let timer

  // 读锁文件：没有文件是 undefined，读不出 JSON 是 null（多半正被写），否则就是持有者。
  const peek = () => {
    try {
      return JSON.parse(fs.readFileSync(path, { encoding: 'utf8' }))
    } catch (error) {
      return error?.code === 'ENOENT' ? undefined : null
    }
  }

  const freshness = () => {
    try {
      return fs.statSync(path).mtimeMs
    } catch {
      return -Infinity
    }
  }

  // 这一把锁现在的处境：free（没人拿）、held（有人活着）、stale（持有者已不在）。
  const situation = (holder) => {
    if (holder === undefined) return 'free'
    const beating = now() - freshness() < staleMs
    if (!beating) return 'stale'
    if (holder === null) return 'held'
    if (holder.host !== host) return 'held'
    if (holder.pid === pid) return 'free'
    return isAlive(holder.pid) ? 'held' : 'stale'
  }

  const mine = () => peek()?.token === token

  const tick = () => {
    if (!mine()) {
      stopTimer()
      options.onLost?.()
      return
    }
    const at = new Date(now())
    try {
      fs.utimesSync(path, at, at)
    } catch (error) {
      if (error?.code === 'ENOENT' || !mine()) {
        stopTimer()
        options.onLost?.(error)
      }
    }
  }

  function stopTimer() {
    if (timer !== undefined) clearInterval(timer)
    timer = undefined
  }

  function startTimer() {
    stopTimer()
    timer = setInterval(tick, beatMs)
    timer.unref?.()
  }

  // wx 独占创建；已存在返回 false 交调用方判断，别的错误照抛。
  const create = () => {
    try {
      fs.writeFileSync(path, JSON.stringify({ since: now(), token, host, pid }), { flag: 'wx' })
      return true
    } catch (error) {
      if (error?.code === 'EEXIST') return false
      throw error
    }
  }

  // 删之前再确认一次没被换人：期间有人抢到的话，旧 token 已经不在了，这一删该作废。
  const discard = (holder) => {
    const latest = peek()
    const same = holder === null
      ? latest === null
      : holder?.token !== undefined
        ? latest?.token === holder.token
        : JSON.stringify(latest) === JSON.stringify(holder)
    if (!same) return
    try {
      fs.unlinkSync(path)
    } catch {}
  }

  // 抢锁：没人拿、或原持有者已消失就写自己的；返回 undefined 表示归本进程，
  // 否则把文件里那位持有者交回去（读不出来就给空对象）。
  const claim = () => {
    if (mine()) return undefined
    for (let tryNo = 1; tryNo <= TAKEOVER_TRIES; tryNo += 1) {
      if (create()) {
        startTimer()
        return undefined
      }
      const holder = peek()
      const state = situation(holder)
      if (state === 'held') return holder ?? {}
      if (state === 'stale') discard(holder)
      // free：多半是刚被别人删掉，下一轮直接写。
    }
    return peek() ?? {}
  }

  const release = () => {
    stopTimer()
    if (!mine()) return
    try {
      fs.unlinkSync(path)
    } catch {}
  }

  return { claim, owns: mine, release, read: peek }
}
