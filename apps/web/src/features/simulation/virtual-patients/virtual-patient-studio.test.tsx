// @vitest-environment jsdom
import type { SessionContext } from '@clinmesh/contracts/his'
import {
  VIRTUAL_PATIENT_SCHEMA_VERSION,
  virtualPatientCasePublicViewSchema,
  virtualPatientCaseSchema,
  type VirtualPatientCase,
} from '@clinmesh/contracts/virtual-patient'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { VirtualPatientStudio } from './VirtualPatientStudio.tsx'

const adminSession: SessionContext = {
  user: { id: 'admin-1', name: '系统管理员', email: 'admin@demo.clinmesh.local' },
  availableRoles: [],
  actor: {
    actorId: 'actor-admin',
    epoch: 'epoch-1',
    workspaceId: 'workspace-demo',
    scenarioRunId: 'scenario-run-1',
    roleCode: 'administrator',
    practitionerRoleId: 'pr-admin',
    practitionerId: 'prac-admin',
    organizationId: 'org-demo',
    locationId: 'loc-demo',
  },
}

const doctorSession: SessionContext = {
  ...adminSession,
  user: { id: 'doc-1', name: '门诊医生', email: 'doctor@demo.clinmesh.local' },
  actor: {
    ...adminSession.actor,
    actorId: 'actor-doctor',
    roleCode: 'outpatient-doctor',
  },
}

const activeClients: QueryClient[] = []

afterEach(() => {
  cleanup()
  activeClients.splice(0).forEach(client => client.clear())
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function buildSampleCase(overrides: Partial<VirtualPatientCase> = {}): VirtualPatientCase {
  return virtualPatientCaseSchema.parse({
    schemaVersion: VIRTUAL_PATIENT_SCHEMA_VERSION,
    id: 'vp-mimic-cardio-1',
    workspaceId: 'workspace-demo',
    title: '张建国 · 心血管内科',
    description: '来源 mimic-iv-demo-v2.2',
    nature: 'mixed',
    classification: 'synthetic',
    backbone: {
      origin: 'open-dataset',
      sourceDatasetId: 'mimic-iv-demo-v2.2',
      sourceCaseId: 'mimic-10002428',
      specialtyTags: ['心血管内科'],
      sex: 'male',
      ageYears: 64,
      birthDate: '1962-04-12',
      chiefComplaint: '活动后胸闷痛加重伴出汗2天',
      historyOfPresentIllness: '64-year-old male presenting with exertional chest tightness.',
      pastHistory: [
        { id: 'h1', date: '2019-04-10', category: 'condition', summary: '原发性高血压', code: 'I10', derivation: 'observed' },
      ],
      diagnoses: [
        {
          id: 'd1',
          code: 'I21.4',
          system: 'http://hl7.org/fhir/sid/icd-10',
          display: 'Non-ST-elevation myocardial infarction',
          localizedDisplay: '急性非ST段抬高型心肌梗死',
          status: 'active',
          isPrimary: true,
          visibleInHistory: false,
          derivation: 'observed',
        },
        {
          id: 'd2',
          code: 'I10',
          system: 'http://hl7.org/fhir/sid/icd-10',
          display: 'Essential hypertension',
          localizedDisplay: '原发性高血压',
          status: 'history',
          isPrimary: false,
          visibleInHistory: true,
          derivation: 'observed',
        },
      ],
      labs: [
        {
          id: 'l1',
          code: '89579-7',
          system: 'http://loinc.org',
          display: 'High-sensitivity troponin I',
          localizedDisplay: '高敏肌钙蛋白I',
          value: 412,
          unit: 'ng/L',
          interpretation: 'H',
          referenceRange: { low: 0, high: 34, text: '<34 ng/L' },
          visibleInHistory: false,
          derivation: 'observed',
        },
        {
          id: 'l2',
          code: '2823-3',
          system: 'http://loinc.org',
          display: 'Serum potassium',
          localizedDisplay: '血钾',
          value: 4.1,
          unit: 'mmol/L',
          interpretation: 'N',
          referenceRange: { low: 3.5, high: 5.3, text: '3.5-5.3 mmol/L' },
          visibleInHistory: false,
          derivation: 'simulated',
        },
      ],
      medications: [
        {
          id: 'm1',
          code: 'drug-amlodipine',
          system: 'urn:clinmesh:reference:drug-concept',
          display: 'Amlodipine',
          localizedDisplay: '氨氯地平',
          dosage: '5mg qd',
          active: true,
          derivation: 'observed',
        },
      ],
      procedures: [],
    },
    localization: {
      seed: 'mimic-cardio-001',
      displayName: '张建国',
      province: '北京市',
      city: '北京市',
      district: '朝阳区',
      street: '合成建国路88号院3号楼',
      postalCode: '100020',
      residentId: '99000019620412001X',
      phone: '10000001234',
      mrn: 'CM-VP-1234ABCD',
      email: 'cm-vp-1234abcd@example.test',
      insuranceDisplay: '合成医疗保障',
    },
    interactiveTruth: {
      persona: {
        chiefComplaint: '活动后胸闷痛加重伴出汗2天',
        openingStatement: '大夫您好，这两天走路就觉得胸口发闷出冷汗。',
        knownHistorySummary: '既往高血压数年，规律吃氨氯地平。',
        symptomExperience: '快走或上楼时胸骨后发紧，休息十分钟能稍缓解。',
        medicationMemory: '每天早上吃一片氨氯地平。',
        persona: {
          character: '踏实平和',
          speechStyle: '口语化短句',
          healthLiteracy: '普通市民水平',
          attitude: '配合检查',
        },
      },
      caseTruth: {
        stages: [
          {
            stage: 'initial',
            hiddenDiagnoses: [
              {
                code: 'I21.4',
                system: 'http://hl7.org/fhir/sid/icd-10',
                display: 'Non-ST-elevation myocardial infarction',
                localizedDisplay: '急性非ST段抬高型心肌梗死',
              },
            ],
            confirmedLabs: [],
            examFindings: [
              {
                examCode: 'ecg-12-lead',
                modality: 'ECG',
                summary: '常规十二导联心电图',
                conclusion: '胸前导联ST段压低0.15mV',
                abnormal: true,
              },
            ],
            expectedClinicalActions: ['尽快完善心电图及高敏肌钙蛋白动态监测'],
          },
        ],
      },
      imagingBindings: [],
      pathologyBindings: [],
      followUpMilestones: [
        { offsetHours: 24, stage: 'repeat', summary: '24小时复查肌钙蛋白趋势' },
      ],
      unconfiguredExamPolicy: 'fail-closed',
    },
    coverage: {
      score: 95,
      hasDemographics: true,
      hasPastHistory: true,
      hasLabs: true,
      hasDiagnoses: true,
      hasPersona: true,
      personaLeakFree: true,
      hasCaseTruth: true,
      hasMediaBindings: false,
      missingDimensions: ['media-bindings'],
      readiness: 'ready',
    },
    personaLeakCheck: {
      leaks: false,
      matchedTerms: [],
    },
    version: 1,
    createdBy: 'actor-admin',
    updatedBy: 'actor-admin',
    createdAt: '2026-12-06T08:00:00.000Z',
    updatedAt: '2026-12-06T08:00:00.000Z',
    ...overrides,
  })
}

interface MockApiOptions {
  readonly role?: 'administrator' | 'outpatient-doctor'
  readonly failDelete?: boolean
  readonly failNextPut?: boolean
  readonly onOpenClassicPreparation?: () => void
}

function setupMockApi(initialCases: VirtualPatientCase[], options: MockApiOptions = {}) {
  const role = options.role ?? 'administrator'
  const store = [...initialCases]
  const calls: Array<{ method: string; path: string; body?: unknown }> = []
  let shouldFailPut = options.failNextPut === true

  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })

  vi.stubGlobal('fetch', vi.fn(async (rawUrl: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(rawUrl), 'http://localhost')
    const method = init?.method ?? 'GET'
    const parsedBody = typeof init?.body === 'string' && init.body.length > 0
      ? (JSON.parse(init.body) as Record<string, unknown>)
      : undefined
    calls.push({ method, path: `${url.pathname}${url.search}`, ...(parsedBody !== undefined ? { body: parsedBody } : {}) })

    if (url.pathname === '/api/sim/v1/virtual-patients' && method === 'GET') {
      const origin = url.searchParams.get('origin')
      const minCov = url.searchParams.get('minCoverage')
      const maxCov = url.searchParams.get('maxCoverage')
      const q = (url.searchParams.get('q') ?? '').toLowerCase()
      const filtered = store.filter((item) => {
        if (origin !== null && item.backbone.origin !== origin) return false
        if (minCov !== null && item.coverage.score < Number(minCov)) return false
        if (maxCov !== null && item.coverage.score > Number(maxCov)) return false
        if (q.length > 0 && !`${item.title} ${item.localization.displayName}`.toLowerCase().includes(q)) return false
        return true
      })
      return Response.json({
        items: filtered.map(item => ({
          id: item.id,
          workspaceId: item.workspaceId,
          title: item.title,
          origin: item.backbone.origin,
          nature: item.nature,
          classification: item.classification,
          specialtyTags: item.backbone.specialtyTags,
          displayName: item.localization.displayName,
          sex: item.backbone.sex,
          ageYears: item.backbone.ageYears,
          mrn: item.localization.mrn,
          chiefComplaint: item.backbone.chiefComplaint,
          coverageScore: item.coverage.score,
          readiness: item.coverage.readiness,
          personaLeaks: item.personaLeakCheck.leaks,
          unconfiguredExamPolicy: item.interactiveTruth.unconfiguredExamPolicy,
          ...(item.materializedCaseId !== undefined ? { materializedCaseId: item.materializedCaseId } : {}),
          ...(item.materializedProfileId !== undefined ? { materializedProfileId: item.materializedProfileId } : {}),
          version: item.version,
          updatedAt: item.updatedAt,
        })),
        total: filtered.length,
      })
    }

    if (url.pathname === '/api/sim/v1/virtual-patients/localize-preview' && method === 'POST') {
      const seed = typeof parsedBody?.seed === 'string' ? parsedBody.seed : 'seed'
      return Response.json({
        seed,
        displayName: '李明轩',
        province: '上海市',
        city: '上海市',
        district: '浦东新区',
        street: '合成世纪大道120号院6号楼',
        postalCode: '200120',
        residentId: '990000196204120131',
        phone: '10000008899',
        mrn: 'CM-VP-9988CAFE',
        email: 'cm-vp-9988cafe@example.test',
        insuranceDisplay: '合成医疗保障',
      })
    }

    if (url.pathname === '/api/sim/v1/virtual-patients/draft-assist' && method === 'POST') {
      const originVal = parsedBody?.origin === 'deidentified-real' ? 'deidentified-real' : 'open-dataset'
      const attestation = typeof parsedBody?.deidentificationAttestationRef === 'string'
        ? parsedBody.deidentificationAttestationRef
        : undefined
      const sample = buildSampleCase({
        id: 'vp-draft-preview',
        title: '王秀英 · 肾内科',
        backbone: {
          ...buildSampleCase().backbone,
          origin: originVal,
          ...(attestation !== undefined ? { deidentificationAttestationRef: attestation } : {}),
        },
        localization: {
          seed: 'draft-seed-99',
          displayName: '王秀英',
          province: '浙江省',
          city: '杭州市',
          district: '西湖区',
          street: '合成文三路52号院2号楼',
          postalCode: '310012',
          residentId: '990000195807100024',
          phone: '10000005566',
          mrn: 'CM-VP-5566BEEF',
          email: 'cm-vp-5566beef@example.test',
          insuranceDisplay: '合成医疗保障',
        },
      })
      return Response.json({
        title: sample.title,
        description: '由 Data Agent 自动起草',
        nature: sample.nature,
        classification: 'synthetic',
        backbone: sample.backbone,
        localization: sample.localization,
        interactiveTruth: sample.interactiveTruth,
        coverage: sample.coverage,
        personaLeakCheck: { leaks: false, matchedTerms: [] },
        suggestedSimulatedAdditions: ['补全基础检验：血钾 (4.1 mmol/L) [simulated]'],
      })
    }

    if (url.pathname === '/api/sim/v1/virtual-patients' && method === 'POST') {
      const created = buildSampleCase({
        id: `vp-created-${store.length + 1}`,
        title: typeof parsedBody?.title === 'string' ? parsedBody.title : '新虚拟患者',
        backbone: parsedBody?.backbone as VirtualPatientCase['backbone'],
        localization: parsedBody?.localization as VirtualPatientCase['localization'],
        interactiveTruth: parsedBody?.interactiveTruth as VirtualPatientCase['interactiveTruth'],
      })
      store.unshift(created)
      return Response.json(created, { status: 201 })
    }

    const validateMatch = url.pathname.match(/^\/api\/sim\/v1\/virtual-patients\/([^/]+)\/validate-persona$/)
    if (validateMatch !== null && method === 'POST') {
      const persona = parsedBody?.persona as { openingStatement?: string } | undefined
      const leaks = (persona?.openingStatement ?? '').includes('心肌梗死')
      return Response.json({
        leaks,
        matchedTerms: leaks ? ['急性非ST段抬高型心肌梗死'] : [],
      })
    }

    const matMatch = url.pathname.match(/^\/api\/sim\/v1\/virtual-patients\/([^/]+)\/materialize$/)
    if (matMatch !== null && method === 'POST') {
      const idx = store.findIndex(item => item.id === matMatch[1])
      if (idx === -1) {
        return Response.json({ error: { code: 'VIRTUAL_PATIENT_NOT_FOUND', message: 'Not found' } }, { status: 404 })
      }
      const nextVersion = store[idx]!.version + 1
      store[idx] = {
        ...store[idx]!,
        version: nextVersion,
        materializedCaseId: 'synthetic-case-vp-001',
        materializedProfileId: 'synthetic-profile-vp-001',
      }
      return Response.json({
        virtualPatientId: store[idx]!.id,
        virtualPatientVersion: nextVersion,
        profileId: 'synthetic-profile-vp-001',
        caseId: 'synthetic-case-vp-001',
        caseRevision: 2,
        activeBriefRevision: 1,
        status: 'brief-ready',
        caseType: 'follow-up',
        visibleHistoryCount: 2,
        nature: store[idx]!.nature,
        classification: 'synthetic',
        unconfiguredExamPolicy: store[idx]!.interactiveTruth.unconfiguredExamPolicy,
        materializedEpoch: 'epoch-1',
      })
    }

    const exportRecordMatch = url.pathname.match(/^\/api\/sim\/v1\/virtual-patients\/([^/]+)\/export-patient-record$/)
    if (exportRecordMatch !== null && method === 'POST') {
      const found = store.find(item => item.id === exportRecordMatch[1])!
      return Response.json({
        virtualPatientId: found.id,
        schemaVersion: 'clinmesh.patient-record.v1',
        recordId: `vp-patient-record-${found.id}`,
        version: `1.0.${found.version}-abcdef12`,
        packKind: 'patient-record-snapshot',
        nature: found.nature,
        classification: 'synthetic',
        assetId: `vp-patient-record-${found.id}`,
        blobKey: `virtual-patients/patient-records/workspace-demo/vp-patient-record-${found.id}/1.0.${found.version}/manifest.json`,
        storageUri: `blob://virtual-patients/patient-records/workspace-demo/vp-patient-record-${found.id}/1.0.${found.version}/manifest.json`,
        contentHash: 'a'.repeat(64),
        strippedCaseTruth: true,
        files: [{ path: 'patient-record.json', sha256: 'b'.repeat(64), byteLength: 512 }],
        exportedAt: '2026-12-06T09:00:00.000Z',
      })
    }

    const detailMatch = url.pathname.match(/^\/api\/sim\/v1\/virtual-patients\/([^/]+)$/)
    if (detailMatch !== null && method === 'GET') {
      const found = store.find(item => item.id === detailMatch[1])
      if (found === undefined) {
        return Response.json({ error: { code: 'VIRTUAL_PATIENT_NOT_FOUND', message: 'Not found' } }, { status: 404 })
      }
      if (role !== 'administrator') {
        const { caseTruth: _stripped, ...publicInteractive } = found.interactiveTruth
        return Response.json(virtualPatientCasePublicViewSchema.parse({
          ...found,
          backbone: {
            ...found.backbone,
            diagnoses: found.backbone.diagnoses.filter(d => d.visibleInHistory),
            labs: found.backbone.labs.filter(l => l.visibleInHistory === true),
          },
          personaLeakCheck: { leaks: found.personaLeakCheck.leaks, matchedTerms: [] },
          interactiveTruth: publicInteractive,
        }))
      }
      return Response.json(found)
    }

    if (detailMatch !== null && method === 'PUT') {
      if (shouldFailPut) {
        shouldFailPut = false
        return Response.json(
          { error: { code: 'VIRTUAL_PATIENT_VERSION_CONFLICT', message: '虚拟患者版本冲突' } },
          { status: 409 },
        )
      }
      const idx = store.findIndex(item => item.id === detailMatch[1])
      if (idx === -1) {
        return Response.json({ error: { code: 'VIRTUAL_PATIENT_NOT_FOUND', message: 'Not found' } }, { status: 404 })
      }
      const existing = store[idx]!
      const updated = virtualPatientCaseSchema.parse({
        ...existing,
        ...(typeof parsedBody?.title === 'string' ? { title: parsedBody.title } : {}),
        ...(parsedBody?.backbone !== undefined ? { backbone: parsedBody.backbone } : {}),
        ...(parsedBody?.localization !== undefined ? { localization: parsedBody.localization } : {}),
        ...(parsedBody?.interactiveTruth !== undefined ? { interactiveTruth: parsedBody.interactiveTruth } : {}),
        version: existing.version + 1,
      })
      store[idx] = updated
      return Response.json(updated)
    }

    if (detailMatch !== null && method === 'DELETE') {
      if (options.failDelete) {
        return Response.json(
          { error: { code: 'VIRTUAL_PATIENT_VERSION_CONFLICT', message: '删除发生并发冲突' } },
          { status: 409 },
        )
      }
      const idx = store.findIndex(item => item.id === detailMatch[1])
      if (idx >= 0) store.splice(idx, 1)
      return Response.json({ id: detailMatch[1], deleted: true })
    }

    // Imaging/pathology preparation panels queried when materializedCaseId is present
    if (url.pathname.includes('/imaging-preparation') || url.pathname.includes('/pathology-preparation')) {
      return Response.json({ bindings: [], caseId: 'synthetic-case-vp-001', preparation: null, started: false })
    }

    return Response.json({ error: { code: 'NOT_FOUND', message: 'Unhandled mock route' } }, { status: 404 })
  }))

  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  activeClients.push(client)

  return {
    calls,
    renderStudio: () => render(
      <QueryClientProvider client={client}>
        <VirtualPatientStudio
          locale="zh-CN"
          onOpenClassicPreparation={options.onOpenClassicPreparation}
          session={role === 'administrator' ? adminSession : doctorSession}
        />
      </QueryClientProvider>,
    ),
  }
}

describe('VirtualPatientStudio unified management UI', () => {
  it('renders semantic master list, supports coverage filter, edits Tab 1/2/4, exports patient-record, and keeps materialize banner across version refetch', async () => {
    const sampleComplete = buildSampleCase()
    const samplePartial = buildSampleCase({
      id: 'vp-partial-2',
      title: '赵丽华 · 综合内科',
      nature: 'simulated',
      backbone: { ...sampleComplete.backbone, origin: 'authored-synthetic' },
      localization: { ...sampleComplete.localization, displayName: '赵丽华', mrn: 'CM-VP-AUTH0002' },
      coverage: { ...sampleComplete.coverage, score: 55, readiness: 'needs-review' },
    })
    const onOpenLibrary = vi.fn()

    const { calls, renderStudio } = setupMockApi([sampleComplete, samplePartial], {
      onOpenClassicPreparation: onOpenLibrary,
    })
    const user = userEvent.setup()
    renderStudio()

    // Master list uses valid HTML5 structure (no block elements inside <button>, aria-pressed present)
    expect(await screen.findByRole('heading', { name: '张建国 · 心血管内科' })).toBeTruthy()
    const masterButtons = screen.getAllByRole('button', { pressed: true })
    expect(masterButtons.length).toBeGreaterThanOrEqual(1)
    expect(masterButtons[0]!.querySelector('div, p')).toBeNull()

    // Coverage filter wired to minCoverage / maxCoverage
    const coverageSelect = screen.getByRole('combobox', { name: '按覆盖完整度筛选' })
    await user.click(coverageSelect)
    await user.click(await screen.findByRole('option', { name: '完整 ≥80%' }))
    await waitFor(() => {
      expect(calls.some(call => call.path.includes('minCoverage=80'))).toBe(true)
    })

    // Tab 1 visual editor: edit title & displayName and Save (PUT)
    const titleInput = await screen.findByLabelText('病例标题')
    await user.clear(titleInput)
    await user.type(titleInput, '张建国 · 冠心病强化管理')
    await user.click(screen.getByRole('button', { name: '保存概览与本土化身份' }))
    expect(await screen.findByRole('heading', { name: '张建国 · 冠心病强化管理' })).toBeTruthy()

    // Materialize into current Epoch -> banner persists AFTER version refetch & shows handoff button!
    await user.click(screen.getByRole('button', { name: '投入当前 Epoch 开始就诊' }))
    expect(await screen.findByText('已投入当前 Epoch（可开始门诊/住院就诊）')).toBeTruthy()
    expect(screen.getByText(/synthetic-case-vp-001/)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '前往患者库启动就诊' }))
    expect(onOpenLibrary).toHaveBeenCalledTimes(1)

    // Export Patient Record Snapshot (clinmesh.patient-record.v1, zero Case Truth)
    await user.click(screen.getByRole('button', { name: '导出 Patient Record Snapshot' }))
    expect(await screen.findByText('已导出 Patient Record Snapshot（零 Case Truth）')).toBeTruthy()
    expect(screen.getByText(/clinmesh\.patient-record\.v1/)).toBeTruthy()

    // Tab 2 visual editor: add diagnosis & Save (PUT)
    await user.click(screen.getByRole('tab', { name: '结构化临床时间轴' }))
    await user.type(screen.getByLabelText('新诊断编码'), 'E78.5')
    await user.type(screen.getByLabelText('新诊断名称'), '高脂血症')
    await user.click(screen.getByRole('button', { name: '添加诊断' }))
    await user.click(screen.getByRole('button', { name: '保存临床时间轴' }))
    await waitFor(() => {
      expect(calls.some(call => call.method === 'PUT' && JSON.stringify(call.body).includes('E78.5'))).toBe(true)
    })

    // Tab 4 visual editor: toggle unconfiguredExamPolicy & add exam finding + Save (PUT)
    await user.click(screen.getByRole('tab', { name: '私有 Case Truth' }))
    const policySelect = screen.getByRole('combobox', { name: '切换未预置检查策略' })
    await user.click(policySelect)
    await user.click(await screen.findByRole('option', { name: 'adult-reference-baseline（成人基线）' }))
    await user.click(screen.getByText('展开管理员私有 Case Truth（点击解锁核对）'))
    await user.type(screen.getByLabelText('辅助检查项目名'), '经胸超声心动图')
    await user.type(screen.getByLabelText('辅助检查真值结论'), 'LVEF 52%，轻度舒张功能减低')
    await user.click(screen.getByRole('button', { name: '添加检查真值' }))
    await user.click(screen.getByRole('button', { name: '保存私有 Case Truth' }))
    await waitFor(() => {
      expect(calls.some(
        call => call.method === 'PUT'
          && JSON.stringify(call.body).includes('adult-reference-baseline')
          && JSON.stringify(call.body).includes('LVEF 52%'),
      )).toBe(true)
    })
  })

  it('requires deidentificationAttestationRef for deidentified-real and surfaces invalid JSON syntax errors in import dialog', async () => {
    const { calls, renderStudio } = setupMockApi([buildSampleCase()])
    const user = userEvent.setup()
    renderStudio()

    await screen.findByRole('heading', { name: '张建国 · 心血管内科' })
    await user.click(screen.getByRole('button', { name: '导入外部病例 & 智能本土化起草' }))
    const dialog = await screen.findByRole('dialog')

    // Switch origin to deidentified-real -> attestation input appears and disables drafting until provided
    const originTrigger = within(dialog).getByRole('combobox', { name: '来源类型' })
    await user.click(originTrigger)
    await user.click(await screen.findByRole('option', { name: '去标识化真实 (deidentified-real)' }))

    const attestInput = await within(dialog).findByLabelText(/去标识化证明引用/)
    const draftButton = within(dialog).getByRole('button', { name: 'Data Agent 起草本土化方案' })
    expect((draftButton as HTMLButtonElement).disabled).toBe(true)

    await user.type(attestInput, 'irb-2026-deid-009')
    expect((draftButton as HTMLButtonElement).disabled).toBe(false)

    // Invalid JSON starting with `{` surfaces explicit JSON parse error without hitting API
    const sourceArea = within(dialog).getByLabelText('原始病例 JSON 或英文/中文病例摘要文本')
    fireEvent.change(sourceArea, { target: { value: '{ invalid json' } })
    await user.click(draftButton)
    expect(await within(dialog).findByText('JSON 格式错误')).toBeTruthy()
    expect(calls.some(call => call.path.includes('/draft-assist'))).toBe(false)

    // Fix to valid clinical text -> draft-assist succeeds with deidentificationAttestationRef
    fireEvent.change(sourceArea, { target: { value: '55-year-old female with hypertension and foamy urine.' } })
    await user.click(draftButton)
    expect(await within(dialog).findByText('王秀英 · 肾内科')).toBeTruthy()
    expect(calls.some(
      call => call.path.includes('/draft-assist')
        && JSON.stringify(call.body).includes('irb-2026-deid-009'),
    )).toBe(true)

    await user.click(within(dialog).getByRole('button', { name: '保存为虚拟患者' }))
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull()
    })
  })

  it('displays destructive alert on delete error and preserves Tab 5 media inputs when mutation fails', async () => {
    const { renderStudio } = setupMockApi([buildSampleCase()], {
      failDelete: true,
      failNextPut: true,
    })
    const user = userEvent.setup()
    renderStudio()

    await screen.findByRole('heading', { name: '张建国 · 心血管内科' })

    // Delete failure shows destructive alert
    await user.click(screen.getByRole('button', { name: '删除虚拟患者' }))
    expect(await screen.findByText('删除虚拟患者失败')).toBeTruthy()

    // Media binding mutation failure preserves user input!
    await user.click(screen.getByRole('tab', { name: '影像/病理绑定' }))
    const assetInput = await screen.findByLabelText('影像素材 ID')
    const summaryInput = screen.getByLabelText('影像摘要')
    await user.type(assetInput, 'img-preserve-on-error-01')
    await user.type(summaryInput, '保留输入测试摘要')
    await user.click(screen.getByRole('button', { name: '添加影像绑定' }))

    expect(await screen.findByText('操作未完成')).toBeTruthy()
    expect((assetInput as HTMLInputElement).value).toBe('img-preserve-on-error-01')
    expect((summaryInput as HTMLInputElement).value).toBe('保留输入测试摘要')
  })

  it('hides private Case Truth from non-admin clinical roles', async () => {
    const { renderStudio } = setupMockApi([buildSampleCase()], { role: 'outpatient-doctor' })
    const user = userEvent.setup()
    renderStudio()

    await screen.findByRole('heading', { name: '张建国 · 心血管内科' })
    expect(screen.queryByRole('button', { name: '导入外部病例 & 智能本土化起草' })).toBeNull()

    await user.click(screen.getByRole('tab', { name: '私有 Case Truth' }))
    expect(await screen.findByText('私有 Case Truth 已锁定')).toBeTruthy()
    expect(screen.queryByText('展开管理员私有 Case Truth（点击解锁核对）')).toBeNull()
  })
})
