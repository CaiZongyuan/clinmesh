import { canonicalJsonStringify, type ReadClinicalChangesetResponse } from '@clinmesh/contracts/clinical-proposal'
import type { SessionContext } from '@clinmesh/contracts/his'
import type { InpatientAdmission } from '@clinmesh/contracts/inpatient'
import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import { ApiClientError, getSession } from '../../shell/api-client.ts'
import { inpatientIntentBinding, inpatientLogoutRevision } from '../../shell/inpatient-intent-storage.ts'
import { isInpatientCommandRejection } from '../../shell/inpatient-write-intent.ts'
import { trackReceiptRecovery } from '../../shell/receipt-recovery.ts'
import { clinicalProposalQueryKeys, readSignReceipt, signClinicalChangeset } from './api.ts'

const attemptSchema = z.object({ key: z.uuid(), digest: z.string().regex(/^[a-f0-9]{64}$/) }).strict()

function parseAttempt(raw: string) {
  return z.uuid().safeParse(raw).success ? { key: raw, digest: null } : attemptSchema.parse(JSON.parse(raw))
}

async function commandDigest(input: Parameters<typeof signClinicalChangeset>[0]) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJsonStringify(input)))
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
}

function owner(session: SessionContext) {
  return JSON.stringify(inpatientIntentBinding(session))
}

export function useInpatientSignReceipt(session: SessionContext, admission: InpatientAdmission) {
  const [confirmationRevision, setConfirmationRevision] = useState(0)
  const client = useQueryClient()
  const binding = owner(session)
  const scope = `clinmesh.inpatient-sign:v1:${JSON.stringify([binding, admission.patientId, admission.id])}`
  const [revision] = useState(inpatientLogoutRevision)
  const canSign = admission.careTeamAccess?.canWrite !== false && !admission.careTeamAccess?.handoffReadonly
  const authorized = useRef(false)
  const [status, setStatus] = useState<'idle' | 'checking' | 'pending' | 'missing'>(() => {
    try { return sessionStorage.getItem(scope) === null ? 'idle' : 'checking' }
    catch { return 'pending' }
  })
  const assertCurrent = useCallback(async (raw: string) => {
    if (!authorized.current || revision !== inpatientLogoutRevision()) throw new Error('签批上下文已变更')
    const current = await getSession()
    if (!authorized.current || revision !== inpatientLogoutRevision() || owner(current) !== binding || sessionStorage.getItem(scope) !== raw) {
      throw new Error('签批上下文已变更')
    }
  }, [binding, revision, scope])
  const lookup = useCallback(async (raw: string, active: () => boolean) => {
    const { key } = parseAttempt(raw)
    const finishRecovery = trackReceiptRecovery(binding)
    try {
      await assertCurrent(raw)
      if (!active()) return null
      const result = await readSignReceipt({ subjectKind: 'inpatient', subjectId: admission.id }, key).catch(error => {
        if (error instanceof ApiClientError && error.status === 404 && error.code === 'COMMAND_RECEIPT_NOT_FOUND') return 'missing' as const
        throw error
      })
      if (!result || !active() || (result !== 'missing' && result.data.changeset.patientId !== admission.patientId)) return null
      await assertCurrent(raw)
      if (!active()) return null
      if (result !== 'missing') {
        sessionStorage.removeItem(scope)
        // 重取失败也不能重新开放已签批的旧组。迟到回执只推进原变更的旧修订。
        const next = result.data.changeset
        client.setQueryData<ReadClinicalChangesetResponse>(clinicalProposalQueryKeys.changeset('inpatient', admission.id), cached => {
          const current = cached?.changeset
          if (!cached || !current || current.patientId !== next.patientId || current.subjectKind !== next.subjectKind
            || current.subjectId !== next.subjectId || current.changesetId !== next.changesetId || current.rev >= next.rev) return undefined
          return { ...cached, changeset: next }
        })
      }
      return result
    } finally { finishRecovery() }
  }, [assertCurrent, admission.id, admission.patientId, binding, client, scope])

  useEffect(() => {
    authorized.current = canSign
    return () => { authorized.current = false }
  }, [canSign])

  useEffect(() => {
    if (!canSign || status !== 'checking') return
    let active = true
    async function restore() {
      const raw = sessionStorage.getItem(scope)
      if (raw === null) { setStatus('idle'); return }
      const result = await lookup(raw, () => active)
      if (!active) return
      if (!result) { setStatus('pending'); return }
      if (result === 'missing') { setStatus('missing'); return }
      await Promise.all([
        client.invalidateQueries({ queryKey: clinicalProposalQueryKeys.changeset('inpatient', admission.id) }),
        client.invalidateQueries({ queryKey: clinicalProposalQueryKeys.subjectActionProposals('patient', admission.patientId) }),
        client.invalidateQueries({ queryKey: ['inpatient'] }),
      ])
      if (active) setStatus('idle')
    }
    void restore().catch(() => { if (active) setStatus('pending') })
    return () => { active = false }
  }, [canSign, status, scope, lookup, admission.id, admission.patientId, client])

  const submitSign: typeof signClinicalChangeset = async (input, newKey) => {
    const previous = sessionStorage.getItem(scope)
    const digest = await commandDigest(input)
    let key = newKey
    if (previous !== null) {
      if (status !== 'missing') throw new Error('签批结果尚未确认')
      const result = await lookup(previous, () => authorized.current).catch(() => null)
      if (!result) { setStatus('pending'); throw new Error('签批结果尚未确认') }
      const original = parseAttempt(previous)
      if (result !== 'missing') {
        setStatus('idle')
        if (original.digest !== digest) throw new Error('原签批已完成，请重新核对当前变更')
        return result
      }
      if (original.digest === digest) key = original.key
    }
    if (!authorized.current || revision !== inpatientLogoutRevision() || sessionStorage.getItem(scope) !== previous) throw new Error('签批上下文不可用')
    const raw = JSON.stringify({ key, digest })
    sessionStorage.setItem(scope, raw)
    let missing = false
    let recovered = false
    try {
      const response = await signClinicalChangeset(input, key, async () => {
        const result = await lookup(raw, () => authorized.current)
        if (result === 'missing') { missing = true; return null }
        recovered = result !== null
        return result
      })
      if (!recovered) {
        if (!authorized.current || revision !== inpatientLogoutRevision() || sessionStorage.getItem(scope) !== raw
          || response.data.changeset.subjectKind !== 'inpatient' || response.data.changeset.patientId !== admission.patientId
          || response.data.changeset.subjectId !== admission.id) throw new Error('签批上下文已变更')
        sessionStorage.removeItem(scope)
      }
      setStatus('idle')
      return response
    } catch (error) {
      if (isInpatientCommandRejection(error) && sessionStorage.getItem(scope) === raw) {
        sessionStorage.removeItem(scope)
        setStatus('idle')
      } else {
        if (missing) setConfirmationRevision(current => current + 1)
        setStatus(missing ? 'missing' : 'pending')
      }
      throw error
    }
  }
  return { submitSign, status, confirmationRevision, retry: () => setStatus('checking') }
}
