/*
 * @Description: 私有环境变量页的分组与顺序计算测试
 * @Author: YangHeng
 * @Date: 2026-12-23 15:45:00
 * @FilePath: /dsh-workspace/src/client/page/secrets-layout.test.ts
 */
import { describe, expect, it } from 'vitest'
import type { SecretView } from '../../types.js'
import { buildSections, layoutOf, moveGroup, moveSecret, shiftGroup, shiftSecret, UNGROUPED, type SecretSection } from './secrets-layout.js'

const secret = (id: string, group?: string, order?: number): SecretView => ({
  id,
  name: id,
  scopes: [],
  maskable: true,
  createdAt: '',
  updatedAt: '',
  ...(group !== undefined ? { group } : {}),
  ...(order !== undefined ? { order } : {})
})
const show = (sections: SecretSection[]): string => sections.map((s) => `${s.name || '-'}:${s.items.map((i) => i.id).join('')}`).join(' ')

describe('secrets-layout', () => {
  const base = buildSections([secret('d'), secret('b', 'X', 0), secret('a', 'X', 1), secret('c', 'Y')], ['X', 'Y'])

  it('手动顺序优先，未排过的按名称在后；分组不存在时归入未分组', () => {
    expect(show(base)).toBe('X:ba Y:c -:d')
    expect(show(buildSections([secret('n'), secret('m'), secret('z', undefined, 0), secret('g', 'gone')], []))).toBe('-:zgmn')
  })

  it('组内排序、跨组移动、放到末尾', () => {
    expect(show(moveSecret(base, 'a', 'X', 'b', 'before'))).toBe('X:ab Y:c -:d')
    expect(show(moveSecret(base, 'b', 'Y', 'c', 'after'))).toBe('X:a Y:cb -:d')
    expect(show(moveSecret(base, 'b', UNGROUPED))).toBe('X:a Y:c -:db')
    expect(moveSecret(base, 'b', 'X', 'b')).toBe(base)
  })

  it('分组移动时未分组始终在最后', () => {
    expect(show(moveGroup(base, 'Y', 'X', 'before'))).toBe('Y:c X:ba -:d')
    expect(show(moveGroup(base, 'X', UNGROUPED, 'after'))).toBe('Y:c X:ba -:d')
    expect(shiftGroup(base, 'Y', 1)).toBe(base)
    expect(show(shiftGroup(base, 'X', 1))).toBe('Y:c X:ba -:d')
  })

  it('键盘移动：组内一位，到边缘进入相邻分组', () => {
    expect(show(shiftSecret(base, 'b', 1))).toBe('X:ab Y:c -:d')
    expect(show(shiftSecret(base, 'a', 1))).toBe('X:b Y:ac -:d')
    expect(show(shiftSecret(base, 'c', -1))).toBe('X:bac Y: -:d')
    expect(shiftSecret(base, 'b', -1)).toBe(base)
  })

  it('提交内容不变形', () => {
    expect(layoutOf(base)).toEqual({
      groups: ['X', 'Y'],
      items: [
        { id: 'b', group: 'X' },
        { id: 'a', group: 'X' },
        { id: 'c', group: 'Y' },
        { id: 'd', group: '' }
      ]
    })
  })
})
