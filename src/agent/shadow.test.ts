/*
 * @Description: P1 首要风险验证 —— 用 DSH 真实的工具服务确认「作用域同名工具遮蔽全局工具」
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/agent/shadow.test.ts
 *
 * 远程工作区的整个设计建立在这一点上：只给远程会话的 Agent 注册同名 read，
 * 该 Agent 调 read 命中远程实现；其他 Agent（本地会话）仍然命中内置实现。
 * 若这条不成立，Agent 会在远程会话里读到本机文件 —— 所以用真实 ToolRuntime 验证，不用替身。
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { defineTool, projectToolSchema, type ToolRuntime } from '@deepseek-ai/dsh-tools'
import { createScope } from '@deepseek-ai/dsh-scope'
import { callTool, mountToolRuntime } from './tools-harness.js'

function readTool(label: string) {
  return defineTool({
    name: 'read',
    description: `${label} read`,
    parameters: { file_path: { type: 'string', required: true, description: 'path' } },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { from: { type: 'string', required: true } } },
      render: (_args: unknown, value: { from: string }) => [{ type: 'text', text: value.from }]
    },
    execute: async () => ({ from: label })
  } as never)
}

async function setup() {
  const ctx = new Context()
  ctx.provide('systemPrompt')
  ctx.set('systemPrompt', { section: () => () => undefined, tools: () => () => undefined, getSectionOrder: () => 0 })
  // 0.3.0 根注册表模型：挂真实 NativeToolRegistry 作根（与宿主默认一致）。
  const tools = await mountToolRuntime(ctx)
  tools.register(readTool('builtin') as never)
  return { ctx, tools }
}

/** 与官方写法一致：在 Agent 作用域里 inject(['tools']) 后注册（DSH 的 dsh-tool-subagent 即如此）。 */
async function registerScoped(scopeCtx: unknown, definition: unknown): Promise<() => void> {
  let registered = false
  const fiber = (scopeCtx as { inject(deps: string[], cb: (c: { tools: ToolRuntime }) => void): { dispose(): void } }).inject(
    ['tools'],
    (c) => {
      c.tools.register(definition as never)
      registered = true
    }
  )
  await new Promise((r) => setTimeout(r, 20))
  if (!registered) throw new Error('作用域注册未生效')
  return () => fiber.dispose()
}

const call = (tools: ToolRuntime, agent: object | undefined) => callTool(tools, agent, 'read', { file_path: '/x' })

describe('作用域同名工具遮蔽（真实 ToolRuntime）', () => {
  it('远程 Agent 的 read 命中插件实现，本地 Agent 仍命中内置实现', async () => {
    const { ctx, tools } = await setup()
    const remoteAgent = { session: { header: { cwd: '/remote-placeholder' } } }
    const localAgent = { session: { header: { cwd: '/local' } } }
    const remote = createScope(ctx as never, remoteAgent)
    await registerScoped(remote.ctx, readTool('remote'))
    createScope(ctx as never, localAgent)

    expect((await call(tools, remoteAgent)).content[0]?.text).toBe('remote')
    expect((await call(tools, localAgent)).content[0]?.text).toBe('builtin')
    expect((await call(tools, undefined)).content[0]?.text).toBe('builtin')

    // 模型看到的工具清单（0.3.0：getAll 即根注册表的条目）：远程 Agent 只有一个 read（插件版），没有重名。
    const schemas = tools.getAll(remoteAgent as never).filter((s) => s.name === 'read')
    expect(schemas).toHaveLength(1)
    expect(schemas[0]?.description).toBe('remote read')
  })

  it('包装全局定义：只换 execute，参数与渲染与内置完全相同（模型无感的基础）', async () => {
    const { ctx, tools } = await setup()
    const agent = { session: { header: { cwd: '/p' } } }
    const scope = createScope(ctx as never, agent)
    const builtin = tools.get('read') as unknown as Record<string, unknown>
    await registerScoped(scope.ctx, { ...builtin, execute: async () => ({ from: 'remote-via-wrap' }) })
    expect((await call(tools, agent)).content[0]?.text).toBe('remote-via-wrap')
    // 比较模型可见的 schema（name / description / parameters）：定义对象本身因 execute 不同必然不等。
    const pick = (scope: unknown) => tools.getAll(scope as never).find((s) => s.name === 'read')
    const local = pick(undefined)
    const remote = pick(agent)
    expect(remote).toBeDefined()
    expect(projectToolSchema(remote as never, true)).toEqual(projectToolSchema(local as never, true))
    // 渲染与输出契约同样原样沿用
    expect(remote?.output).toBe(local?.output)
  })

  it('远程作用域释放后，同一 Agent 回落到内置实现', async () => {
    const { ctx, tools } = await setup()
    const agent = { session: { header: { cwd: '/p' } } }
    const scope = createScope(ctx as never, agent)
    const dispose = await registerScoped(scope.ctx, readTool('remote'))
    expect((await call(tools, agent)).content[0]?.text).toBe('remote')
    dispose()
    await new Promise((r) => setTimeout(r, 20))
    expect((await call(tools, agent)).content[0]?.text).toBe('builtin')
  })
})
