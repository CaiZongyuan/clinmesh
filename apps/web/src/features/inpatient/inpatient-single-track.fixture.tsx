import { webcrypto } from 'node:crypto'
import { useState } from 'react'
import { cleanup, render } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { validateChangesetGroupPayload, clinicalChangesetViewSchema, editClinicalChangesetRequestSchema, previewClinicalChangesetSignRequestSchema, previewClinicalChangesetSignResponseSchema, recoverClinicalChangesetRequestSchema, signClinicalChangesetRequestSchema, signClinicalChangesetResponseSchema, type ChangesetSignPreviewIssue, type ClinicalChangesetView } from '@clinmesh/contracts/clinical-proposal'
import type { SessionContext } from '@clinmesh/contracts/his'
import { inpatientAdmissionSchema } from '@clinmesh/contracts/inpatient'
import { inpatientFullClinicalSchema, inpatientMedicationSchema, inpatientServiceSchema } from '@clinmesh/contracts/inpatient-clinical'
import { expect, vi } from 'vitest'
import { InpatientInvestigations } from '../diagnostics/index.ts'
import { InpatientPostopComposer } from './inpatient-postop-composer.tsx'
import { InpatientDischarge } from './inpatient-discharge.tsx'
import { InpatientChangesetBoundary, InpatientChangesetRecovery, InpatientChangesetSigning } from '../clinical-proposal/index.ts'
import { InpatientLegacyDraftMigration } from './inpatient-legacy-draft-migration.tsx'
import { InpatientClinical } from './inpatient-clinical.tsx'
import { InpatientActionOutlet, InpatientActionProvider } from '../../shell/inpatient-workspace-actions.tsx'
import { useInpatientWriteIntent } from '../../shell/inpatient-write-intent.ts'

export const session: SessionContext = {
  actor: { actorId: 'actor-doctor', workspaceId: 'workspace-demo', epoch: 'epoch-1', scenarioRunId: 'scenario-run-1', practitionerId: 'doctor-1', practitionerRoleId: 'role-doctor', roleCode: 'inpatient-doctor' },
  user: { id: 'user-doctor', name: '住院医生', email: 'inpatient-doctor@demo.clinmesh.local' }, availableRoles: [],
}
export const admission = inpatientAdmissionSchema.parse({ id: 'admission-1', patientId: 'patient-1', patientName: '合成患者', inpatientNumber: 'ZY-0001', admissionRoute: 'direct', wardId: 'ward-general', organizationId: 'organization-inpatient', status: 'admitted', financialStatus: 'open', recordStatus: 'open', registeredAt: '2026-08-24T01:00:00Z', depositFen: 0, chargesFen: 0, versionId: '2' })
const clinical = inpatientFullClinicalSchema.parse({ admissionId: admission.id, encounterVersion: '2', diagnosis: { revision: 0, entries: [] }, orders: [{ id: 'order-1', admissionId: admission.id, kind: 'service', duration: 'temporary', catalogItemId: 'service-1', catalogVersion: 1, display: '健康教育', doseText: '1次', doseQuantity: 1, unit: '次', frequencyCode: 'ONCE', state: 'verified', version: 3, requestVersion: '1', signedAt: '2026-08-24T01:00:00Z', signedBy: 'doctor-1', organizationId: 'organization-inpatient' }], executions: [], dispenses: [], charges: [], chargesFen: 0 })
const clients: QueryClient[] = []
export function cleanupSingleTrack() { cleanup(); clients.forEach(client => client.clear()); clients.length = 0; sessionStorage.clear(); vi.unstubAllGlobals() }

export const medication = { id: 'medication-example', display: '合成药品', version: 1, priceFen: 100, unit: '片', doses: [{ doseText: '5 mg', quantity: 1 }], doseBasis: { amount: 5, unit: 'mg' }, maxDoseQuantity: 2, frequencyCodes: ['QD' as const, 'ONCE' as const], defaultRouteCode: 'PO' as const, allowedRouteCodes: ['PO' as const], lots: [] }
const defaultAdmission = admission, defaultSession = session
export function singleTrackPreview(changeset: ClinicalChangesetView, issues: readonly ChangesetSignPreviewIssue[] = [], selectedGroupIds = changeset.groups.filter(group => group.status === 'draft').map(group => group.groupId)) {
  const groups = changeset.groups.filter(group => selectedGroupIds.includes(group.groupId))
    .sort((left, right) => left.stepNo - right.stepNo || left.createdSeq - right.createdSeq)
  expect(groups).toHaveLength(selectedGroupIds.length)
  const blocked = issues.some(issue => issue.severity === 'hard-block')
  return previewClinicalChangesetSignResponseSchema.parse({ changesetId: changeset.changesetId, subjectKind: 'inpatient', subjectId: changeset.subjectId, rev: changeset.rev, selectedGroupIds: groups.map(group => group.groupId), payloadDigest: 'a'.repeat(64), expectedVersions: { [`Encounter/${changeset.subjectId}`]: '2' }, canSign: !blocked, degraded: false, degradedMessage: null, requiresSummaryConfirmation: groups.length > 1 || issues.length > 0, unadoptedAgentDraftCount: 0, checkedAt: '2026-08-24T01:00:00Z', groups: groups.map(group => ({ groupId: group.groupId, groupKind: group.groupKind, orderAction: group.orderAction, investigationKind: null, stepNo: group.stepNo, executionBinding: 'internal-command', catalogOperationId: group.groupKind === 'inpatient-discharge' ? 'inpatient.discharge.issue' : 'inpatient.order.issue', commandOperation: group.groupKind === 'inpatient-discharge' ? 'inpatient.discharge.issue' : 'inpatient.order.issue', payloadSha256: 'b'.repeat(64), status: blocked ? 'blocked' : issues.length ? 'warning' : 'ready', issues, unadoptedAgentDraftCount: 0 })) })
}
export function singleTrackSignResult(changeset: ClinicalChangesetView) {
  const groups = changeset.groups.filter(group => group.status === 'draft')
  return signClinicalChangesetResponseSchema.parse({ requestId: 'sign-request', auditId: 'sign-audit', effects: [], warnings: [], data: { runId: 'sign-run', outcome: 'committed', changeset: { ...changeset, rev: changeset.rev + 1, groups: changeset.groups.map(group => group.status === 'draft' ? { ...group, status: 'committed' } : group) }, groups: groups.map(group => ({ groupId: group.groupId, groupKind: group.groupKind, investigationKind: group.investigationKind, orderAction: group.orderAction, stepNo: group.stepNo, status: 'committed', executionBinding: 'internal-command', catalogOperationId: group.groupKind === 'inpatient-discharge' ? 'inpatient.discharge.issue' : 'inpatient.order.issue', commandOperation: group.groupKind === 'inpatient-discharge' ? 'inpatient.discharge.issue' : 'inpatient.order.issue', executionIdempotencyKey: `sign-${group.groupId}`, frozenPayloadSha256: 'b'.repeat(64), receipt: {}, error: null })) } })
}

export function mountSingleTrack(page: 'orders' | 'discharge' | 'investigations' | 'postop' = 'orders', options: {
  admission?: typeof admission; session?: SessionContext; changeset?: ClinicalChangesetView | null; diagnosed?: boolean; medicationCatalog?: boolean
  surgeries?: React.ComponentProps<typeof InpatientPostopComposer>['surgeries']; initialSurgeryExecutionId?: string; orderSetBundle?: unknown
  activity?: React.ComponentProps<typeof InpatientDischarge>['activity']; onOpenStage?: React.ComponentProps<typeof InpatientDischarge>['onOpenStage']
  catalogItems?: unknown[]; medicationsCatalog?: unknown[]; servicesCatalog?: unknown[]; onRequest?: (path: string, init?: RequestInit) => Response | undefined | Promise<Response | undefined>
} = {}) {
  vi.stubGlobal('crypto', webcrypto)
  const admission = options.admission ?? defaultAdmission, session = options.session ?? defaultSession
  let currentSurgeries = options.surgeries
  const medications = inpatientMedicationSchema.array().parse(options.medicationsCatalog ?? (options.medicationCatalog ? [medication] : []))
  const services = inpatientServiceSchema.array().parse(options.servicesCatalog ?? [{ id: 'service-2', display: '饮食指导', version: 1, priceFen: 100, unit: '次' }])
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } }); clients.push(client)
  let changeset: ClinicalChangesetView | null = options.changeset ?? null
  const posts: string[] = [], recoveries: unknown[] = [], requests: { path: string; init: RequestInit | undefined }[] = []
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    requests.push({ path, init })
    const intercepted = await options.onRequest?.(path, init)
    if (intercepted && !path.endsWith('/clinical-changesets/actions/preview-sign')) return intercepted
    if (path === '/api/auth/context') return Response.json(session)
    if (path === '/api/auth/sign-out') return Response.json({})
    if (path.includes('/clinical-changesets?')) return Response.json({ subjectKind: 'inpatient', subjectId: admission.id, changeset })
    if (path.includes('/agent-actions/proposals?')) return Response.json({ items: [], total: 0, limit: 100, offset: 0 })
    if (path.endsWith('/clinical-changesets/actions/recover')) {
      const { input } = recoverClinicalChangesetRequestSchema.parse(JSON.parse(String(init?.body)))
      recoveries.push(input)
      return Response.json({ error: { code: 'CHANGESET_GROUP_STATE_CONFLICT', message: '请重新核对当前医嘱' } }, { status: 409 })
    }
    if (path.endsWith('/clinical-changesets/actions/preview-sign')) {
      const { input } = previewClinicalChangesetSignRequestSchema.parse(JSON.parse(String(init?.body)))
      if (!changeset) throw new Error('Missing changeset')
      if (intercepted && !intercepted.ok) return intercepted
      const preview = intercepted ? previewClinicalChangesetSignResponseSchema.parse(await intercepted.json())
        : singleTrackPreview(changeset, [], input.selectedGroupIds)
      changeset = { ...changeset, lastPreview: preview, lastPreviewRev: preview.rev, lastPreviewAt: preview.checkedAt }
      return Response.json(preview)
    }
    if (path.endsWith('/clinical-changesets/actions/sign')) {
      const { input } = signClinicalChangesetRequestSchema.parse(JSON.parse(String(init?.body)))
      expect(input.expectedVersions).toEqual({ [`Encounter/${admission.id}`]: '2' })
      posts.push(path)
      return Response.json({ error: { code: 'CHANGESET_REV_CONFLICT', message: '请重新核对当前医嘱' } }, { status: 409 })
    }
    if (path.endsWith('/clinical-changesets/actions/edit')) {
      posts.push(path)
      const { input } = editClinicalChangesetRequestSchema.parse(JSON.parse(String(init?.body)))
      expect(input.subjectKind).toBe('inpatient')
      expect(input.subjectId).toBe(admission.id)
      if (input.expectedRev !== (changeset?.rev ?? 0)) return Response.json({ error: { code: 'CHANGESET_REV_CONFLICT', message: '待签批变更已更新，请核对后重试' } }, { status: 409 })
      const now = '2026-08-24T01:00:00Z'
      let groups = [...changeset?.groups ?? []]
      for (const edit of input.edits) {
        const prior = groups.find(group => group.groupId === edit.groupId), payload = { ...prior?.payload }
        let agentDrafts = prior?.agentDrafts ?? []
        for (const op of edit.operations ?? []) {
          if (op.kind === 'set' && op.adoptedFromDraftId) agentDrafts = agentDrafts.filter(draft => draft.draftId !== op.adoptedFromDraftId)
          if (op.kind === 'set') payload[op.fieldPath.split('.')[1]!] = op.value
          if (op.kind === 'clear') delete payload[op.fieldPath.split('.')[1]!]
        }
        if (edit.groupKind !== 'inpatient-order' && edit.groupKind !== 'inpatient-discharge') throw new Error(`Unexpected inpatient group ${edit.groupKind}`)
        const validation = validateChangesetGroupPayload(edit.groupKind, payload, { orderAction: edit.orderAction, investigationKind: edit.investigationKind })
        if (!validation.success) return Response.json({ error: { code: 'CHANGESET_INVALID_FIELD_PATH', message: `医生编辑后的组载荷不符合 schema：${validation.issues.join('；')}` } }, { status: 400 })
        groups = [...groups.filter(group => group.groupId !== edit.groupId), { returnSource: edit.returnSource ?? prior?.returnSource, groupId: edit.groupId ?? crypto.randomUUID(), groupKind: edit.groupKind, orderAction: edit.orderAction ?? null, investigationKind: null, stepNo: edit.groupKind === 'inpatient-discharge' ? 6 : 5, createdSeq: prior?.createdSeq ?? groups.length + 1, status: edit.action === 'discard-group' ? 'discarded' : 'draft', payload, lockedFieldPaths: [...prior?.lockedFieldPaths ?? [], ...edit.operations?.map(op => op.fieldPath) ?? []], agentDrafts, executionBinding: null, downstreamStatus: null, downstreamSource: null, downstreamReason: null, returnResolution: null, createdAt: now, updatedAt: now }]
      }
      changeset = clinicalChangesetViewSchema.parse({ changesetId: 'changeset-1', patientId: admission.patientId, subjectKind: 'inpatient', subjectId: admission.id, rev: (changeset?.rev ?? 0) + 1, status: 'open', attentionReason: null, lastPreviewRev: null, lastPreviewAt: null, openedByActorId: session.actor.actorId, closedReason: null, createdAt: now, updatedAt: now, closedAt: null, groups })
      return Response.json({ auditId: 'audit-1', requestId: 'request-1', effects: [], warnings: [], data: { changeset, importedLegacyGroupKinds: [], adoptedEntries: [] } })
    }
    if (path.endsWith('/investigations')) return Response.json({ admissionId: admission.id, sent: [], laboratoryRequests: [], examinationRequests: [], imagingRequests: [] })
    if (path.endsWith('/investigation-catalog')) return Response.json({ items: options.catalogItems ?? [{ id: 'lab-1', kind: 'laboratory', display: '血常规', version: 2, available: true, priceFen: 100, indicationCodes: ['fever'] }] })
    if (path.endsWith('/discharge')) return Response.json({ admissionId: admission.id, events: [] })
    if (path.endsWith('/clinical')) return Response.json({ ...clinical, admissionId: admission.id, orders: clinical.orders.map(order => ({ ...order, admissionId: admission.id })), diagnosis: options.diagnosed ? { revision: 1, entries: [{ conditionId: 'condition-1', role: 'primary', admissionCondition: '1', ordinal: 1, coding: { id: 'diagnosis-1', code: 'I10', display: '高血压', system: 'https://example.test/icd', version: '1', sourceLocator: 'synthetic' } }] } : clinical.diagnosis })
    if (path.endsWith('/clinical-catalog')) return Response.json({ diagnoses: [], medications, services })
    if (path.includes('/inpatient/catalog-search?')) return Response.json({ kind: 'medication', source: 'hospital', page: 1, pageSize: 50, total: medications.length, items: medications.map(item => ({ id: item.id, display: item.display, status: 'available', missingFields: [], catalogItemId: item.id, catalogVersion: item.version, medication: item })) })
    if (path.endsWith('/surgeries')) return Response.json({ admissionId: admission.id, encounterVersion: '2', virtualTime: '2026-08-24T01:00:00Z', requests: [], executions: currentSurgeries ?? [] })
    if (path.includes('/order-set-')) return Response.json(options.orderSetBundle ?? { items: [] })
    throw new Error(`Unexpected request ${path}`)
  }))
  function Subject() {
    const [postopOpen, setPostopOpen] = useState(true)
    const write = useInpatientWriteIntent(session, async () => {})
    return <InpatientChangesetBoundary admission={admission} session={session}><InpatientActionProvider stage={page === 'postop' ? 'orders' : page}><InpatientLegacyDraftMigration admission={admission} session={session} locale="zh-CN" write={write} />{page === 'orders' ? <InpatientClinical admission={admission} session={session} locale="zh-CN" write={write} /> : page === 'investigations' ? <InpatientInvestigations admission={admission} session={session} locale="zh-CN" write={write} /> : page === 'postop' ? <InpatientPostopComposer open={postopOpen} onOpenChange={setPostopOpen} active session={session} admission={admission} surgeries={currentSurgeries ?? []} initialSurgeryExecutionId={options.initialSurgeryExecutionId} locale="zh-CN" write={write} /> : <InpatientDischarge admission={admission} session={session} locale="zh-CN" write={write} {...(options.activity ? { activity: options.activity } : {})} {...(options.onOpenStage ? { onOpenStage: options.onOpenStage } : {})} />}<InpatientChangesetRecovery session={session} locale="zh-CN" /><InpatientActionOutlet /><InpatientChangesetSigning session={session} locale="zh-CN" /></InpatientActionProvider></InpatientChangesetBoundary>
  }
  const element = () => <QueryClientProvider client={client}><Subject /></QueryClientProvider>
  const result = render(element())
  const refreshCatalog = () => client.invalidateQueries({ predicate: query => query.queryKey.includes('clinical-catalog') })
  return { ...result, refreshCatalog, refreshSurgeries: (surgeries: NonNullable<typeof options.surgeries>) => { currentSurgeries = surgeries; result.rerender(element()) }, posts, recoveries, requests, readChangeset: () => changeset, updateChangeset: async (value: ClinicalChangesetView) => { changeset = value; await client.invalidateQueries({ queryKey: ['clinical-proposal'] }) } }
}

