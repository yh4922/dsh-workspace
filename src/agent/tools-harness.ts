/*
 * @Description: 测试用的真实 ToolRuntime 装配 —— 按 DSH 0.3.0 根注册表模型挂载，并把批量执行折回单次调用
 * @Author: YangHeng
 * @Date: 2026-12-14 00:00:00
 * @FilePath: /dsh-workspace/src/agent/tools-harness.ts
 *
 * 0.3.0 起（升级指南 v0.2.3-alpha.2/tool-registry-roots）：
 *   - ToolRuntime 不再接受 { mode, maxParallelSubCalls } 配置，必须 setRoot() 选一个根注册表，否则 get / execute 抛
 *     TOOL_REGISTRY_UNAVAILABLE；宿主默认是 NativeToolRegistry（各作用域的注册项即模型可调用的条目）。
 *   - execute() 改为批量：{ calls: ToolCallBlock[] } → { results: [{ callId, result }] }，arguments 是 JSON 字符串。
 *   - schemas() 已删除，模型看到的清单 = getAll(scope)。
 */
import type { Context } from '@deepseek-ai/cordis'
import { ToolRuntime, type NativeToolRegistry, type ToolRegistry } from '@deepseek-ai/dsh-tools'

/**
 * NativeToolRegistry 在包入口只导出类型，类本身只在源码里（package.json 的 ./src/* 导出）。
 * 用变量说明符动态导入：vitest 照常转译，tsc 不去解析 / 类型检查 node_modules 里的 .ts 源码（那里用了 .ts 后缀导入）。
 */
const NATIVE_REGISTRY_MODULE = '@deepseek-ai/dsh-tools/src/native-registry.ts'

/** 新建一个真实的 NativeToolRegistry（宿主默认的根注册表）。 */
export async function createNativeRoot(): Promise<NativeToolRegistry> {
  const { NativeToolRegistry: Native } = (await import(/* @vite-ignore */ NATIVE_REGISTRY_MODULE)) as { NativeToolRegistry: new () => NativeToolRegistry }
  return new Native()
}

/**
 * 挂载 ToolRuntime 并选定根注册表。
 * @param root 'native'（默认，真实 NativeToolRegistry）；传入注册表可模拟 PTC 等其他根；'none' 不选根（模拟根不可用）
 */
export async function mountToolRuntime(ctx: Context, root: ToolRegistry | 'native' | 'none' = 'native'): Promise<ToolRuntime> {
  ctx.plugin(ToolRuntime as never, {} as never)
  await new Promise((r) => setTimeout(r, 50))
  const runtime = (ctx as unknown as { tools: ToolRuntime }).tools
  if (root !== 'none') runtime.setRoot(root === 'native' ? await createNativeRoot() : root)
  return runtime
}

export interface CallOutcome {
  content: Array<{ type?: string; text?: string }>
  isError: boolean
}

/** 以模型直接调用的方式执行一次工具（单元素批次），返回该调用的结果。 */
export async function callTool(runtime: ToolRuntime, agent: object | undefined, name: string, args: Record<string, unknown>, callId = `c${Math.random()}`): Promise<CallOutcome> {
  const batch = await runtime.execute({
    calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal,
    ...(agent !== undefined ? { agent } : {})
  } as never)
  const result = batch.results[0]?.result
  if (result === undefined) throw new Error(`tool batch returned no result for ${name}`)
  return { content: result.content as CallOutcome['content'], isError: result.isError }
}

/** 某作用域（Agent / preset；undefined = 全局视图）下模型可直接调用的工具名。 */
export function toolNames(runtime: ToolRuntime, scope: unknown): string[] {
  return runtime.getAll(scope as never).map((d) => d.name)
}
