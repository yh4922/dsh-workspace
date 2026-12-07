/*
 * @Description: SSH 后端的 run()：超时/取消必须真的让远端命令停下来，且 Promise 必须有出口
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/agent/backend.test.ts
 */
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceRuntime } from '../runtime.js'
import { SshAgentBackend } from './backend.js'

/** 假 exec 流：只有测试显式 close 才会触发 close 事件（模拟真实通道）。 */
function fakeStream() {
  const stream = new EventEmitter() as EventEmitter & {
    stderr: EventEmitter
    signal: (name: string) => void
    close: () => void
  }
  stream.stderr = new EventEmitter()
  stream.signal = vi.fn()
  stream.close = vi.fn()
  return stream
}

/**
 * 假连接：第一条 exec 是真正要跑的命令，之后的是取消时补发的 pkill。
 * 后者也走 exec，但只记录、不回任何流 —— 用来断言「发出去就不管」。
 */
function backendWith(stream: EventEmitter, commands: string[] = [], kills: string[] = []): SshAgentBackend {
  let first = true
  const raw = {
    exec(command: string, _opts: unknown, cb: (err: Error | null, s: unknown) => void) {
      if (first) {
        first = false
        commands.push(command)
        cb(null, stream)
        return
      }
      kills.push(command)
      // 刻意不回调：模拟「发出去就不再等它」。
    }
  }
  const rt = { pool: { acquire: async () => ({ raw: () => raw }) }, resolveHost: () => ({}) } as unknown as WorkspaceRuntime
  return new SshAgentBackend(rt, 'h')
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('SshAgentBackend.run：远端期限与结算', () => {
  it('命令被包进 coreutils timeout —— 客户端杀不掉远端进程，只有内核定时器能保证退出', async () => {
    const commands: string[] = []
    const backend = backendWith(fakeStream(), commands)
    void backend.run('echo hi', { cwd: '/srv/app', timeoutMs: 1500, maxBytes: 1024 })
    await vi.advanceTimersByTimeAsync(0)
    expect(commands[0]).toContain('timeout -k 2 2 ')
    expect(commands[0]).toContain("cd '/srv/app'")
  })

  it('正常结束：按 close 的退出码结算', async () => {
    const stream = fakeStream()
    const run = backendWith(stream).run('true', { cwd: '/', timeoutMs: 5000, maxBytes: 1024 })
    await vi.advanceTimersByTimeAsync(0)
    stream.emit('data', Buffer.from('ok\n'))
    stream.emit('close', 0, null)
    await expect(run).resolves.toMatchObject({ stdout: 'ok\n', code: 0, timedOut: false, aborted: false })
  })

  it('超时后通道迟迟不关：宽限期到点强制关闭并结算，Promise 不能永远挂着', async () => {
    const stream = fakeStream()
    const run = backendWith(stream).run('sleep 999', { cwd: '/', timeoutMs: 1000, maxBytes: 1024 })
    await vi.advanceTimersByTimeAsync(1000)
    // 到点只发信号，不立刻关通道：抢在远端 timeout 前面关会丢掉最后的输出。
    expect(stream.close).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(stream.close).toHaveBeenCalledTimes(1)
    await expect(run).resolves.toMatchObject({ timedOut: true, code: null })
  })

  it('取消（AbortSignal）：同样走兜底路径，标记 aborted', async () => {
    const controller = new AbortController()
    const stream = fakeStream()
    const run = backendWith(stream).run('sleep 999', { cwd: '/', timeoutMs: 60_000, maxBytes: 1024, signal: controller.signal })
    await vi.advanceTimersByTimeAsync(0)
    controller.abort()
    await vi.advanceTimersByTimeAsync(5_000)
    await expect(run).resolves.toMatchObject({ aborted: true, timedOut: false, code: null })
  })

  it('取消：异步补发 pkill 到远端，且不等待它的结果', async () => {
    const controller = new AbortController()
    const stream = fakeStream()
    const kills: string[] = []
    const run = backendWith(stream, [], kills).run('sleep 999', { cwd: '/', timeoutMs: 60_000, maxBytes: 1024, signal: controller.signal })
    await vi.advanceTimersByTimeAsync(0)
    expect(kills).toHaveLength(0)
    controller.abort()
    await vi.advanceTimersByTimeAsync(0)
    // 补发的 pkill 里必须带上这条命令的标记，否则会误杀别人的进程。
    expect(kills).toHaveLength(1)
    // 首字符写成 [d]：否则 pkill -f 会匹配到承载它的 shell 自己，把后面的 -KILL 一起带走。
    expect(kills[0]).toMatch(/pkill -TERM -f -- '\[d\]shws-run-/)
    expect(kills[0]).toContain('pkill -KILL -f --')
    expect(kills[0]).not.toMatch(/'dshws-run-/)
    // 补发的命令不回调也要能结算：宽限期到点照常 resolve。
    await vi.advanceTimersByTimeAsync(5_000)
    await expect(run).resolves.toMatchObject({ aborted: true })
  })

  it('远端 timeout 先到：保留真实退出码 124 与它最后的输出', async () => {
    const stream = fakeStream()
    const run = backendWith(stream).run('sleep 999', { cwd: '/', timeoutMs: 1000, maxBytes: 1024 })
    await vi.advanceTimersByTimeAsync(1000)
    stream.emit('data', Buffer.from('partial\n'))
    stream.emit('close', 124, null)
    await expect(run).resolves.toMatchObject({ stdout: 'partial\n', timedOut: true, code: null })
  })

  it('远端先于本地定时器退出（code 124）：仍要标记 timedOut，不能伪装成普通退出码', async () => {
    const stream = fakeStream()
    // 期限 2000ms 是整数倍：远端 timeout 2 与本地 setTimeout 同一瞬间到期，远端常常先赢。
    const run = backendWith(stream).run('sleep 999', { cwd: '/', timeoutMs: 2000, maxBytes: 1024 })
    await vi.advanceTimersByTimeAsync(2000)
    stream.emit('close', 124, null)
    // 上层（remote-tools 的 assertSearchFinished）靠 timedOut 判断搜索是否被截断。
    await expect(run).resolves.toMatchObject({ timedOut: true, code: null })
  })

  it('普通命令自己返回 124：不算超时（时间闸门排除用户脚本的退出码）', async () => {
    const stream = fakeStream()
    const run = backendWith(stream).run('exit 124', { cwd: '/', timeoutMs: 2000, maxBytes: 1024 })
    await vi.advanceTimersByTimeAsync(0)
    stream.emit('close', 124, null)
    // 立即返回的 124 不可能来自远端 timeout（它最早也要到期限才触发），按普通退出码处理。
    await expect(run).resolves.toMatchObject({ timedOut: false, code: 124 })
  })
})
