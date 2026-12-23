/*
 * @Description: 「私有环境变量」页签 —— 列表、新增 / 编辑弹窗、查看、删除
 * @Author: YangHeng
 * @Date: 2026-12-22 15:15:00
 * @FilePath: /dsh-workspace/src/client/page/SecretsPane.tsx
 *
 * 列表接口不返回值；只有点「查看」时才单独取那一条，收起或离开页面即从内存里丢掉。
 */
import { useCallback, useEffect, useState } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { SECRET_MASK_MIN_LENGTH, type SecretView } from '../../types.js'
import type { SaveSecretInput, SecretWorkspaceView, SecretsOutput } from '../../wire/dto.js'
import type { Translate } from '../context.js'
import { useDialogs } from './dialogs.js'
import { Field, Segment } from './fields.js'
import { messageOf, type useWorkspace } from './useWorkspace.js'

export interface SecretsPaneProps {
  t: Translate
  call: ReturnType<typeof useWorkspace>['call']
  vault: { initialized: boolean; unlocked: boolean }
  onError(error: unknown): void
}

export function SecretsPane(props: SecretsPaneProps) {
  const { t, call, vault, onError } = props
  const dialogs = useDialogs()
  const [data, setData] = useState<SecretsOutput>({ secrets: [], workspaces: [] })
  const [editing, setEditing] = useState<{ secret: SecretView | undefined } | null>(null)
  const [revealed, setRevealed] = useState<Record<string, string>>({})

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

  const scopeText = (secret: SecretView): string =>
    secret.scopes.length === 0
      ? t('secrets.scopeAll')
      : secret.scopes.map((p) => data.workspaces.find((w) => w.path === p)?.title ?? p).join(', ')

  return (
    <div className="dshws-settings">
      <section className="dshws-set-card">
        <div className="dshws-secrets-head">
          <div className="dshws-section-title">{t('secrets.title')}</div>
          <Button size="sm" variant="outline" disabled={!vault.unlocked} onClick={() => setEditing({ secret: undefined })}>
            {t('secrets.add')}
          </Button>
        </div>
        <div className="dshws-set-desc">
          {t('secrets.hint')}
          {!vault.unlocked ? <span className="dshws-set-note">{t(vault.initialized ? 'secrets.locked' : 'secrets.needsVault')}</span> : null}
        </div>
        {data.secrets.length === 0 ? <div className="dshws-secrets-empty">{t('secrets.empty')}</div> : null}
        {data.secrets.map((secret) => (
          <div key={secret.id} className="dshws-set-row">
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
              <Button size="sm" variant="outline" onClick={() => setEditing({ secret })}>
                {t('secrets.edit')}
              </Button>
              <Button size="sm" variant="outline" onClick={() => void remove(secret)}>
                {t('secrets.delete')}
              </Button>
            </div>
          </div>
        ))}
        {editing !== null ? (
          <SecretForm
            t={t}
            secret={editing.secret}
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

function SecretForm(props: {
  t: Translate
  secret: SecretView | undefined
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
        scopes: limited ? scopes : []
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
