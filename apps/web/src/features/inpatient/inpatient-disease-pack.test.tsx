// @vitest-environment jsdom
import type { DiseasePackRuntimeEntry } from '@clinmesh/contracts/disease-pack'
import type { SessionContext } from '@clinmesh/contracts/his'
import { inpatientAdmissionSchema, inpatientCatalogSchema } from '@clinmesh/contracts/inpatient'
import { inpatientFullCatalogSchema, inpatientFullClinicalSchema } from '@clinmesh/contracts/inpatient-clinical'
import { inpatientMonitoringBundleSchema } from '@clinmesh/contracts/inpatient-monitoring'
import { inpatientInvestigationsSchema } from '@clinmesh/contracts/inpatient-investigations'
import { inpatientSurgerySchema } from '@clinmesh/contracts/inpatient-surgery'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { inpatientScopeKey } from '../../shell/inpatient-scope.ts'
import { useInpatientWriteIntent } from '../../shell/inpatient-write-intent.ts'
import { diseasePackKeys } from '../cds/index.ts'
import { InpatientPatientWorkspace } from './inpatient-patient-workspace.tsx'
import { InpatientWorkspace } from './inpatient-workspace.tsx'

const at = '2026-08-24T09:00:00+08:00'
let seq = 0

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  sessionStorage.clear()
})

function makePack(packId: string, titleZh: string, patch: Partial<DiseasePackRuntimeEntry> = {}): DiseasePackRuntimeEntry {
  return {
    activationReason: 'trigger-matched',
    activationStatus: 'active',
    allowedTools: [],
    currentStageId: 'stage-1',
    forbiddenActions: [],
    localizations: {},
    manualOverride: null,
    manualOverrideVersion: 0,
    matchedInapplicableIds: [],
    matchedInapplicables: [],
    matchedTriggerIds: ['t-1'],
    matchedTriggers: [{ basedOnFactVersions: [], descriptionZh: `${titleZh}命中条件`, id: 't-1' }],
    packId,
    packType: 'full',
    readinessTasks: [],
    recognitionCard: null,
    specialty: 'cardiology',
    stages: [{ active: true, id: 'stage-1', matchedFactIds: [], order: 0, orderSetIds: [], questionnaireItemCodes: [], taskIds: [], titleZh: '住院管理阶段', topicIds: [] }],
    status: 'active',
    titleEn: titleZh,
    titleZh,
    version: '1',
    ...patch,
  }
}

function mountInpatientPatient(options: {
  recordStatus?: 'open' | 'reviewed' | 'archived'
  roleCode: 'inpatient-doctor' | 'ward-nurse' | 'medical-records' | 'cashier'
  status?: 'registered' | 'admitted' | 'discharge-pending' | 'departed' | 'cleared'
}) {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const session: SessionContext = {
    actor: {
      actorId: `actor-${options.roleCode}`,
      epoch: `epoch-${++seq}`,
      practitionerRoleId: `role-${options.roleCode}`,
      roleCode: options.roleCode,
      scenarioRunId: 'run-1',
      workspaceId: 'ws-1',
    },
    availableRoles: [],
    user: { email: 'demo@example.test', id: 'user-1', name: '合成医护' },
  }
  const admission = inpatientAdmissionSchema.parse({
    admissionRoute: 'direct',
    admittedAt: options.status === 'registered' ? undefined : at,
    bedId: options.status === 'registered' ? undefined : 'bed-1',
    chargesFen: 0,
    depositFen: 200000,
    financialStatus: 'open',
    id: 'adm-1',
    inpatientNumber: 'ZY-1001',
    organizationId: 'org-1',
    outstandingFen: 0,
    patientId: 'pat-1',
    patientName: '合成住院患者',
    recordStatus: options.recordStatus ?? 'open',
    registeredAt: at,
    status: options.status ?? 'admitted',
    versionId: '1',
    wardId: 'ward-1',
  })
  const catalog = inpatientCatalogSchema.parse({
    beds: [{ dailyPriceFen: 1000, id: 'bed-1', name: '1床', roomId: 'room-1', wardId: 'ward-1' }],
    wards: [{ id: 'ward-1', name: '合成病区', organizationId: 'org-1' }],
  })
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false, staleTime: Infinity } } })
  const scope = inpatientScopeKey(session)
  const scenario = { clinicalReview: null, epoch: session.actor.epoch, initialStateHash: 's', kind: 'golden', scenarioId: 's', scenarioRunId: 'run-1', seed: 1, status: 'active', virtualTime: at, workspaceId: 'ws-1' }
  const identity = { birthDate: '1970-01-01', gender: 'male', id: 'pat-1', resourceType: 'Patient' }
  const clinical = inpatientFullClinicalSchema.parse({ admissionId: 'adm-1', charges: [], chargesFen: 0, diagnosis: { entries: [], revision: 0 }, dispenses: [], encounterVersion: '1', executions: [], orders: [] })
  const monitoring = inpatientMonitoringBundleSchema.parse({
    admissionId: 'adm-1', businessDays: ['2026-10-01'], clinicalEvents: [], dailyCareEntries: [], dailyFluidBalances: [],
    encounterId: 'adm-1', encounterVersion: '1', fluidEntries: [], glucoseReadings: [], readOnly: false,
    summary: {
      currentActivityLevel: null, currentDietStatus: null, currentNursingLevel: null, currentPunctureSite: null, currentSkinStatus: null,
      latestCareEntry: null, latestGlucose: null, latestMews: null, latestVital: null, todayBusinessDay: '2026-10-01', todayFluidBalance: null,
      todayGlucoseAbnormalCount: 0, todayGlucoseMaxMmolL: null, todayGlucoseMinMmolL: null, unacknowledgedEscalationCount: 0, watchFlags: [],
    },
    vitalSignsHistory: [], vitalSignsRevision: 0,
  })
  const investigations = inpatientInvestigationsSchema.parse({ admissionId: 'adm-1', imagingRequests: [], laboratoryRequests: [], sent: [] })
  const surgery = inpatientSurgerySchema.parse({ admissionId: 'adm-1', encounterVersion: '1', executions: [], requests: [], virtualTime: at })
  const clinicalCatalog = inpatientFullCatalogSchema.parse({ diagnoses: [], medications: [], services: [] })
  client.setQueryData(['scenario', 'virtual-time'], scenario)
  client.setQueryData([...scope, 'clinical-catalog'], clinicalCatalog)
  client.setQueryData([...scope, 'pat-1', 'patient-identity'], identity)
  client.setQueryData([...scope, 'adm-1', 'clinical'], clinical)
  client.setQueryData([...scope, 'adm-1', 'monitoring'], monitoring)
  client.setQueryData([...scope, 'adm-1', 'investigations'], investigations)
  client.setQueryData([...scope, 'adm-1', 'surgeries'], surgery)

  const packs = [
    makePack('pack-a', '住院冠脉包'),
    makePack('pack-b', '住院备选包', { activationReason: 'not-triggered', activationStatus: 'inactive', matchedTriggerIds: [], matchedTriggers: [] }),
  ]
  const fetchedUrls: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    fetchedUrls.push(`${init?.method ?? 'GET'} ${url}`)
    if (url.endsWith('/disease-packs')) {
      return Response.json({ evaluatedAt: at, packs, subjectId: 'adm-1', subjectKind: 'inpatient' })
    }
    if (url.includes('/clinical-prompts')) {
      return Response.json({ blockedAuditCount: 0, cards: [], evaluatedAt: at, historicalReplay: null, llmInvocationCount: 0, sideBySideGroups: [], subjectId: 'adm-1', subjectKind: 'inpatient' })
    }
    if (url.endsWith('/drg/simulation')) {
      return Response.json({ error: { code: 'DRG_RULES_NOT_CONFIGURED', message: '未配置' } }, { status: 409 })
    }
    if (url.endsWith('/payments')) {
      return Response.json({ admissionId: 'adm-1', chargesFen: 0, depositFen: 200000, deposits: [], pendingCount: 0, remainingFen: -200000 })
    }
    if (url.endsWith('/record')) {
      return Response.json({ admissionId: 'adm-1', encounterVersion: '1', recordStatus: admission.recordStatus, revision: null, summary: null })
    }
    if (url.endsWith('/clinical')) return Response.json(clinical)
    if (url.endsWith('/monitoring')) return Response.json(monitoring)
    if (url.endsWith('/investigations')) return Response.json(investigations)
    if (url.endsWith('/surgeries')) return Response.json(surgery)
    if (url.endsWith('/scenario-runs/current')) return Response.json(scenario)
    if (url.endsWith('/Patient/pat-1')) return Response.json(identity)
    if (url.endsWith('/clinical-catalog')) return Response.json(clinicalCatalog)
    return Response.json({})
  }))

  function Wrapper() {
    const write = useInpatientWriteIntent(session, async () => undefined)
    return (
      <InpatientPatientWorkspace
        admission={admission}
        admissions={[admission]}
        allowTransfers={false}
        catalog={catalog}
        locale="zh-CN"
        session={session}
        write={write}
      />
    )
  }
  render(<QueryClientProvider client={client}><Wrapper /></QueryClientProvider>)
  return { client, fetchedUrls, scope, session }
}

describe('Inpatient DiseasePackPopover mounting, permissions & cache sync', () => {
  it('mounts writable DiseasePackPopover in inpatient header alerts for admitted inpatient-doctor and refetches on stage change', async () => {
    const { fetchedUrls } = mountInpatientPatient({ roleCode: 'inpatient-doctor', status: 'admitted' })
    const user = userEvent.setup()
    const trigger = await screen.findByRole('button', { name: /专病包 1/ })
    expect(trigger.closest('.clinmesh-inpatient-head-alerts')).not.toBeNull()

    await user.click(trigger)
    const dialog = screen.getByRole('dialog', { name: '专病包' })
    expect(within(dialog).getByText('住院冠脉包')).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: '关闭' })).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: /手动启用其他专病包/ })).toBeTruthy()
    await user.keyboard('{Escape}')

    const readsBefore = fetchedUrls.filter(entry => entry === 'GET /api/his/v1/inpatient/admissions/adm-1/disease-packs').length
    const tab = screen.queryByRole('tab', { name: /检查检验/ })
    if (tab !== null) {
      await user.click(tab)
    } else {
      await user.click(screen.getByRole('button', { name: '更多' }))
      await user.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: /^检查检验/ }))
    }
    await waitFor(() => {
      const readsAfter = fetchedUrls.filter(entry => entry === 'GET /api/his/v1/inpatient/admissions/adm-1/disease-packs').length
      expect(readsAfter).toBeGreaterThan(readsBefore)
    })
  })

  it.each([
    { label: '待入科住院医生', recordStatus: 'open' as const, roleCode: 'inpatient-doctor' as const, status: 'registered' as const },
    { label: '待出院住院医生', recordStatus: 'open' as const, roleCode: 'inpatient-doctor' as const, status: 'discharge-pending' as const },
    { label: '已出院住院医生', recordStatus: 'open' as const, roleCode: 'inpatient-doctor' as const, status: 'departed' as const },
    { label: '已归档住院医生', recordStatus: 'archived' as const, roleCode: 'inpatient-doctor' as const, status: 'cleared' as const },
    { label: '在院病区护士', recordStatus: 'open' as const, roleCode: 'ward-nurse' as const, status: 'admitted' as const },
    { label: '病案人员', recordStatus: 'open' as const, roleCode: 'medical-records' as const, status: 'departed' as const },
  ])('renders read-only DiseasePackPopover for $label', async ({ recordStatus, roleCode, status }) => {
    mountInpatientPatient({ recordStatus, roleCode, status })
    const user = userEvent.setup()
    const trigger = await screen.findByRole('button', { name: /专病包 1/ })
    await user.click(trigger)
    const dialog = screen.getByRole('dialog', { name: '专病包' })
    expect(within(dialog).getByText('住院冠脉包')).toBeTruthy()
    expect(within(dialog).queryByRole('button', { name: '关闭' })).toBeNull()
    expect(within(dialog).queryByRole('button', { name: /手动启用/ })).toBeNull()
  })

  it('does not mount DiseasePackPopover or request disease-packs for cashier', async () => {
    const { fetchedUrls } = mountInpatientPatient({ roleCode: 'cashier', status: 'admitted' })
    await waitFor(() => expect(screen.getByRole('region', { name: '当前住院患者' })).toBeTruthy())
    expect(screen.queryByRole('button', { name: /专病包/ })).toBeNull()
    expect(fetchedUrls.some(entry => entry.includes('/disease-packs'))).toBe(false)
  })

  it('InpatientWorkspace refresh button invalidates inpatient disease-pack cache', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    const session: SessionContext = {
      actor: { actorId: 'doc-1', epoch: `epoch-${++seq}`, practitionerRoleId: 'role-doc', roleCode: 'inpatient-doctor', scenarioRunId: 'run-1', workspaceId: 'ws-1' },
      availableRoles: [],
      user: { email: 'doc@example.test', id: 'u-1', name: '住院医生' },
    }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const scope = inpatientScopeKey(session)
    const inpatientTarget = { admissionId: 'adm-1', kind: 'inpatient' } as const
    const outpatientTarget = { caseId: 'case-1', kind: 'outpatient' } as const
    client.setQueryData(diseasePackKeys.packs(scope, inpatientTarget), { evaluatedAt: at, packs: [], subjectId: 'adm-1', subjectKind: 'inpatient' })
    client.setQueryData(diseasePackKeys.packs('op-scope', outpatientTarget), { evaluatedAt: at, packs: [], subjectId: 'case-1', subjectKind: 'outpatient' })
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/inpatient/catalog')) return Response.json({ beds: [], wards: [{ id: 'ward-1', name: '合成病区', organizationId: 'org-1' }] })
      if (url.endsWith('/inpatient/transfer-catalog')) return Response.json({ beds: [], wards: [{ id: 'ward-1', name: '合成病区', organizationId: 'org-1' }] })
      if (url.endsWith('/inpatient/admissions')) return Response.json({ items: [] })
      if (url.endsWith('/scenario-runs/current')) return Response.json({ clinicalReview: null, epoch: session.actor.epoch, initialStateHash: 's', kind: 'golden', scenarioId: 's', scenarioRunId: 'run-1', seed: 1, status: 'active', virtualTime: at, workspaceId: 'ws-1' })
      return Response.json({})
    }))

    render(<QueryClientProvider client={client}><InpatientWorkspace locale="zh-CN" session={session} /></QueryClientProvider>)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '刷新' }))
    expect(client.getQueryState(diseasePackKeys.packs(scope, inpatientTarget))?.isInvalidated).toBe(true)
    expect(client.getQueryState(diseasePackKeys.packs('op-scope', outpatientTarget))?.isInvalidated).toBe(false)
  })
})
