'use client'

import { apiErrorMessage, postJson } from '@/components/events/api'
import { inputClass } from '@/components/organization/OrganizationFields'
import type { NominationGroup } from '@/lib/nominations'
import { Badge } from '@/shared/Badge'
import { useRouter } from 'next/navigation'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

const btn = 'rounded-xl px-3 py-1.5 text-sm font-medium transition disabled:opacity-50'
const btnPrimary = `${btn} btn-brand`
const btnSecondary = `${btn} border border-neutral-300 text-neutral-700 hover:bg-neutral-50 dark:border-neutral-600 dark:text-neutral-200 dark:hover:bg-neutral-800`

export interface NominationsPanelProps {
  orgId: string
  eventId: string
  /** Event is draft or scheduled: nominations can be opened. */
  canOpen: boolean
  open: boolean
  /** Owner or admin, and the event is not closed. */
  canManage: boolean
  categories: { id: string; name: string }[]
  groups: NominationGroup[]
  /** `${categoryId}:${nameKey}` of nominees that already exist, for the duplicate hint. */
  existingKeys: string[]
  /** Nominee names by id, for decided groups. */
  nomineeNames: Record<string, string>
}

/** The organizer's side of public nominations (PRD 5.2, decision #5). */
export default function NominationsPanel(props: NominationsPanelProps) {
  const { t } = useTranslation()
  const router = useRouter()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [names, setNames] = useState<Record<string, string>>({})

  const run = async (fn: () => Promise<unknown>) => {
    setError('')
    setBusy(true)
    try {
      await fn()
      router.refresh()
    } catch (err) {
      setError(apiErrorMessage(err, t('errors:auth.unknown')))
    } finally {
      setBusy(false)
    }
  }

  const categoryName = new Map(props.categories.map((c) => [c.id, c.name]))
  const existing = new Set(props.existingKeys)
  const pending = props.groups.filter((g) => g.status === 'pending')
  const decided = props.groups.filter((g) => g.status !== 'pending')
  const keyOf = (g: NominationGroup) => `${g.categoryId}:${g.nameKey}`

  const toggle = (open: boolean) =>
    run(() => postJson(`/api/orgs/${props.orgId}/events/${props.eventId}`, { nominationsOpen: open }, 'PATCH'))
  const decide = (g: NominationGroup, action: 'approve' | 'reject') => {
    if (action === 'reject' && !window.confirm(t('web:nominations.panel.rejectConfirm', { name: g.displayName })))
      return
    void run(() =>
      postJson(`/api/orgs/${props.orgId}/events/${props.eventId}/nominations`, {
        action,
        categoryId: g.categoryId,
        nameKey: g.nameKey,
        name: names[keyOf(g)] ?? g.displayName,
      })
    )
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <Badge color={props.open ? 'green' : 'zinc'}>
          {props.open ? t('web:nominations.panel.open') : t('web:nominations.panel.closed')}
        </Badge>
        {props.canManage && props.open && (
          <button type="button" disabled={busy} onClick={() => void toggle(false)} className={btnSecondary}>
            {t('web:nominations.panel.close')}
          </button>
        )}
        {props.canManage && !props.open && props.canOpen && (
          <button type="button" disabled={busy} onClick={() => void toggle(true)} className={btnPrimary}>
            {t('web:nominations.panel.openAction')}
          </button>
        )}
      </div>
      <p className="text-xs text-neutral-500 dark:text-neutral-400">
        {props.canOpen ? t('web:nominations.panel.helper') : t('web:nominations.panel.afterStart')}
      </p>
      {error && <p className="text-sm text-red-600">{error}</p>}

      {pending.length === 0 ? (
        <p className="text-sm text-neutral-500 dark:text-neutral-400">{t('web:nominations.panel.empty')}</p>
      ) : (
        <ul className="space-y-3">
          {pending.map((g) => (
            <li key={keyOf(g)} className="space-y-3 surface p-4">
              <div className="flex flex-wrap items-center gap-2">
                <p className="font-medium text-neutral-900 dark:text-white">{g.displayName}</p>
                <span className="text-xs text-neutral-500">{categoryName.get(g.categoryId) ?? ''}</span>
                <Badge color="blue">{t('web:nominations.panel.count', { count: g.count })}</Badge>
                {existing.has(keyOf(g)) && <Badge color="amber">{t('web:nominations.panel.possibleDuplicate')}</Badge>}
              </div>
              <details>
                <summary className="cursor-pointer text-xs font-medium text-primary-600 dark:text-primary-400">
                  {t('web:nominations.panel.reasons')}
                </summary>
                <ul className="mt-2 space-y-2 text-sm">
                  {g.nominations.map((n) => (
                    <li key={n.$id} className="text-neutral-700 dark:text-neutral-300">
                      “{n.reason}”
                      <span className="block text-xs text-neutral-500">
                        {n.nominatorName ?? ''} {n.nominatorPhone ?? ''} ·{' '}
                        {new Date(n.$createdAt).toLocaleString('en-GB', { timeZone: 'Africa/Accra' })}
                      </span>
                    </li>
                  ))}
                </ul>
              </details>
              {props.canManage && (
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    value={names[keyOf(g)] ?? g.displayName}
                    onChange={(e) => setNames({ ...names, [keyOf(g)]: e.target.value })}
                    maxLength={120}
                    aria-label={t('web:nominations.panel.nameAs')}
                    className={`${inputClass} max-w-xs`}
                  />
                  <button type="button" disabled={busy} onClick={() => decide(g, 'approve')} className={btnPrimary}>
                    {t('web:nominations.panel.approve')}
                  </button>
                  <button type="button" disabled={busy} onClick={() => decide(g, 'reject')} className={btnSecondary}>
                    {t('web:nominations.panel.reject')}
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {props.canManage && pending.length > 0 && (
        <p className="text-xs text-neutral-500 dark:text-neutral-400">{t('web:nominations.panel.afterApprove')}</p>
      )}

      {decided.length > 0 && (
        <details>
          <summary className="cursor-pointer text-sm font-medium text-primary-600 dark:text-primary-400">
            {t('web:nominations.panel.decided', { count: decided.length })}
          </summary>
          <ul className="mt-2 space-y-1 text-sm text-neutral-600 dark:text-neutral-300">
            {decided.map((g) => (
              <li key={`${keyOf(g)}:${g.status}`}>
                {g.displayName} · {categoryName.get(g.categoryId) ?? ''} ·{' '}
                {t('web:nominations.panel.count', { count: g.count })} ·{' '}
                {g.status === 'approved'
                  ? t('web:nominations.panel.approvedAs', {
                      name: (g.nomineeId && props.nomineeNames[g.nomineeId]) || g.displayName,
                    })
                  : t('web:nominations.panel.rejected')}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  )
}
