/*
 * @Description: 远程终端环境变量注入测试 —— 值只在远端关掉回显之后才发送
 * @Author: YangHeng
 * @Date: 2026-12-23 17:05:00
 * @FilePath: /dsh-workspace/src/terminal/env-handshake.test.ts
 *
 * 引导命令本身已在真实伪终端里用 bash / zsh / dash 验证过；这里覆盖宿主端的时序。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PassThrough } from 'node:stream'
import { ConnectionLog } from '../log/connection-log.js'
import { bootstrapLine, encodePayload, injectEnv, readyMarker } from './env-handshake.js'
import { TerminalRegistry, type ShellChannel } from './registry.js'
import { createSshShellOpener } from './ssh-shell.js'

const SCRIPT = `export K='sk-secret'\\''x\n中文'`

function fakeChannel() {
  const listeners: Record<string, Array<(arg?: unknown) => void>> = {}
  const written: string[] = []
  return {
    written,
    emit: (event: string, arg?: unknown) => listeners[event]?.forEach((l) => l(arg)),
    channel: {
      on: (event: string, l: (arg?: unknown) => void) => (listeners[event] ??= []).push(l),
      write: (d: string) => written.push(d),
      setWindow() {},
      close() {}
    } as unknown as ShellChannel
  }
}

const nonceOf = (line: string): string => /'([0-9a-f]{24})'/.exec(line)![1]!
/** 按远端的规则还原载荷。 */
const decode = (payload: string): string => {
  const lines = payload.split('\n')
  expect(lines.slice(-2)).toEqual([':.', ''])
  const text = lines.slice(0, -2).map((l) => l.slice(1)).join('')
  const bytes = text.replace(/\\0([0-7]{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)))
  return Buffer.from(bytes, 'latin1').toString('utf8')
}

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

describe('injectEnv', () => {
  it('先只发引导命令；引导命令的回显不算就绪；标记跨数据块也能识别，且只发一次', () => {
    const f = fakeChannel()
    const giveUp = vi.fn()
    injectEnv(f.channel, SCRIPT, `cd -- '/srv'`, giveUp)
    expect(f.written).toHaveLength(1)
    expect(f.written[0]).not.toContain('sk-secret')
    f.emit('data', Buffer.from(f.written[0]!))
    expect(f.written).toHaveLength(1)
    const marker = readyMarker(nonceOf(f.written[0]!))
    f.emit('data', Buffer.from(`motd${marker.slice(0, 9)}`))
    expect(f.written).toHaveLength(1)
    f.emit('data', Buffer.from(marker.slice(9)))
    f.emit('data', Buffer.from(marker))
    expect(f.written).toHaveLength(2)
    expect(f.written[1]).not.toContain('sk-secret')
    expect(decode(f.written[1]!)).toBe(SCRIPT)
    vi.advanceTimersByTime(60_000)
    expect(giveUp).not.toHaveBeenCalled()
  })

  it('等不到标记：不发值，只补发 cd / 启动命令；关闭后不再写入', () => {
    const f = fakeChannel()
    const giveUp = vi.fn()
    injectEnv(f.channel, SCRIPT, `cd -- '/srv'`, giveUp, 1000)
    vi.advanceTimersByTime(1000)
    expect(giveUp).toHaveBeenCalledOnce()
    expect(f.written.slice(1)).toEqual([` cd -- '/srv'\n`])

    const closed = fakeChannel()
    injectEnv(closed.channel, SCRIPT, 'x', giveUp, 1000)
    closed.emit('close')
    vi.advanceTimersByTime(5000)
    expect(closed.written).toHaveLength(1)
  })

  it('载荷每行不超过 tty 行长上限；清屏在 cd 之前', () => {
    expect(Math.max(...encodePayload('值'.repeat(3000)).split('\n').map((l) => l.length))).toBeLessThan(1024)
    const line = bootstrapLine('n', 'cd -- /srv')
    expect(line.indexOf('[2J')).toBeLessThan(line.indexOf('cd -- /srv'))
    expect(line.startsWith(' ')).toBe(true)
  })
})

describe('打开终端', () => {
  it('首屏输出不丢，启动行与回放记录里都没有值', async () => {
    vi.useRealTimers()
    const out = new PassThrough()
    out.write('Last login\r\n')
    const written: string[] = []
    const channel = Object.assign(Object.create(out) as PassThrough, {
      on: (e: string, l: (...a: unknown[]) => void) => out.on(e, l),
      write: (d: string) => {
        written.push(d)
        // 远端：先回显收到的引导命令，再给出就绪标记
        if (written.length === 1) out.write(`${d}${readyMarker(nonceOf(d))}`)
        return true
      },
      setWindow() {},
      close() {}
    })
    const target = { environmentVariables: { K: 'sk-secret' }, startupCommand: 'ls' }
    const log = new ConnectionLog(50)
    const rt = {
      resolveHost: () => target,
      pool: { acquire: async () => ({ raw: () => ({ shell: (_w: unknown, _o: unknown, cb: (e: null, c: unknown) => void) => cb(null, channel) }) }) },
      vault: { listSecretViews: () => [] },
      log
    }
    const registry = new TerminalRegistry(createSshShellOpener(rt as never), log, { scrollbackBytes: 100_000, detachedTtlMs: 0 })
    const { id } = await registry.open('h', { cols: 80, rows: 24, cwd: '/srv', title: 't' })
    await new Promise((r) => setTimeout(r, 20))
    let screen = ''
    registry.attach(id, { output: (c) => (screen += c.toString()), control: () => undefined })
    expect(screen).toContain('Last login')
    expect(screen).not.toContain('sk-secret')
    expect(written[0]).toContain(`cd -- '/srv'; ls`)
    expect(decode(written[1]!)).toBe(`export K='sk-secret'`)
    registry.dispose()
  })
})
