/*
 * @Description: 远程后台任务：启动脚本、轮询解析、结算语义
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/agent/remote-jobs.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentBackend, RunResult } from './backend.js'
import {
  exitScript,
  killScript,
  launchScript,
  parsePoll,
  pathsOf,
  pollScript,
  READ_CHUNK_BYTES,
  startRemoteJob,
  type JobHandleLike,
  type JobRegistryLike,
  type JobSpecLike
} from './remote-jobs.js'

/**
 * 区分四类远端调用。
 *
 * 不能再用 `command.includes('.exit')` 判断「读退出码」：轮询脚本本身也要看 `.exit`
 * （它是主判据），那样会把轮询误判成读退出码。轮询脚本的独有标记是状态行字面量。
 */
const isLaunch = (c: string): boolean => c.includes('setsid')
const isPoll = (c: string): boolean => c.includes('@@DSHWS_ALIVE@@')
const isExit = (c: string): boolean => c.includes('.exit') && !isPoll(c) && !isLaunch(c)
const isKill = (c: string): boolean => c.includes('kill -TERM -"$p"')

function result(patch: Partial<RunResult> = {}): RunResult {
  return {
    stdout: '',
    stderr: '',
    stdoutTruncated: false,
    stderrTruncated: false,
    code: 0,
    signal: null,
    timedOut: false,
    aborted: false,
    ...patch
  }
}

/** 记录每次远端调用的假后端；handler 决定返回什么。 */
function fakeBackend(handler: (command: string) => RunResult | Promise<RunResult>) {
  const calls: string[] = []
  const backend = {
    run: async (command: string): Promise<RunResult> => {
      calls.push(command)
      return await handler(command)
    }
  } as unknown as AgentBackend
  return { backend, calls }

}

/** 捕获 spec 的假 registry。 */
function fakeRegistry() {
  let captured: JobSpecLike | undefined
  const registry: JobRegistryLike = {
    start(spec) {
      captured = spec
      return 'bash-test-id'
    }
  }
  return { registry, spec: () => captured }
}

function fakeHandle() {
  const chunks: string[] = []
  const handle: JobHandleLike = {
    id: 'bash-test-id',
    append: (text: string) => {
      chunks.push(text)
    },
    updateProgress: () => undefined
  }
  return { handle, chunks }
}

describe('脚本生成', () => {
  const paths = pathsOf('bash-abc')

  it('日志目录独立于工作区，三个文件同名前缀', () => {
    expect(paths.log).toBe('/tmp/dsh-jobs/bash-abc.log')
    expect(paths.pid).toBe('/tmp/dsh-jobs/bash-abc.pid')
    expect(paths.exit).toBe('/tmp/dsh-jobs/bash-abc.exit')
  })

  it('拉起脚本：setsid 脱离会话、写 PID 与退出码、三个重定向齐全', () => {
    const script = launchScript(paths, '/srv/app', 'sleep 5')
    // setsid 让通道关闭不触发 SIGHUP，也让 PGID == PID（杀整组的前提）
    expect(script).toContain('setsid sh -c')
    // 不能 exec：否则 echo $? 永不执行，退出码丢失
    expect(script).not.toContain('exec ')
    // 内层脚本整体又被 sq() 包了一层，所以路径是二次转义后的形态
    expect(script).toContain('echo $$ >')
    expect(script).toContain('bash-abc.pid')
    expect(script).toContain('echo $? >')
    expect(script).toContain('bash-abc.exit')
    // 三个重定向：日志接管两路输出，stdin 断开，否则上层 exec 等不到 EOF
    expect(script).toContain("> '/tmp/dsh-jobs/bash-abc.log' 2>&1 < /dev/null &")
    expect(script).toContain("cd '/srv/app'")
  })

  it('拉起脚本：.exit 先写 tmp 再 mv —— 轮询不会读到写了一半的文件', () => {
    const script = launchScript(paths, '/srv/app', 'true')
    expect(script).toContain('bash-abc.exit.tmp')
    // mv 在同一文件系统上是原子的，所以「文件存在」== 「内容完整」
    expect(script).toContain('&& mv ')
    expect(script).toContain('bash-abc.exit')
  })

  it('拉起脚本：工作目录不存在时明确报错，不在家目录里跑', () => {
    const script = launchScript(paths, '/srv/app', 'ls')
    expect(script).toContain('workdir not found: /srv/app')
  })

  it('拉起脚本：命令走 base64 中转，单引号 / $ / 反引号都不会破坏引号边界', () => {
    const nasty = `echo 'hi' && echo "$HOME" && echo \`date\``
    const script = launchScript(paths, '/srv/app', nasty)
    // 命令原文不出现在脚本里（否则引号/变量会参与 shell 解析）
    expect(script).not.toContain('$HOME')
    expect(script).not.toContain('`date`')
    // base64 只含 [A-Za-z0-9+/=]，塞进单引号里无需转义（外层 sq() 会把引号写成 '\''）
    const encoded = Buffer.from(nasty, 'utf8').toString('base64')
    expect(script).toContain(encoded)
    expect(script).toContain('| base64 -d | bash -l')
    expect(Buffer.from(encoded, 'base64').toString('utf8')).toBe(nasty)
  })

  it('轮询脚本：状态行在最前，命令输出排在后面不会被误判', () => {
    const script = pollScript(paths, 0)
    const aliveAt = script.indexOf('@@DSHWS_ALIVE@@')
    const tailAt = script.indexOf('tail -c')
    expect(aliveAt).toBeGreaterThan(-1)
    expect(tailAt).toBeGreaterThan(aliveAt)
  })

  it('轮询脚本：以 .exit 存在为主判据 —— 僵尸进程 kill -0 仍成功，不能据此判存活', () => {
    const script = pollScript(paths, 0)
    // .exit 存在就是结束（原子 mv 写出，内容完整）；路径经 sq() 加了单引号
    expect(script).toContain(`if [ -f '${paths.exit}' ]; then echo '@@DSHWS_DEAD@@'`)
    // 排除 STAT 为 Z 的僵尸：setsid 后的进程 PPID=1，容器里 PID 1 不回收孤儿，
    // 进程退出后会长期停在 Zs，而 kill -0 对僵尸返回成功。
    expect(script).toContain('ps -o stat=')
    expect(script).toContain('Z*')
  })

  it('轮询脚本：tail -c 是 1-based，偏移 0 要读 +1', () => {
    expect(pollScript(paths, 0)).toContain('tail -c +1 ')
    expect(pollScript(paths, 100)).toContain('tail -c +101 ')
  })

  it('轮询脚本：单次读取有上限，避免一条 exec 拖太久', () => {
    expect(pollScript(paths, 0)).toContain(`head -c ${READ_CHUNK_BYTES}`)
  })

  it('终止脚本：杀整个进程组而不是单个 PID', () => {
    const script = killScript(paths)
    // 负号是进程组；setsid 之后 PGID == PID
    expect(script).toContain('kill -TERM -"$p"')
    expect(script).toContain('kill -KILL -"$p"')
    // PID 还没落盘时不能报错
    expect(script).toContain('[ -n "$p" ] || exit 0')
  })

  it('退出码脚本：文件不存在时输出空串而不是报错', () => {
    expect(exitScript(paths)).toContain("|| echo ''")
  })
})

describe('parsePoll', () => {
  it('解析状态、总字节数与增量日志', () => {
    const parsed = parsePoll('@@DSHWS_ALIVE@@\n42\nhello\n')
    expect(parsed).toEqual({ alive: true, total: 42, delta: 'hello\n' })
  })

  it('进程已退出', () => {
    expect(parsePoll('@@DSHWS_DEAD@@\n10\n').alive).toBe(false)
  })

  it('日志里出现状态字样也不会误判 —— 只认第一行', () => {
    const parsed = parsePoll('@@DSHWS_DEAD@@\n5\n@@DSHWS_ALIVE@@\n')
    expect(parsed.alive).toBe(false)
    expect(parsed.delta).toBe('@@DSHWS_ALIVE@@\n')
  })

  it('没有换行（命令还没输出）时安全降级', () => {
    expect(parsePoll('@@DSHWS_ALIVE@@')).toEqual({ alive: true, total: 0, delta: '' })
  })

  it('总字节数不是数字时按 0 处理', () => {
    expect(parsePoll('@@DSHWS_ALIVE@@\nnot-a-number\nx').total).toBe(0)
  })
})

describe('startRemoteJob：注册与生命周期', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('注册时带上 owner 与命令标签，立刻返回 jobId', () => {
    const { registry, spec } = fakeRegistry()
    const { backend } = fakeBackend(() => result())
    const id = startRemoteJob(registry, { backend, cwd: '/srv/app', command: 'sleep 5', owner: 'sess-1' })
    expect(id).toBe('bash-test-id')
    expect(spec()?.owner).toBe('sess-1')
    expect(spec()?.label).toBe('sleep 5')
    expect(spec()?.kind).toBe('bash')
  })

  it('没有 owner 时不带该字段（未归属任务对所有会话可见）', () => {
    const { registry, spec } = fakeRegistry()
    const { backend } = fakeBackend(() => result())
    startRemoteJob(registry, { backend, cwd: '/', command: 'true' })
    expect(spec()?.owner).toBeUndefined()
  })

  it('启动成功后进入轮询，进程存活时不结算', async () => {
    const { registry, spec } = fakeRegistry()
    const { backend, calls } = fakeBackend((command) => {
      if (command.includes('setsid')) return result({ stdout: 'launched\n' })
      return result({ stdout: '@@DSHWS_ALIVE@@\n0\n' })
    })
    startRemoteJob(registry, { backend, cwd: '/', command: 'sleep 9' })
    const { handle } = fakeHandle()
    const hooks = spec()!.run(handle)

    let settled = false
    void hooks.done.then(() => {
      settled = true
    })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(settled).toBe(false)
    expect(calls.some((c) => c.includes('setsid'))).toBe(true)
    hooks.cancel('done')
  })

  it('进程退出后按 .exit 结算 completed，并带上退出码', async () => {
    const { registry, spec } = fakeRegistry()
    const { backend } = fakeBackend((command) => {
      if (isLaunch(command)) return result({ stdout: 'launched\n' })
      if (isExit(command)) return result({ stdout: '3\n' })
      return result({ stdout: '@@DSHWS_DEAD@@\n5\nbye\n' })
    })
    startRemoteJob(registry, { backend, cwd: '/', command: 'false' })
    const { handle, chunks } = fakeHandle()
    const hooks = spec()!.run(handle)
    await vi.advanceTimersByTimeAsync(1_000)
    // 退出码非 0 仍是 completed：命令失败是结果，不是 job 失败（与宿主前台一致）
    await expect(hooks.done).resolves.toEqual({ status: 'completed', detail: 'exit code: 3' })
    expect(chunks.join('')).toContain('bye')
  })

  it('日志增量按轮询推进输出环', async () => {
    const { registry, spec } = fakeRegistry()
    let tick = 0
    const { backend } = fakeBackend((command) => {
      if (isLaunch(command)) return result({ stdout: 'launched\n' })
      if (isExit(command)) return result({ stdout: '0\n' })
      tick += 1
      if (tick === 1) return result({ stdout: '@@DSHWS_ALIVE@@\n5\nfirst\n' })
      return result({ stdout: '@@DSHWS_DEAD@@\n11\nsecond\n' })
    })
    startRemoteJob(registry, { backend, cwd: '/', command: 'echo' })
    const { handle, chunks } = fakeHandle()
    const hooks = spec()!.run(handle)
    await vi.advanceTimersByTimeAsync(3_000)
    await hooks.done
    expect(chunks.join('')).toBe('first\nsecond\n')
  })

  it('取消：立刻杀进程组，最终结算为 killed', async () => {
    const { registry, spec } = fakeRegistry()
    let dead = false
    const { backend, calls } = fakeBackend((command) => {
      if (isLaunch(command)) return result({ stdout: 'launched\n' })
      if (isExit(command)) return result({ stdout: '\n' })
      if (isKill(command)) {
        dead = true
        return result()
      }
      // 收到 kill 之前一直存活，否则任务会先自己结算，cancel 就没机会生效了。
      return result({ stdout: dead ? '@@DSHWS_DEAD@@\n0\n' : '@@DSHWS_ALIVE@@\n0\n' })
    })
    startRemoteJob(registry, { backend, cwd: '/', command: 'sleep 99' })
    const { handle } = fakeHandle()
    const hooks = spec()!.run(handle)
    await vi.advanceTimersByTimeAsync(1_000)
    hooks.cancel('user stopped it')
    expect(calls.some((c) => c.includes('kill -TERM -"$p"'))).toBe(true)
    await vi.advanceTimersByTimeAsync(2_000)
    await expect(hooks.done).resolves.toEqual({ status: 'killed', detail: 'user stopped it' })
  })

  it('拉起失败（工作目录不存在）直接 failed，不进入轮询', async () => {
    const { registry, spec } = fakeRegistry()
    const { backend, calls } = fakeBackend((command) => {
      if (command.includes('setsid')) return result({ code: 1, stderr: 'workdir not found: /nope\n' })
      return result()
    })
    startRemoteJob(registry, { backend, cwd: '/nope', command: 'ls' })
    const hooks = spec()!.run(fakeHandle().handle)
    await expect(hooks.done).resolves.toEqual({ status: 'failed', detail: 'workdir not found: /nope' })
    expect(calls.filter((c) => c.includes('@@DSHWS'))).toHaveLength(0)
  })

  it('连续轮询失败到上限才判失联，单次抖动不算', async () => {
    const { registry, spec } = fakeRegistry()
    let polls = 0
    const { backend } = fakeBackend((command) => {
      if (command.includes('setsid')) return result({ stdout: 'launched\n' })
      polls += 1
      if (polls === 1) throw new Error('ssh blip')
      return result({ stdout: '@@DSHWS_ALIVE@@\n0\n' })
    })
    startRemoteJob(registry, { backend, cwd: '/', command: 'sleep 9' })
    const hooks = spec()!.run(fakeHandle().handle)
    let settled = false
    void hooks.done.then(() => {
      settled = true
    })
    await vi.advanceTimersByTimeAsync(5_000)
    // 抖动一次之后恢复正常，不该结算
    expect(settled).toBe(false)
    hooks.cancel()
  })

  it('连接彻底断开：连续失败后结算 failed，done 不会永远悬着', async () => {
    const { registry, spec } = fakeRegistry()
    const { backend } = fakeBackend((command) => {
      if (command.includes('setsid')) return result({ stdout: 'launched\n' })
      throw new Error('connection lost')
    })
    startRemoteJob(registry, { backend, cwd: '/', command: 'sleep 9' })
    const hooks = spec()!.run(fakeHandle().handle)
    await vi.advanceTimersByTimeAsync(20_000)
    await expect(hooks.done).resolves.toMatchObject({ status: 'failed' })
  })
})
