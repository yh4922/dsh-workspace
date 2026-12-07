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

function backendWith(stream: EventEmitter, commands: string[] = []): SshAgentBackend {
  const raw = {
    exec(command: string, _opts: unknown, cb: (err: Error | null, s: unknown) => void) {
      commands.push(command)
      cb(null, stream)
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

  it('远端 timeout 先到：保留真实退出码 124 与它最后的输出', async () => {
    const stream = fakeStream()
    const run = backendWith(stream).run('sleep 999', { cwd: '/', timeoutMs: 1000, maxBytes: 1024 })
    await vi.advanceTimersByTimeAsync(1000)
    stream.emit('data', Buffer.from('partial\n'))
    stream.emit('close', 124, null)
    await expect(run).resolves.toMatchObject({ stdout: 'partial\n', timedOut: true, code: null })
  })
})
