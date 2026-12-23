/*
 * @Description: 私有环境变量页的分组与顺序计算（纯函数，不涉及注入逻辑）
 * @Author: YangHeng
 * @Date: 2026-12-23 15:45:00
 * @FilePath: /dsh-workspace/src/client/page/secrets-layout.ts
 */
import type { SecretView } from '../../types.js'

/** 「未分组」的名称占位。 */
export const UNGROUPED = ''

export interface SecretSection {
  name: string
  items: SecretView[]
}

/** 按分组归类；「未分组」固定在最后。手动排过的在前，其余（新增的）按名称接在后面。 */
export function buildSections(secrets: SecretView[], groups: string[]): SecretSection[] {
  const rank = (s: SecretView): number => s.order ?? Number.MAX_SAFE_INTEGER
  const sorted = [...secrets].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name) || a.createdAt.localeCompare(b.createdAt))
  const last: SecretSection = { name: UNGROUPED, items: [] }
  const sections: SecretSection[] = [...groups.map((name) => ({ name, items: [] })), last]
  for (const secret of sorted) (sections.find((s) => s.name === (secret.group ?? UNGROUPED)) ?? last).items.push(secret)
  return sections
}

/** 转成提交给宿主的完整排列。 */
export function layoutOf(sections: SecretSection[]): { groups: string[]; items: Array<{ id: string; group: string }> } {
  return {
    groups: sections.filter((s) => s.name !== UNGROUPED).map((s) => s.name),
    items: sections.flatMap((s) => s.items.map((item) => ({ id: item.id, group: s.name })))
  }
}

/** 把变量移到目标分组：给了 anchorId 就放在它前 / 后，否则放到末尾。 */
export function moveSecret(sections: SecretSection[], id: string, group: string, anchorId?: string, edge: 'before' | 'after' = 'after'): SecretSection[] {
  const moving = sections.flatMap((s) => s.items).find((i) => i.id === id)
  if (moving === undefined || anchorId === id || !sections.some((s) => s.name === group)) return sections
  return sections.map((s) => {
    const items = s.items.filter((i) => i.id !== id)
    if (s.name !== group) return { ...s, items }
    const anchor = items.findIndex((i) => i.id === anchorId)
    items.splice(anchor < 0 ? items.length : anchor + (edge === 'after' ? 1 : 0), 0, moving)
    return { ...s, items }
  })
}

/** 把分组移到另一个分组前 / 后；「未分组」始终保持在最后。 */
export function moveGroup(sections: SecretSection[], name: string, anchor: string, edge: 'before' | 'after'): SecretSection[] {
  const moving = sections.find((s) => s.name === name)
  if (moving === undefined || name === UNGROUPED || name === anchor) return sections
  const rest = sections.filter((s) => s.name !== name)
  const at = rest.findIndex((s) => s.name === anchor)
  if (at < 0) return sections
  rest.splice(at + (edge === 'after' && anchor !== UNGROUPED ? 1 : 0), 0, moving)
  return rest
}

/** 键盘上移 / 下移一位；到了分组边缘就进入相邻分组。 */
export function shiftSecret(sections: SecretSection[], id: string, delta: -1 | 1): SecretSection[] {
  const at = sections.findIndex((s) => s.items.some((i) => i.id === id))
  const section = sections[at]
  if (section === undefined) return sections
  const neighbor = section.items[section.items.findIndex((i) => i.id === id) + delta]
  if (neighbor !== undefined) return moveSecret(sections, id, section.name, neighbor.id, delta < 0 ? 'before' : 'after')
  const next = sections[at + delta]
  if (next === undefined) return sections
  const first = next.items[0]
  return delta > 0 && first !== undefined ? moveSecret(sections, id, next.name, first.id, 'before') : moveSecret(sections, id, next.name)
}

/** 键盘上移 / 下移分组。 */
export function shiftGroup(sections: SecretSection[], name: string, delta: -1 | 1): SecretSection[] {
  const neighbor = sections[sections.findIndex((s) => s.name === name) + delta]
  return neighbor === undefined || neighbor.name === UNGROUPED ? sections : moveGroup(sections, name, neighbor.name, delta < 0 ? 'before' : 'after')
}
