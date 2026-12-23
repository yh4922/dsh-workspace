/*
 * @Description: 「私有环境变量」页签 —— 分组列表、拖动排序、新增 / 编辑弹窗、查看、删除
 * @Author: YangHeng
 * @Date: 2026-12-22 15:15:00
 * @FilePath: /dsh-workspace/src/client/page/SecretsPane.tsx
 *
 * 列表接口不返回值；只有点「查看」时才单独取那一条，收起或离开页面即从内存里丢掉。
 */
import { useCallback, useEffect, useState, type DragEvent, type KeyboardEvent } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { SECRET_MASK_MIN_LENGTH, type SecretView } from '../../types.js'
import type { SaveSecretInput, SecretWorkspaceView, SecretsOutput } from '../../wire/dto.js'
import type { Translate } from '../context.js'
import { IconChevronDown } from '../icons.js'
import { IconButton, IconFolder, IconPencil, IconPlus, IconTrash } from '../sidebar/ui.js'
import { useDialogs } from './dialogs.js'
import { Field, Segment } from './fields.js'
import { buildSections, layoutOf, moveGroup, moveSecret, shiftGroup, shiftSecret, UNGROUPED, type SecretSection } from './secrets-layout.js'
import { messageOf, type useWorkspace } from './useWorkspace.js'

/** 拖拽数据类型：只认本页发起的拖拽，外部拖进来的文件 / 文字不响应。 */
const DRAG_TYPE = 'application/x-dshws-secret'
/** 分组名长度上限（与宿主 manifest 的校验一致）。 */
const GROUP_NAME_MAX = 80
/** 折叠状态只是本机的查看偏好，存浏览器即可。 */
const COLLAPSED_KEY = 'dshws.secrets.collapsed'

type Dragging = { kind: 'secret'; id: string } | { kind: 'group'; name: string }
/** 放置位置：某个变量 / 分组的前后，或放进某个分组的末尾。 */
type Drop = { kind: 'secret'; id: string; edge: 'before' | 'after' } | { kind: 'group'; name: string; edge: 'before' | 'after' | 'into' }

function readCollapsed(): string[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]') as unknown
    return Array.isArray(parsed) ? parsed.filter((g): g is string => typeof g === 'string') : []
  } catch {
    return []
  }
}

/** 指针在元素上半部还是下半部。 */
function edgeOf(e: DragEvent): 'before' | 'after' {
  const box = e.currentTarget.getBoundingClientRect()
  return e.clientY < box.top + box.height / 2 ? 'before' : 'after'
}

export interface SecretsPaneProps {
  t: Translate
  call: ReturnType<typeof useWorkspace>['call']
  vault: { initialized: boolean; unlocked: boolean }
  onError(error: unknown): void
}

export function SecretsPane(props: SecretsPaneProps) {
  const { t, call, vault, onError } = props
  const dialogs = useDialogs()
  const [data, setData] = useState<SecretsOutput>({ secrets: [], groups: [], workspaces: [] })
  const [editing, setEditing] = useState<{ secret: SecretView | undefined; group: string } | null>(null)
  const [revealed, setRevealed] = useState<Record<string, string>>({})
  const [collapsed, setCollapsed] = useState<string[]>(readCollapsed)
  const [dragging, setDragging] = useState<Dragging | null>(null)
  const [drop, setDrop] = useState<Drop | null>(null)
  const sections = buildSections(data.secrets, data.groups)

  const reload = useCallback(() => {
    void call('listSecrets', {}).then(setData, onError)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 上锁后立即收起已显示的值；解锁 / 导入备份后重新取列表。
  useEffect(() => {
    setRevealed({})
    reload()
  }, [reload, vault.unlocked])

  const toggle = (id: string): void => {
    if (revealed[id] !== undefined) {
      setRevealed(({ [id]: _hidden, ...rest }) => rest)
      return
    }
    void call('revealSecret', { id }).then((r) => setRevealed((prev) => ({ ...prev, [id]: r.value })), onError)
  }

  const remove = async (secret: SecretView): Promise<void> => {
    const ok = await dialogs.confirm({
      title: t('secrets.delete'),
      message: t('secrets.deleteConfirm', { name: secret.name }),
      confirmLabel: t('secrets.delete'),
      danger: true
    })
    if (ok) await call('deleteSecret', { id: secret.id }).then(reload, onError)
  }

  // ---------------------------------------------------------------- 分组与顺序
  /** 先改界面再保存，拖完立即到位；保存失败时提示并取回宿主的实际顺序。 */
  const arrange = (next: SecretSection[]): void => {
    if (next === sections) return
    const layout = layoutOf(next)
    const spots = new Map(layout.items.map((item, order) => [item.id, { group: item.group, order }]))
    setData((prev) => ({ ...prev, groups: layout.groups, secrets: prev.secrets.map((s) => ({ ...s, ...spots.get(s.id) })) }))
    void call('arrangeSecrets', layout).catch((error: unknown) => {
      onError(error)
      reload()
    })
  }

  const toggleGroup = (name: string): void => {
    const next = collapsed.includes(name) ? collapsed.filter((g) => g !== name) : [...collapsed, name]
    setCollapsed(next)
    try {
      localStorage.setItem(COLLAPSED_KEY, JSON.stringify(next))
    } catch {
      /* 存不了就只在本次有效 */
    }
  }

  const askGroupName = (title: string, current = ''): Promise<string | null> =>
    dialogs.prompt({
      title,
      label: t('secrets.groupName'),
      defaultValue: current,
      validate: (value) => {
        if (value.length > GROUP_NAME_MAX) return t('secrets.groupTooLong', { max: GROUP_NAME_MAX })
        return value !== current && data.groups.includes(value) ? t('secrets.groupExists') : undefined
      }
    })

  const addGroup = async (): Promise<void> => {
    const name = await askGroupName(t('secrets.groupAdd'))
    if (name !== null) arrange([{ name, items: [] }, ...sections])
  }

  const renameGroup = async (from: string): Promise<void> => {
    const name = await askGroupName(t('secrets.groupRename'), from)
    if (name !== null && name !== from) arrange(sections.map((s) => (s.name === from ? { ...s, name } : s)))
  }

  const deleteGroup = async (section: SecretSection): Promise<void> => {
    const ok = await dialogs.confirm({
      title: t('secrets.groupDelete'),
      message: t('secrets.groupDeleteConfirm', { name: section.name }),
      confirmLabel: t('secrets.groupDelete'),
      danger: true
    })
    if (!ok) return
    const rest = sections.filter((s) => s.name !== section.name)
    arrange(rest.map((s) => (s.name === UNGROUPED ? { ...s, items: [...s.items, ...section.items] } : s)))
  }

  // ---------------------------------------------------------------- 拖动
  const endDrag = (): void => {
    setDragging(null)
    setDrop(null)
  }

  /** 只有手柄能发起拖动：整行可拖的话，查看出来的值就没法选中复制了。 */
  const gripProps = (item: Dragging, onShift: (delta: -1 | 1) => void) => ({
    className: 'dshws-secrets-grip',
    role: 'button',
    tabIndex: 0,
    title: t('secrets.drag'),
    'aria-label': t('secrets.drag'),
    'data-grip': item.kind === 'secret' ? `s:${item.id}` : `g:${item.name}`,
    draggable: true,
    onClick: (e: { stopPropagation(): void }) => e.stopPropagation(),
    onDragStart: (e: DragEvent) => {
      e.stopPropagation()
      e.dataTransfer.setData(DRAG_TYPE, '1')
      e.dataTransfer.effectAllowed = 'move'
      const row = e.currentTarget.closest(item.kind === 'secret' ? '.dshws-set-row' : '.dshws-group-head')
      if (row !== null) e.dataTransfer.setDragImage(row, 12, 12)
      // 推迟到下一帧再改 DOM：dragstart 里同步改动，Chromium 可能直接取消这次拖动。
      setTimeout(() => setDragging(item), 0)
    },
    onDragEnd: endDrag,
    onKeyDown: (e: KeyboardEvent) => {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
      e.preventDefault()
      onShift(e.key === 'ArrowUp' ? -1 : 1)
      // 跨组移动会重建这一行、丢掉焦点：找回新的手柄，才能连续按方向键。
      const grip = e.currentTarget.getAttribute('data-grip') ?? ''
      const list = e.currentTarget.closest('.dshws-secrets-list')
      setTimeout(() => list?.querySelector<HTMLElement>(`[data-grip="${CSS.escape(grip)}"]`)?.focus(), 0)
    }
  })

  /** 放置目标：内层（变量行）先处理并阻止冒泡，落空的位置才归外层分组。 */
  const dropProps = (locate: (e: DragEvent, item: Dragging) => Drop | null) => ({
    onDragOver: (e: DragEvent) => {
      if (dragging === null || !e.dataTransfer.types.includes(DRAG_TYPE)) return
      const next = locate(e, dragging)
      if (next === null) return
      e.preventDefault()
      e.stopPropagation()
      e.dataTransfer.dropEffect = 'move'
      if (JSON.stringify(next) !== JSON.stringify(drop)) setDrop(next)
    },
    onDrop: (e: DragEvent) => {
      if (dragging === null || !e.dataTransfer.types.includes(DRAG_TYPE)) return
      const target = locate(e, dragging)
      if (target === null) return
      e.preventDefault()
      e.stopPropagation()
      endDrag()
      if (dragging.kind === 'group') {
        if (target.kind === 'group' && target.edge !== 'into') arrange(moveGroup(sections, dragging.name, target.name, target.edge))
      } else if (target.kind === 'group') {
        arrange(moveSecret(sections, dragging.id, target.name))
      } else {
        const group = sections.find((s) => s.items.some((i) => i.id === target.id))?.name ?? UNGROUPED
        arrange(moveSecret(sections, dragging.id, group, target.id, target.edge))
      }
    }
  })

  const scopeText = (secret: SecretView): string =>
    secret.scopes.length === 0
      ? t('secrets.scopeAll')
      : secret.scopes.map((p) => data.workspaces.find((w) => w.path === p)?.title ?? p).join(', ')

  const renderSecret = (secret: SecretView) => (
    <div
      key={secret.id}
      className="dshws-set-row"
      data-dragging={dragging?.kind === 'secret' && dragging.id === secret.id}
      data-drop={drop?.kind === 'secret' && drop.id === secret.id ? drop.edge : undefined}
      {...dropProps((e, item) => (item.kind === 'secret' ? { kind: 'secret', id: secret.id, edge: edgeOf(e) } : null))}
    >
      <span {...gripProps({ kind: 'secret', id: secret.id }, (delta) => arrange(shiftSecret(sections, secret.id, delta)))}>
        <IconGrip />
      </span>
      <div className="dshws-set-text">
        <div className="dshws-set-title dshws-mono">{secret.name}</div>
        <div className="dshws-secrets-value dshws-mono">{revealed[secret.id] ?? '••••••••'}</div>
        <div className="dshws-set-desc">
          {scopeText(secret)}
          {secret.note !== undefined ? ` · ${secret.note}` : ''}
          {!secret.maskable ? <span className="dshws-set-note">{t('secrets.tooShort', { min: SECRET_MASK_MIN_LENGTH })}</span> : null}
        </div>
      </div>
      <div className="dshws-set-control dshws-set-actions">
        <Button size="sm" variant="outline" disabled={!vault.unlocked} onClick={() => toggle(secret.id)}>
          {t(revealed[secret.id] !== undefined ? 'secrets.hide' : 'secrets.show')}
        </Button>
        <Button size="sm" variant="outline" onClick={() => setEditing({ secret, group: secret.group ?? UNGROUPED })}>
          {t('secrets.edit')}
        </Button>
        <Button size="sm" variant="outline" onClick={() => void remove(secret)}>
          {t('secrets.delete')}
        </Button>
      </div>
    </div>
  )

  const renderSection = (section: SecretSection) => {
    const { name, items } = section
    const grouped = name !== UNGROUPED
    const open = !collapsed.includes(name)
    return (
      <div
        key={name}
        className="dshws-secrets-group"
        data-dragging={dragging?.kind === 'group' && dragging.name === name}
        data-drop={drop?.kind === 'group' && drop.name === name ? drop.edge : undefined}
        {...dropProps((e, item) => {
          if (item.kind === 'secret') return { kind: 'group', name, edge: 'into' }
          // 「未分组」固定在最后：分组只能放到它前面。
          return { kind: 'group', name, edge: grouped ? edgeOf(e) : 'before' }
        })}
      >
        <div className="dshws-group-head" data-open={open} onClick={() => toggleGroup(name)}>
          {grouped ? (
            <span {...gripProps({ kind: 'group', name }, (delta) => arrange(shiftGroup(sections, name, delta)))}>
              <IconGrip />
            </span>
          ) : null}
          <span className="dshws-group-caret">
            <IconChevronDown size={14} />
          </span>
          <IconFolder open={open} size={15} />
          <span className="dshws-group-name">{grouped ? name : t('secrets.ungrouped')}</span>
          <span className="dshws-group-count">{items.length}</span>
          {grouped ? (
            <span className="dshws-group-actions" onClick={(e) => e.stopPropagation()}>
              <IconButton title={t('secrets.addInGroup')} disabled={!vault.unlocked} onClick={() => setEditing({ secret: undefined, group: name })}>
                <IconPlus size={14} />
              </IconButton>
              <IconButton title={t('secrets.groupRename')} onClick={() => void renameGroup(name)}>
                <IconPencil size={14} />
              </IconButton>
              <IconButton tone="danger" title={t('secrets.groupDelete')} onClick={() => void deleteGroup(section)}>
                <IconTrash size={14} />
              </IconButton>
            </span>
          ) : null}
        </div>
        {open ? (
          <div className="dshws-secrets-rows">
            {items.length === 0 ? <div className="dshws-secrets-hint">{t('secrets.groupEmpty')}</div> : items.map(renderSecret)}
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <div className="dshws-settings">
      <section className="dshws-set-card">
        <div className="dshws-secrets-head">
          <div className="dshws-section-title">{t('secrets.title')}</div>
          <div className="dshws-set-control dshws-set-actions">
            <Button size="sm" variant="outline" onClick={() => void addGroup()}>
              {t('secrets.groupAdd')}
            </Button>
            <Button size="sm" variant="outline" disabled={!vault.unlocked} onClick={() => setEditing({ secret: undefined, group: UNGROUPED })}>
              {t('secrets.add')}
            </Button>
          </div>
        </div>
        <div className="dshws-set-desc">
          {t('secrets.hint')}
          {!vault.unlocked ? <span className="dshws-set-note">{t(vault.initialized ? 'secrets.locked' : 'secrets.needsVault')}</span> : null}
        </div>
        {data.secrets.length === 0 ? <div className="dshws-secrets-empty">{t('secrets.empty')}</div> : null}
        <div
          className="dshws-secrets-list"
          onDragLeave={(e) => {
            // 拖出整个列表时清掉放置提示。
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDrop(null)
          }}
        >
          {/* 没建过分组时就是一张平铺列表，不出现「未分组」标题 */}
          {data.groups.length === 0 ? (
            <div className="dshws-secrets-rows">{sections.flatMap((s) => s.items).map(renderSecret)}</div>
          ) : (
            sections.map(renderSection)
          )}
        </div>
        {editing !== null ? (
          <SecretForm
            t={t}
            secret={editing.secret}
            initialGroup={editing.group}
            groups={data.groups}
            workspaces={data.workspaces}
            unlocked={vault.unlocked}
            onClose={() => setEditing(null)}
            onSave={async (input) => {
              await call('saveSecret', input)
              setEditing(null)
              setRevealed({})
              reload()
            }}
          />
        ) : null}
      </section>
    </div>
  )
}

/** 拖动手柄（六个点）。 */
function IconGrip() {
  return (
    <svg width="12" height="14" viewBox="0 0 12 14" fill="currentColor" aria-hidden="true">
      {[3, 7, 11].flatMap((y) => [<circle key={`l${y}`} cx="4" cy={y} r="1.2" />, <circle key={`r${y}`} cx="8" cy={y} r="1.2" />])}
    </svg>
  )
}

function SecretForm(props: {
  t: Translate
  secret: SecretView | undefined
  initialGroup: string
  groups: string[]
  workspaces: SecretWorkspaceView[]
  unlocked: boolean
  onClose(): void
  onSave(input: SaveSecretInput): Promise<void>
}) {
  const { t, secret } = props
  const [name, setName] = useState(secret?.name ?? '')
  const [value, setValue] = useState('')
  const [visible, setVisible] = useState(false)
  const [note, setNote] = useState(secret?.note ?? '')
  const [group, setGroup] = useState(props.initialGroup)
  const [limited, setLimited] = useState((secret?.scopes.length ?? 0) > 0)
  const [scopes, setScopes] = useState<string[]>(secret?.scopes ?? [])
  const [submitted, setSubmitted] = useState(false)
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)

  const nameError = /^[A-Za-z_][A-Za-z0-9_]*$/.test(name.trim()) ? undefined : t('secrets.nameInvalid')
  const valueError = secret === undefined && value === '' ? t('form.required') : undefined
  const scopeError = limited && scopes.length === 0 ? t('secrets.scopeRequired') : undefined

  // 已删除的工作区仍留在生效范围里：照样列出来，才能取消勾选。
  const options: SecretWorkspaceView[] = [
    ...props.workspaces,
    ...(secret?.scopes ?? []).filter((p) => !props.workspaces.some((w) => w.path === p)).map((p) => ({ path: p, title: p, detail: t('secrets.scopeMissing'), remote: false }))
  ]

  const submit = async (): Promise<void> => {
    setSubmitted(true)
    if (nameError !== undefined || valueError !== undefined || scopeError !== undefined) return
    setSaving(true)
    setFormError(null)
    try {
      await props.onSave({
        ...(secret !== undefined ? { id: secret.id } : {}),
        name: name.trim(),
        ...(value !== '' ? { value } : {}),
        ...(note.trim() !== '' ? { note: note.trim() } : {}),
        scopes: limited ? scopes : [],
        group
      })
    } catch (error) {
      setFormError(messageOf(error))
      setSaving(false)
    }
  }

  return (
    <Modal
      open
      onClose={props.onClose}
      title={t(secret === undefined ? 'secrets.add' : 'secrets.edit')}
      closeLabel={t('common.close')}
      className="dshws-group-dialog"
      footer={
        <div className="dshws-footer">
          <Button variant="outline" onClick={props.onClose} disabled={saving}>
            {t('form.cancel')}
          </Button>
          <Button variant="primary" onClick={() => void submit()} disabled={saving}>
            {t(saving ? 'form.saving' : 'form.save')}
          </Button>
        </div>
      }
    >
      <div className="dshws-form">
        {formError !== null ? <div className="dshws-form-error">{formError}</div> : null}
        <Field label={t('secrets.name')} required error={submitted ? nameError : undefined}>
          <input className="dshws-input dshws-mono" value={name} maxLength={200} placeholder="MY_API_KEY" spellCheck={false} autoFocus onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field
          label={t('secrets.value')}
          required={secret === undefined}
          hint={
            value !== '' && value.length < SECRET_MASK_MIN_LENGTH
              ? t('secrets.tooShort', { min: SECRET_MASK_MIN_LENGTH })
              : secret !== undefined
                ? t('secrets.valueKeep')
                : undefined
          }
          error={submitted ? valueError : undefined}
        >
          {/* 用 textarea 而不是密码框：密码框会吞掉换行，多行密钥（PEM）存进去就坏了。 */}
          <textarea
            className="dshws-textarea dshws-mono"
            data-secret={!visible}
            rows={3}
            value={value}
            maxLength={8192}
            disabled={!props.unlocked}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => setValue(e.target.value)}
          />
        </Field>
        <label className="dshws-check">
          <input type="checkbox" checked={visible} onChange={(e) => setVisible(e.target.checked)} />
          {t('secrets.showInput')}
        </label>
        <Field label={t('secrets.note')} hint={t('secrets.noteHint')}>
          <input className="dshws-input" value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} />
        </Field>
        {props.groups.length > 0 ? (
          <Field label={t('secrets.group')}>
            <select className="dshws-select" value={group} onChange={(e) => setGroup(e.target.value)}>
              <option value={UNGROUPED}>{t('secrets.ungrouped')}</option>
              {props.groups.map((g) => (
                <option key={g} value={g}>
                  {g}
                </option>
              ))}
            </select>
          </Field>
        ) : null}
        <div className="dshws-field">
          <span className="dshws-label">{t('secrets.scope')}</span>
          <Segment
            value={limited ? 'some' : 'all'}
            options={[
              { value: 'all', label: t('secrets.scopeAll') },
              { value: 'some', label: t('secrets.scopeSome') }
            ]}
            onChange={(v) => setLimited(v === 'some')}
          />
          {limited ? (
            <div className="dshws-secrets-scopes">
              {options.map((w) => (
                <label key={w.path} className="dshws-check" title={w.path}>
                  <input
                    type="checkbox"
                    checked={scopes.includes(w.path)}
                    onChange={(e) => setScopes((prev) => (e.target.checked ? [...prev, w.path] : prev.filter((p) => p !== w.path)))}
                  />
                  <span>{w.title}</span>
                  <span className="dshws-secrets-detail">{w.detail}</span>
                </label>
              ))}
            </div>
          ) : null}
          {submitted && scopeError !== undefined ? <span className="dshws-field-error">{scopeError}</span> : null}
        </div>
      </div>
    </Modal>
  )
}
