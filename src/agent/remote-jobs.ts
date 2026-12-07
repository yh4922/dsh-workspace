/*
 * @Description: 远程后台任务：把 SSH 命令适配成 ctx.jobs 的 producer
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/agent/remote-jobs.ts
 *
 * DSH 自带 JobRegistry（ctx.jobs）与 tool-jobs（job_output / job_list / job_kill，
 * 并在任务结束、模型还没收取时把完成通知投递给所属会话：忙的注入下一步，闲的直接开一轮）。
 * 所以这里不需要自己造轮询唤醒 —— 只要把远程命令正确实现成一个 JobSpec：
 *
 *   run()     同步返回 hooks，异步在远端用 setsid 拉起进程，并把真实退出码写进 .exit
 *   append()  由自己的 SSH 轮询把日志增量推进 job 的输出环
 *   cancel()  杀整个进程组（setsid 后 PGID == PID），不依赖 OpenSSH 的 signal 通道请求
 *   done      进程退出后读 .exit，投影成 completed / failed / killed
 *
 * 类型用结构化的最小接口，不 import 宿主的 @deepseek-ai/dsh-jobs（与本仓库其它适配层一致）。
 */

import { sq, type AgentBackend } from './backend.js'

/** 远端日志目录：独立于工作区，不会污染仓库，也不会被 git / 文件监听扫到。 */
export const REMOTE_JOB_DIR = '/tmp/dsh-jobs'

/** 单次轮询最多拉取的日志字节数（超出部分下一轮继续，避免一条 exec 拖太久）。 */
export const READ_CHUNK_BYTES = 64 * 1024
/** 状态轮询间隔。SSH 每轮一次 exec：1s 对交互观感足够，又不至于压垮连接。 */
const POLL_INTERVAL_MS = 1_000
/** 拉起命令本身的超时（只是 fork + 打印，不该慢）。 */
const LAUNCH_TIMEOUT_MS = 30_000
/** 单次轮询命令的超时。 */
const POLL_TIMEOUT_MS = 15_000
/** 连续这么多次轮询失败就判定任务失联，避免 done 永远悬着。 */
const MAX_CONSECUTIVE_ERRORS = 10

// ------------------------------------------------------------ 宿主的 job 契约（结构化最小集）

export type JobChannelLike = 'stdout' | 'stderr' | 'log'

export interface JobHandleLike {
  readonly id: string
  append(text: string, options?: { channel?: JobChannelLike; gapBefore?: true }): void
  updateProgress(line: string): void
}

export interface JobOutcomeLike {
  status: 'completed' | 'killed' | 'failed'
  detail?: string
  result?: string
}

export interface JobHooksLike {
  cancel(reason?: string): void
  done: Promise<JobOutcomeLike>
}

export interface JobSpecLike {
  kind: 'bash'
  label: string
  owner?: string
  toolCall?: { callId: string; rootCallId: string }
  outputLimitBytes?: number
  run(job: JobHandleLike): JobHooksLike
}

export interface JobRegistryLike {
  start(spec: JobSpecLike): string
}

// ------------------------------------------------------------ 远端路径

/** 一个后台任务在远端的三个文件。 */
export interface JobPaths {
  log: string
  pid: string
  exit: string
}

export function pathsOf(id: string): JobPaths {
  return {
    log: `${REMOTE_JOB_DIR}/${id}.log`,
    pid: `${REMOTE_JOB_DIR}/${id}.pid`,
    exit: `${REMOTE_JOB_DIR}/${id}.exit`
  }
}

// ------------------------------------------------------------ 远端脚本

/**
 * 拉起脚本。
 *
 * 几个刻意的选择：
 * - `setsid` 让任务脱离 sshd 的会话：通道关闭不会给它发 SIGHUP，也不会跟着登录会话被回收；
 *   副作用是它成为新会话首进程，PGID == PID，于是「杀整组」只要 `kill -TERM -<pid>`。
 * - 用户命令走 base64 中转（`echo <b64> | base64 -d | bash -l`），不拼进 shell 字符串：
 *   命令里带单引号、`$`、反引号、换行时都不会破坏引号边界，也不用套两层 sq() 转义。
 * - 内层 `sh -c` 先写自身 PID，再跑命令，最后把 `$?` 写进 .exit。**不能 exec**，
 *   否则 `echo $?` 那行永远不执行，退出码就丢了。
 * - `.exit` 先写 `.tmp` 再 `mv`：mv 在同一文件系统上是原子的，轮询不会读到「文件已存在
 *   但内容还没写完」的半截状态，也就不会把空内容误判成退出码 0。
 * - 三个重定向缺一不可：日志接管 stdout/stderr，`< /dev/null` 断开 stdin，否则后台子进程
 *   继承管道会让上层的 exec 迟迟等不到 EOF。
 * - 不套 `timeout`：后台任务的期限由用户通过 job_kill 决定，不该被默认预算悄悄杀掉。
 */
export function launchScript(paths: JobPaths, cwd: string, command: string): string {
  const encoded = Buffer.from(command, 'utf8').toString('base64')
  // base64 只含 [A-Za-z0-9+/=]，塞进单引号里无需再转义。
  const inner =
    `echo $$ > ${sq(paths.pid)}; ` +
    `echo '${encoded}' | base64 -d | bash -l; ` +
    `echo $? > ${sq(`${paths.exit}.tmp`)} && mv ${sq(`${paths.exit}.tmp`)} ${sq(paths.exit)}`
  return (
    `mkdir -p ${sq(REMOTE_JOB_DIR)}; ` +
    // 清掉可能残留的同名 .exit / .pid：id 一旦被复用（或上次任务被强杀没清理），
    // 旧的 .exit 会让第一次轮询立刻判定「已结束」，把上一次的退出码当成本次结果。
    // 日志文件不用删 —— 下面的 `>` 重定向本身就会截断它。
    `rm -f ${sq(paths.exit)} ${sq(`${paths.exit}.tmp`)} ${sq(paths.pid)}; ` +
    `cd ${sq(cwd)} 2>/dev/null || { echo "workdir not found: ${cwd}" >&2; exit 1; }; ` +
    `setsid sh -c ${sq(inner)} > ${sq(paths.log)} 2>&1 < /dev/null & ` +
    `echo launched`
  )
}

/**
 * 一轮轮询，输出三部分：状态行、日志总字节数、自 fromByte 起的新增日志。
 *
 * 用总字节数（而不是「这次读回来多少字符」）推进偏移：`head -c` 可能把多字节 UTF-8
 * 字符切成两半，靠解码后的字符串长度算偏移会漂移；字节数是确定的。
 *
 * 存活判据以 **`.exit` 文件是否存在** 为主，`kill -0` 只作辅助 —— 这不是多余的保险，
 * 而是必须的：`setsid` 拉起的进程 PPID 是 1，容器里的 PID 1 常常不回收孤儿，进程退出后
 * 会长期停留在 `Z`（defunct）状态，而 `kill -0` 对僵尸**返回成功**。只靠它判断，任务
 * 结束后会被永远认成「还在跑」，done 永不结算。`.exit` 由内层脚本用原子 `mv` 写出，
 * 它存在 == 命令确实跑完了（且退出码完整可读）。
 */
export function pollScript(paths: JobPaths, fromByte: number): string {
  const from = Math.max(1, Math.floor(fromByte) + 1)
  // 1) .exit 存在 → 已结束（不论进程是否还以僵尸形式挂着）
  // 2) 否则看进程：活着且不是僵尸才算 ALIVE
  const alive =
    `if [ -f ${sq(paths.exit)} ]; then echo '@@DSHWS_DEAD@@'; ` +
    `else p=$(cat ${sq(paths.pid)} 2>/dev/null); ` +
    `if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then ` +
    // ps 的 STAT 首字母为 Z 表示僵尸：已经退出，只是没被回收
    `case "$(ps -o stat= -p "$p" 2>/dev/null)" in Z*|'') echo '@@DSHWS_DEAD@@';; *) echo '@@DSHWS_ALIVE@@';; esac; ` +
    `else echo '@@DSHWS_DEAD@@'; fi; fi`
  return (
    `${alive}; ` +
    `wc -c < ${sq(paths.log)} 2>/dev/null || echo 0; ` +
    `tail -c +${from} ${sq(paths.log)} 2>/dev/null | head -c ${READ_CHUNK_BYTES}`
  )
}

/** 读取退出码（进程已退出后才有意义）。 */
export function exitScript(paths: JobPaths): string {
  return `cat ${sq(paths.exit)} 2>/dev/null || echo ''`
}

/** 终止整个进程组；先 TERM，宽限 1s 再 KILL。 */
export function killScript(paths: JobPaths): string {
  return (
    `p=$(cat ${sq(paths.pid)} 2>/dev/null) || exit 0; ` +
    `[ -n "$p" ] || exit 0; ` +
    `kill -TERM -"$p" 2>/dev/null; sleep 1; kill -KILL -"$p" 2>/dev/null; exit 0`
  )
}

/** 解析轮询输出：第一行状态，第二行日志总字节数，其余是新增日志。 */
export function parsePoll(stdout: string): { alive: boolean; total: number; delta: string } {
  const first = stdout.indexOf('\n')
  if (first === -1) return { alive: stdout.includes('@@DSHWS_ALIVE@@'), total: 0, delta: '' }
  const second = stdout.indexOf('\n', first + 1)
  const totalRaw = second === -1 ? stdout.slice(first + 1) : stdout.slice(first + 1, second)
  const delta = second === -1 ? '' : stdout.slice(second + 1)
  const total = Number.parseInt(totalRaw.trim(), 10)
  return {
    alive: stdout.slice(0, first).includes('@@DSHWS_ALIVE@@'),
    total: Number.isInteger(total) && total >= 0 ? total : 0,
    delta
  }
}

// ------------------------------------------------------------ 启动一个后台任务

export interface RemoteJobOptions {
  backend: AgentBackend
  /** 远端工作目录（POSIX 绝对路径）。 */
  cwd: string
  command: string
  /** 归属会话：决定完成通知唤醒谁，也是访问围栏。 */
  owner?: string
  /** 创建本次任务的工具调用（生命周期事件里可追溯到具体调用）。 */
  toolCall?: { callId: string; rootCallId: string }
  /** 轮询间隔覆盖（测试用）。 */
  pollIntervalMs?: number
}

/**
 * 完成通知里内联带回的输出上限。
 *
 * 宿主默认 2048 字节，训练脚本的 traceback 常常被截在中间、看不到真正的报错行。
 * 16KB 够放一段完整 traceback，又不至于把上下文撑爆；完整日志仍可用 job_output
 * 或直接 read 远端日志文件查看。
 */
export const JOB_OUTPUT_LIMIT_BYTES = 16 * 1024

/**
 * 注册一个远程后台任务，返回 registry 分配的 jobId。
 *
 * 与宿主 bash 的 `run_in_background` 同形：立刻返回 id，模型可以继续对话，
 * 结束后由 tool-jobs 把完成通知投递回本会话。
 *
 * 并发上限（dsh-jobs-local 的 maxConcurrentJobsPerOwner，默认 10）由 registry 自己
 * 在 start() 里检查并抛 JobError —— 这里**不 catch**，让错误原样透传给模型，
 * 提示它先用 job_kill 清理旧任务。
 */
export function startRemoteJob(registry: JobRegistryLike, options: RemoteJobOptions): string {
  return registry.start({
    kind: 'bash',
    label: options.command,
    ...(options.owner === undefined ? {} : { owner: options.owner }),
    ...(options.toolCall === undefined ? {} : { toolCall: options.toolCall }),
    outputLimitBytes: JOB_OUTPUT_LIMIT_BYTES,
    run: (job) => runRemoteJob(job, options)
  })
}

function runRemoteJob(job: JobHandleLike, options: RemoteJobOptions): JobHooksLike {
  const paths = pathsOf(job.id)
  const interval = options.pollIntervalMs ?? POLL_INTERVAL_MS
  let stopped = false
  let stopReason: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let finished = false
  let consecutiveErrors = 0
  let resolveDone: (outcome: JobOutcomeLike) => void = () => undefined
  const done = new Promise<JobOutcomeLike>((resolve) => {
    resolveDone = resolve
  })

  /** 只结算一次；停掉轮询链。日志文件保留，模型仍可用 read / job_output 查看。 */
  const settle = (outcome: JobOutcomeLike): void => {
    if (finished) return
    finished = true
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    resolveDone(outcome)
  }

  /** 尽力而为地杀掉远端进程组：发出去就不再等它。 */
  const killRemote = (): void => {
    void options.backend
      .run(killScript(paths), { cwd: '/', timeoutMs: POLL_TIMEOUT_MS, maxBytes: 4096 })
      .catch(() => undefined)
  }

  /** 一次轮询：返回状态与新增日志，并把日志推进输出环。 */
  const pollOnce = async (fromByte: number): Promise<{ alive: boolean; next: number }> => {
    const polled = await options.backend.run(pollScript(paths, fromByte), {
      cwd: '/',
      timeoutMs: POLL_TIMEOUT_MS,
      maxBytes: READ_CHUNK_BYTES + 8192
    })
    const { alive, total, delta } = parsePoll(polled.stdout)
    const next = Math.min(Math.max(total, fromByte), fromByte + READ_CHUNK_BYTES)
    // 只有确实读到了新字节才推进：已到文件尾（total <= fromByte）时 tail 仍可能因为
    // 远端把同一段又吐回来（或日志被截断后重写）而带内容，重复 append 会让输出环里出现重影。
    if (next > fromByte && delta.length > 0) job.append(delta, { channel: 'stdout' })
    return { alive, next }
  }

  /** 进程已退出：补齐最后一段日志、读退出码、给出结论。 */
  const finish = async (offset: number): Promise<void> => {
    let cursor = offset
    // 日志可能超过一个 chunk：把尾巴读完再下结论。
    for (let i = 0; i < 64; i += 1) {
      try {
        const polled = await pollOnce(cursor)
        if (polled.next <= cursor) break
        cursor = polled.next
      } catch {
        break
      }
    }
    let code: number | null = null
    try {
      const read = await options.backend.run(exitScript(paths), { cwd: '/', timeoutMs: POLL_TIMEOUT_MS, maxBytes: 1024 })
      const parsed = Number.parseInt(read.stdout.trim(), 10)
      if (Number.isInteger(parsed)) code = parsed
    } catch {
      /* 没有 .exit（例如被信号杀掉）就按无退出码处理 */
    }
    if (stopped) {
      settle({ status: 'killed', detail: stopReason ?? 'killed' })
      return
    }
    // 退出码非 0 记 completed + detail：与宿主前台渲染一致 —— 命令失败是结果，不是 job 失败。
    settle({ status: 'completed', detail: code === null ? 'exit code: unknown' : `exit code: ${code}` })
  }

  const tick = async (offset: number): Promise<void> => {
    if (finished) return
    try {
      const polled = await pollOnce(offset)
      if (polled.alive) {
        timer = setTimeout(() => void tick(polled.next), interval)
        timer.unref?.()
        return
      }
      await finish(polled.next)
    } catch {
      // 单次失败（SSH 抖动）不算失联：退避后再试，连续失败到上限才收尾。
      consecutiveErrors += 1
      if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        settle({ status: 'failed', detail: 'lost contact with the remote host while the job was running' })
        return
      }
      timer = setTimeout(() => void tick(offset), interval)
      timer.unref?.()
    }
  }

  // 启动：失败就直接结算，不进入轮询。
  void (async () => {
    let launched: Awaited<ReturnType<AgentBackend['run']>>
    try {
      launched = await options.backend.run(launchScript(paths, options.cwd, options.command), {
        cwd: options.cwd,
        timeoutMs: LAUNCH_TIMEOUT_MS,
        maxBytes: 8192
      })
    } catch (error) {
      settle({ status: 'failed', detail: `launch failed: ${error instanceof Error ? error.message : String(error)}` })
      return
    }
    if (launched.code !== 0) {
      settle({ status: 'failed', detail: launched.stderr.trim() || `launch exited with code ${launched.code ?? 'null'}` })
      return
    }
    if (stopped) {
      killRemote()
      settle({ status: 'killed', detail: stopReason ?? 'killed' })
      return
    }
    timer = setTimeout(() => void tick(0), interval)
    timer.unref?.()
  })()

  return {
    done,
    cancel: (reason?: string): void => {
      if (finished) return
      stopped = true
      stopReason = reason ?? 'cancelled'
      killRemote()
      // 不等远端确认：轮询发现进程消失后按 killed 结算；
      // 若连接已断，连续失败达到上限也会收尾。
    }
  }
}
