/*
 * @Description: 远程终端的环境变量注入 —— 先关回显、再送值，值不出现在屏幕与回放记录里
 * @Author: YangHeng
 * @Date: 2026-12-23 17:00:00
 * @FilePath: /dsh-workspace/src/terminal/env-handshake.ts
 *
 * 直接往 shell 里敲 `export K='值'` 会被原样回显（shell 启动前由 tty 回显一次，行编辑器再回显一次），
 * 事后 clear 也只清得掉屏幕，清不掉宿主保存的回放缓冲。所以分两步：
 *   1. 先发一行不含值的引导命令：关回显 → 输出就绪标记 → 逐行读取 → 恢复回显 → 清屏；
 *   2. 宿主在输出里看到标记（此时回显一定已关）才把值发过去。
 * 等不到标记就永远不发值：宁可没有变量，也不能让值出现在屏幕上。
 */
import { randomBytes } from 'node:crypto'
import type { ShellChannel } from './registry.js'

/** 等不到就绪标记多久后放弃等待（fish 等非 POSIX shell 不认识引导命令）。 */
const FALLBACK_MS = 8000
/** 每行载荷长度：macOS 的 tty 规范模式一行最多 1024 字节，超出会被丢弃。 */
const CHUNK = 400

/** 引导命令。行首空格避开历史记录；清屏在 tail（cd / 启动命令）之前，免得把它们的报错一起清掉。 */
export function bootstrapLine(nonce: string, tail: string | undefined): string {
  return (
    ` if stty -echo 2>/dev/null; then printf '\\033]5379;%s\\007' '${nonce}'; __dshws=; ` +
    // 只收 ':' 开头的行：这期间用户敲的内容、超时后补发的命令都不能混进变量里。
    `while IFS= read -r __dshwl; do case "$__dshwl" in :.) break;; :*) __dshws="$__dshws\${__dshwl#:}";; esac; done; ` +
    `stty echo; eval "$(printf '%b' "$__dshws")"; unset __dshws __dshwl; fi; ` +
    `printf '\\033[H\\033[2J\\033[3J'${tail === undefined ? '' : `; ${tail}`}\n`
  )
}

/** 就绪标记（OSC 序列，终端不显示）。引导命令的回显里是字面的 `\033`，不会被误认成标记。 */
export function readyMarker(nonce: string): string {
  return `\x1b]5379;${nonce}\x07`
}

/** 把 shell 语句编码成多行载荷：字母数字以外的字节写成 `\0ooo`，由远端 printf '%b' 还原（换行、引号、中文都安全）。 */
export function encodePayload(script: string): string {
  let encoded = ''
  for (const byte of Buffer.from(script, 'utf8')) {
    const ch = String.fromCharCode(byte)
    encoded += /[A-Za-z0-9_=]/.test(ch) ? ch : `\\0${byte.toString(8).padStart(3, '0')}`
  }
  let out = ''
  for (let i = 0; i < encoded.length; i += CHUNK) out += `:${encoded.slice(i, i + CHUNK)}\n`
  return `${out}:.\n`
}

/**
 * 在刚打开的 shell 里注入环境变量并执行后续命令。
 *
 * 必须在返回 channel 之前同步调用：挂上 data 监听会让流开始流动，但首个数据块最早在当前微任务队列清空后才派发，
 * 注册表在那之前已挂好自己的监听，不会漏掉开头的输出。
 * @param script 设置环境变量的 shell 语句（含值）
 * @param tail 之后执行的命令（cd、启动命令，不含值）
 * @param onTimeout 迟迟等不到就绪标记时回调
 */
export function injectEnv(channel: ShellChannel, script: string, tail: string | undefined, onTimeout: () => void, fallbackMs = FALLBACK_MS): void {
  const nonce = randomBytes(12).toString('hex')
  const marker = readyMarker(nonce)
  let seen = ''
  let done = false
  const timer = setTimeout(() => {
    onTimeout()
    // 引导命令没被执行，cd 与启动命令也就没跑：单独补发。若其实只是 shell 启动慢，这一行会被读取循环忽略，不会重复执行。
    if (tail !== undefined) channel.write(` ${tail}\n`)
  }, fallbackMs)
  timer.unref?.()
  channel.on('close', () => clearTimeout(timer))
  channel.on('data', (chunk) => {
    if (done) return
    seen += chunk.toString('latin1')
    if (!seen.includes(marker)) {
      // 标记可能被切在两个数据块之间：只留够拼接的尾巴。
      seen = seen.slice(-marker.length)
      return
    }
    done = true
    seen = ''
    clearTimeout(timer)
    channel.write(encodePayload(script))
  })
  channel.write(bootstrapLine(nonce, tail))
}
