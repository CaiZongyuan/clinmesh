// @vitest-environment jsdom
import type { ClinicalPromptBundle } from '@clinmesh/contracts/clinical-prompt-cards'
import type { ClinicalScoreBundle } from '@clinmesh/contracts/clinical-scores'
import type { DiseasePackRuntimeBundle, DiseasePackRuntimeEntry } from '@clinmesh/contracts/disease-pack'
import type { DiseasePackPreload } from '@clinmesh/contracts/disease-pack-preload'
import type { GuidelineTopicBundle } from '@clinmesh/contracts/guideline-topics'
import type { SessionContext } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ActiveEncounterContext } from '../../shell/active-encounter-context.tsx'
import { useSpaceNavigationStore } from '../../shell/space-navigation-store.ts'
import { useConsultationAmbientStore } from '../../shell/consultation-ambient-store.ts'
import { DiseasePackPopover } from '../cds/index.ts'
import {
  AssistantSpecialtyDock,
  useAssistantSpecialtyContext,
} from './assistant-specialty-dock.tsx'
import {
  deriveDynamicStarterPrompts,
  deriveSpecialtySummary,
  selectScopedGuidelineTopics,
  type AssistantStarterPromptItem,
} from './assistant-specialty-model.ts'

const AT = '2026-11-28T10:00:00+08:00'
const SCOPE = '["u1","ws-1",1,"actor-1","role-cardio","case-1"]'

const FALLBACK_STARTERS: readonly AssistantStarterPromptItem[] = [
  {
    id: 'summary',
    zhLabel: '整理当前病例摘要',
    enLabel: 'Summarize case',
    zhPrompt: '整理摘要',
    enPrompt: 'Summarize',
  },
  {
    id: 'draft-chart',
    zhLabel: '自动起草病历草稿',
    enLabel: 'Draft chart',
    zhPrompt: '起草草稿',
    enPrompt: 'Draft chart',
  },
]

const DOCTOR_SESSION: SessionContext = {
  actor: {
    actorId: 'actor-doctor-1',
    epoch: 'epoch-1',
    locationId: 'location-clinic-cardio-3',
    organizationId: 'department-cardiology',
    practitionerId: 'practitioner-1',
    practitionerRoleId: 'practitioner-role-preview-cardio-opd',
    roleCode: 'outpatient-doctor',
    scenarioRunId: 'scenario-run-1',
    workspaceId: 'ws-1',
  },
  availableRoles: [],
  user: {
    email: 'linhai@demo.clinmesh.local',
    id: 'u1',
    name: '林海 主任医师',
  },
}

const ACTIVE_ENCOUNTER: ActiveEncounterContext = {
  caseId: 'case-1',
  encounterId: 'enc-1',
  patientId: 'pat-1',
  patientName: '陈志远',
  queryScope: SCOPE,
  targetKind: 'outpatient',
}

function makePack(
  packId: string,
  titleZh: string,
  patch: Partial<DiseasePackRuntimeEntry> = {},
): DiseasePackRuntimeEntry {
  return {
    activationReason: 'trigger-matched',
    activationStatus: 'active',
    allowedTools: [],
    currentStageId: 'stage-initial',
    forbiddenActions: [],
    localizations: {},
    manualOverride: null,
    manualOverrideVersion: 0,
    matchedInapplicableIds: [],
    matchedInapplicables: [],
    matchedTriggerIds: ['trig-1'],
    matchedTriggers: [{ basedOnFactVersions: [], descriptionZh: `${titleZh}触发依据`, id: 'trig-1' }],
    packId,
    packType: 'full',
    readinessTasks: [],
    recognitionCard: null,
    specialty: 'cardiology',
    stages: [{
      active: true,
      id: 'stage-initial',
      matchedFactIds: [],
      order: 0,
      orderSetIds: [],
      questionnaireItemCodes: [],
      taskIds: ['task-workup'],
      titleZh: '急诊分诊阶段',
      topicIds: ['topic-alpha'],
    }],
    status: 'active',
    titleEn: titleZh,
    titleZh,
    version: '1.0.0',
    ...patch,
  }
}

function makeScores(): ClinicalScoreBundle {
  const incomplete = (id: ClinicalScoreBundle['scores'][number]['id'], titleZh: string) => ({
    id,
    missingInputs: ['age'] as ['age'],
    sourceReferences: [],
    status: 'incomplete' as const,
    summaryEn: 'Incomplete',
    summaryZh: '资料待补齐',
    tierCode: null,
    tierLabelEn: null,
    tierLabelZh: null,
    titleEn: titleZh,
    titleZh,
    unit: '分',
    value: null,
  })
  return {
    encounterId: 'enc-1',
    encounterVersion: '1',
    evaluatedAt: AT,
    riskAssessment: {
      effectiveStSegmentDeviation: null,
      observationId: null,
      observationVersion: null,
      provenanceId: null,
      recordedAt: null,
      recordedBy: null,
      revision: 0,
      values: {
        anginaEpisodes24h: null,
        aspirinUsedLast7Days: null,
        cardiacArrestOnAdmission: null,
        familyHistoryPrematureCad: null,
        killipClass: null,
        knownCoronaryStenosisGe50: null,
        priorBleedingHistory: null,
        smokingStatus: null,
        stSegmentDeviation: null,
      },
    },
    scores: [
      {
        id: 'grace-acs',
        missingInputs: [],
        sourceReferences: [],
        status: 'complete',
        summaryEn: 'High risk',
        summaryZh: 'GRACE 高危',
        tierCode: 'high-risk',
        tierLabelEn: 'High risk',
        tierLabelZh: '高危',
        titleEn: 'GRACE',
        titleZh: 'GRACE 评分',
        unit: '分',
        value: 138,
      },
      incomplete('ckd-epi-2021-egfr', 'eGFR'),
      incomplete('cockcroft-gault-crcl', 'CrCl'),
      incomplete('timi-ua-nstemi', 'TIMI'),
      incomplete('precise-dapt', 'PRECISE-DAPT'),
      incomplete('ascvd-ldl-target', 'LDL 目标'),
    ],
    vitalSigns: null,
  }
}

function makeGuidelineBundle(status: 'available' | 'unavailable'): GuidelineTopicBundle {
  return {
    encounterId: 'enc-1',
    evaluatedAt: AT,
    items: [{
      degradedReason: status === 'unavailable' ? '指南已在演练中模拟撤回，停止给出自动建议。' : null,
      guidelines: status === 'available'
        ? [{
            documentType: 'guideline',
            id: 'src-1',
            locator: 'p.14',
            publisher: '中华医学会心血管病学分会',
            scope: '成人急性胸痛急诊评估',
            sourceHash: 'b'.repeat(64),
            text: '急性胸痛患者应在首诊 10 分钟内完成 12 导联心电图及高敏肌钙蛋白检测。',
            title: '中国急性胸痛诊治指南（2024）',
            url: 'https://example.org/guidelines/chest-pain-2024',
            version: '2024',
          }]
        : [],
      limitations: ['仅供临床参考，最终诊疗决定由执业医师作出。'],
      missingPatientInputs: [],
      missingSources: status === 'unavailable' ? ['source-retracted'] : [],
      navigation: '先评估高危特征再完成必查项目',
      patientIndicators: [{
        code: 'bp',
        labelEn: 'Blood pressure',
        labelZh: '血压',
        sourceReference: 'Observation/1',
        status: 'present',
        valueText: '146/88 mmHg',
        versionId: '1',
      }],
      population: 'adult',
      status,
      topic: {
        fingerprint: 'a'.repeat(64),
        id: 'topic-alpha',
        specialty: 'cardiology',
        titleEn: 'Acute Chest Pain Workup',
        titleZh: '急性胸痛急查路径',
        version: '1.0.0',
      },
    }],
  }
}

function makePrompts(): ClinicalPromptBundle {
  return {
    blockedAuditCount: 0,
    cards: [{
      attachTargets: null,
      basedOnFactVersions: [],
      blockingTier: 'alert',
      cardId: 'card-1',
      category: 'rule-out-checklist',
      deliveryMode: 'display',
      detail: '需优先完成心电图与肌钙蛋白检查。',
      diffStatus: null,
      dismissal: null,
      indicationBasis: null,
      indicator: 'warning',
      knowledgeSnapshotVersion: '2026.08.v1',
      knowledgeStatus: 'published',
      longitudinalComparison: null,
      overrideReasons: [],
      packId: 'pack-alpha',
      packVersion: '1.0.0',
      riskTags: [],
      ruleId: null,
      ruleOutItems: [],
      sideBySideGroupKey: null,
      source: { label: '胸痛指南', topicId: 'topic-alpha' },
      stale: false,
      staleReason: null,
      status: 'active',
      suggestions: [],
      summary: '必查：12 导联心电图 + 高敏肌钙蛋白',
      timing: 'encounter-open',
      trialBadgeZh: null,
      trialDisclaimerZh: null,
    }],
    evaluatedAt: AT,
    historicalReplay: null,
    llmInvocationCount: 0,
    sideBySideGroups: [],
    subjectId: 'case-1',
    subjectKind: 'outpatient',
  }
}

function Harness({
  encounter = ACTIVE_ENCOUNTER,
  session = DOCTOR_SESSION,
  showPopover = false,
}: {
  encounter?: ActiveEncounterContext
  session?: SessionContext
  showPopover?: boolean
}) {
  const specialty = useAssistantSpecialtyContext({
    activeEncounter: encounter,
    fallbackStarters: FALLBACK_STARTERS,
    open: true,
    session,
  })

  return (
    <div>
      {showPopover && encounter.caseId !== null ? (
        <DiseasePackPopover
          canWrite
          locale="zh-CN"
          scope={SCOPE}
          target={{ caseId: encounter.caseId, kind: 'outpatient' }}
        />
      ) : null}
      <AssistantSpecialtyDock context={specialty} zh />
      <ul data-testid="starter-list">
        {specialty.starterPrompts.map(item => (
          <li key={item.id}>{item.zhLabel}</li>
        ))}
      </ul>
    </div>
  )
}

afterEach(() => {
  cleanup()
  useSpaceNavigationStore.getState().setSpecialtyDockExpanded(true)
  vi.unstubAllGlobals()
})

describe('Slice 3 (#673): Assistant specialty dock & dynamic starters', () => {
  it('shares possible pathways with the patient header, locates the source, lazily reads the allowed guideline, and dismisses both views together', async () => {
    let preloads: DiseasePackPreload[] = [{
      clueIds: ['clue-2'], confusablePackIds: [], hasConflictingEvidence: false,
      packId: 'pack-alpha', packVersion: '1.0.0', questionnaireItems: [{ code: 'pain-trigger', labelZh: '疼痛在什么情况下出现？', valueType: 'text' }],
      reasonZh: '患者描述本次胸痛，先辅助核对相关线索',
      ruleOutChecklist: [], sourceRefs: [{ quote: '胸骨后闷痛持续六小时', sequence: 2, speaker: 'patient', turnId: 'turn-source' }],
      sourceRevision: 2, titleEn: 'Chest pain assessment', titleZh: '胸痛排查辅助', topicIds: ['topic-alpha'],
    }]
    const packs = [makePack('pack-alpha', '冠心病包', { activationReason: 'not-triggered', activationStatus: 'inactive', matchedTriggerIds: [], matchedTriggers: [] })]
    const writes: Array<{ body: unknown; url: string }> = []
    const reads: string[] = []
    const runtime = () => ({ consultationCluesVersion: 7, evaluatedAt: AT, packs, preloads, subjectId: 'case-1', subjectKind: 'outpatient' })
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        writes.push({ body: JSON.parse(String(init.body)), url })
        preloads = []
        return Response.json({ auditId: 'audit-dismiss', data: runtime(), effects: [], requestId: 'request-dismiss', warnings: [] })
      }
      reads.push(url)
      if (url.endsWith('/disease-packs')) return Response.json(runtime())
      if (url.includes('/clinical-prompts')) return Response.json({ ...makePrompts(), cards: [] })
      if (url.endsWith('/clinical-scores')) return Response.json(makeScores())
      if (url.includes('/guideline-topics')) return Response.json(makeGuidelineBundle('available'))
      return new Response('{}', { status: 404 })
    }))
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } })
    render(<QueryClientProvider client={client}><Harness showPopover /></QueryClientProvider>)
    const user = userEvent.setup()
    const dock = await screen.findByTestId('assistant-specialty-dock')
    const candidate = await within(dock).findByRole('region', { name: '待排专病辅助' })
    expect(within(candidate).getByText('胸痛排查辅助')).toBeTruthy()
    expect(within(dock).queryByText(/当前未启用专病包/)).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(reads.some(url => url.includes('topicId='))).toBe(false)
    await user.click(within(candidate).getByRole('button', { name: '查看第 2 轮原话' }))
    expect(useConsultationAmbientStore.getState().locateTurnRequest).toMatchObject({ caseId: 'case-1', turnId: 'turn-source' })
    await user.click(within(candidate).getByRole('button', { name: '查阅排查指南' }))
    const guideline = await screen.findByRole('dialog', { name: '待排专病指南核对' })
    await waitFor(() => expect(within(guideline).getByText('急性胸痛急查路径')).toBeTruthy())
    expect(reads.some(url => url.endsWith('/guideline-topics?topicId=topic-alpha'))).toBe(true)
    await user.keyboard('{Escape}')
    await user.click(screen.getByRole('button', { name: /专病包\s*0\s*· 待排 1/ }))
    const popover = screen.getByRole('dialog', { name: '专病包' })
    await user.click(within(popover).getByRole('button', { name: '本次忽略' }))
    await waitFor(() => expect(within(dock).queryByRole('region', { name: '待排专病辅助' })).toBeNull())
    expect(within(popover).queryByRole('region', { name: '待排专病辅助' })).toBeNull()
    expect(writes).toEqual([{ body: { input: { expectedVersion: 7, sourceRevision: 2 } }, url: '/api/his/v1/doctor/cases/case-1/disease-packs/pack-alpha/preload-dismiss' }])
  })

  it('shows active formal pack pills alongside preload count and hides write actions on read-only encounters', async () => {
    const preloads: DiseasePackPreload[] = [{
      clueIds: ['clue-2'],
      confusablePackIds: [],
      hasConflictingEvidence: false,
      packId: 'pack-beta',
      packVersion: '1.0.0',
      questionnaireItems: [{ code: 'pain-trigger', labelZh: '诱因是什么？', valueType: 'text' }],
      reasonZh: '存在待排症状线索',
      ruleOutChecklist: [],
      sourceRefs: [{ quote: '偶尔气促', sequence: 3, speaker: 'patient', turnId: 'turn-3' }],
      sourceRevision: 3,
      titleEn: 'Dyspnea workup',
      titleZh: '气促排查辅助',
      topicIds: [],
    }]
    const packs = [makePack('pack-alpha', '冠心病包')]
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/disease-packs')) {
        return Response.json({ consultationCluesVersion: 2, evaluatedAt: AT, packs, preloads, subjectId: 'case-1', subjectKind: 'outpatient' })
      }
      if (url.includes('/clinical-prompts')) return Response.json({ ...makePrompts(), cards: [] })
      if (url.endsWith('/clinical-scores')) return Response.json(makeScores())
      if (url.includes('/guideline-topics')) return Response.json(makeGuidelineBundle('available'))
      return new Response('{}', { status: 404 })
    }))
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <Harness encounter={{ ...ACTIVE_ENCOUNTER, canWrite: false }} />
      </QueryClientProvider>,
    )
    const dock = await screen.findByTestId('assistant-specialty-dock')
    await waitFor(() => {
      expect(within(dock).getByTestId('assistant-specialty-pill-pack-alpha')).toBeTruthy()
      expect(within(dock).getByTestId('assistant-specialty-preload-pill')).toBeTruthy()
    })
    expect(within(dock).getByTestId('assistant-specialty-preload-pill').textContent).toContain('待排 1 项')
    expect(within(dock).queryByRole('button', { name: '本次忽略' })).toBeNull()
    expect(within(dock).queryByRole('button', { name: '建议追问' })).toBeNull()
  })

  it('derives dynamic specialty starters from runtime pack metadata and falls back when no active pack', () => {
    const emptyStarters = deriveDynamicStarterPrompts({
      fallbackStarters: FALLBACK_STARTERS,
      guidelineTopics: undefined,
      hasBoundEncounter: false,
      packs: undefined,
      prompts: undefined,
    })
    expect(emptyStarters).toEqual(FALLBACK_STARTERS)

    const bundle: DiseasePackRuntimeBundle = {
      evaluatedAt: AT,
      packs: [
        makePack('pack-alpha', '冠心病专病包', {
          readinessTasks: [{
            annotations: [],
            canProceed: false,
            matchedFactIds: [],
            missingCriticalItems: [{
              ineligibleReasons: [],
              itemCode: 'ecg',
              labelZh: '12 导联心电图',
              tier: 'critical',
            }],
            missingSecondaryItems: [],
            packId: 'pack-alpha',
            status: 'missing-critical',
            taskId: 'task-workup',
            titleZh: '急查',
          }],
        }),
        makePack('pack-beta', '遗传血脂早筛包', { packType: 'recognition' }),
      ],
      subjectId: 'case-1',
      subjectKind: 'outpatient',
    }

    const starters = deriveDynamicStarterPrompts({
      fallbackStarters: FALLBACK_STARTERS,
      guidelineTopics: makeGuidelineBundle('available'),
      hasBoundEncounter: true,
      packs: bundle,
      prompts: makePrompts(),
    })
    expect(starters).toHaveLength(3)
    expect(starters[0]?.zhLabel).toContain('12 导联心电图')
    expect(starters[1]?.zhLabel).toContain('遗传血脂早筛包')
    expect(starters[2]?.zhLabel).toContain('冠心病专病包')

    const summary = deriveSpecialtySummary({
      guidelineTopics: makeGuidelineBundle('unavailable'),
      packs: bundle,
      prompts: makePrompts(),
      scores: makeScores(),
    })
    expect(summary.unavailableGuidelineCount).toBe(1)
    expect(summary.factRows[0]?.labelZh).toContain('原文暂不可用')
    expect(summary.factRows).toHaveLength(2)
  })

  it('Plan A: scopes guideline topics strictly to active specialty packs and preloads (returns empty when none active)', () => {
    const hospitalBundle = makeGuidelineBundle('available')
    const secondTopic = {
      ...hospitalBundle.items[0]!,
      topic: {
        ...hospitalBundle.items[0]!.topic,
        id: 'topic-beta',
        specialty: 'endocrinology',
        titleEn: 'T2DM Renal Care',
        titleZh: '2 型糖尿病合并肾病用药',
      },
    }
    const multiTopicBundle: GuidelineTopicBundle = {
      ...hospitalBundle,
      items: [hospitalBundle.items[0]!, secondTopic],
    }

    // 1. 0 active packs & 0 preloads -> returns [] even when hospital returns multiple topics
    expect(selectScopedGuidelineTopics({
      guidelineTopics: multiTopicBundle,
      packs: { evaluatedAt: AT, packs: [makePack('pack-alpha', '冠心病包', { activationStatus: 'inactive', manualOverride: 'disabled' })], preloads: [], subjectId: 'case-1', subjectKind: 'outpatient' },
      prompts: undefined,
    })).toEqual([])

    // 2. Active pack-alpha (topic-alpha) -> returns ONLY topic-alpha, excluding unrelated topic-beta
    const scopedActive = selectScopedGuidelineTopics({
      guidelineTopics: multiTopicBundle,
      packs: { evaluatedAt: AT, packs: [makePack('pack-alpha', '冠心病包')], preloads: [], subjectId: 'case-1', subjectKind: 'outpatient' },
      prompts: undefined,
    })
    expect(scopedActive.map(item => item.topic.id)).toEqual(['topic-alpha'])

    // 3. 0 active packs + 1 preload (topic-beta) -> returns ONLY topic-beta
    const scopedPreload = selectScopedGuidelineTopics({
      guidelineTopics: multiTopicBundle,
      packs: {
        evaluatedAt: AT,
        packs: [],
        preloads: [{
          clueIds: ['clue-beta'],
          confusablePackIds: [],
          hasConflictingEvidence: false,
          packId: 'pack-beta',
          packVersion: '1.0.0',
          questionnaireItems: [],
          reasonZh: '待排糖尿病肾病',
          ruleOutChecklist: [],
          sourceRefs: [{ quote: '尿蛋白偏高', sequence: 1, speaker: 'patient', turnId: 'turn-1' }],
          sourceRevision: 1,
          titleEn: 'T2DM Renal',
          titleZh: '糖尿病肾病专病包',
          topicIds: ['topic-beta'],
        }],
        subjectId: 'case-1',
        subjectKind: 'outpatient',
      },
      prompts: undefined,
    })
    expect(scopedPreload.map(item => item.topic.id)).toEqual(['topic-beta'])

    // 4. Recognition pack with no stages/topicIds -> returns [] (does not leak unrelated hospital topics)
    expect(selectScopedGuidelineTopics({
      guidelineTopics: multiTopicBundle,
      packs: {
        evaluatedAt: AT,
        packs: [makePack('pack-fh', 'FH 早筛包', { packType: 'recognition', currentStageId: null, stages: [] })],
        preloads: [],
        subjectId: 'case-1',
        subjectKind: 'outpatient',
      },
      prompts: undefined,
    })).toEqual([])
  })

  it('syncs bidirectionally with DiseasePackPopover via shared TanStack Query cache and opens verified guideline drawer', async () => {
    let packs: DiseasePackRuntimeEntry[] = [makePack('pack-alpha', '冠心病专病包')]
    let guidelineStatus: 'available' | 'unavailable' = 'available'

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (method === 'POST' && url.includes('/disease-packs/')) {
        const body = JSON.parse(String(init?.body)) as { input: { overrideMode: 'auto' | 'disabled' | 'enabled' } }
        const disabled = body.input.overrideMode === 'disabled'
        packs = packs.map(item => ({
          ...item,
          activationReason: disabled ? 'manual-disabled' : (body.input.overrideMode === 'auto' ? 'trigger-matched' : 'manual-enabled'),
          activationStatus: disabled ? 'inactive' : 'active',
          manualOverride: body.input.overrideMode === 'auto' ? null : body.input.overrideMode,
          manualOverrideVersion: item.manualOverrideVersion + 1,
        }))
        return Response.json({
          auditId: 'audit-toggle-1',
          data: packs[0],
          effects: [],
          requestId: 'req-1',
          warnings: [],
        })
      }
      if (url.endsWith('/disease-packs')) {
        return Response.json({ evaluatedAt: AT, packs, subjectId: 'case-1', subjectKind: 'outpatient' })
      }
      if (url.includes('/clinical-prompts')) {
        return Response.json(makePrompts())
      }
      if (url.endsWith('/clinical-scores')) {
        return Response.json(makeScores())
      }
      if (url.includes('/guideline-topics')) {
        return Response.json(makeGuidelineBundle(guidelineStatus))
      }
      return new Response('{}', { status: 404 })
    }))

    const client = new QueryClient({
      defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
    })
    const user = userEvent.setup()

    render(
      <QueryClientProvider client={client}>
        <Harness showPopover />
      </QueryClientProvider>,
    )

    // 1. 初始专病感知区显示激活专病包、关键提示与客观评分，且快捷指令随专病动态变化
    const dock = await screen.findByTestId('assistant-specialty-dock')
    await waitFor(() => {
      expect(within(dock).getByTestId('assistant-specialty-pill-pack-alpha')).toBeTruthy()
    })
    expect(within(dock).getByText(/GRACE 评分 138 分/)).toBeTruthy()
    expect(screen.getByTestId('starter-list').textContent).toContain('冠心病专病包')

    // 2. 折叠与展开控制生效
    await user.click(screen.getByTestId('assistant-specialty-dock-toggle'))
    expect(screen.queryByTestId('assistant-specialty-facts')).toBeNull()
    await user.click(screen.getByTestId('assistant-specialty-dock-toggle'))
    expect(screen.getByTestId('assistant-specialty-facts')).toBeTruthy()

    // 3. 点击指南原文弹出只读抽屉并展示逐字原文与页码
    await user.click(screen.getByTestId('assistant-specialty-guide-btn'))
    const drawer = await screen.findByTestId('assistant-guideline-drawer')
    expect(within(drawer).getByText('中国急性胸痛诊治指南（2024）')).toBeTruthy()
    expect(within(drawer).getByText('p.14')).toBeTruthy()
    expect(within(drawer).getByText(/首诊 10 分钟内完成 12 导联心电图/)).toBeTruthy()
    await user.keyboard('{Escape}')

    // 4. 在中部 DiseasePackPopover 中关闭专病包 → 右侧助手感知区自动清空为“无启用专病”、隐藏「指南原文」入口并回退默认快捷指令
    await user.click(screen.getByRole('button', { name: /专病包 1/ }))
    const popover = screen.getByRole('dialog', { name: '专病包' })
    await user.click(within(popover).getByRole('button', { name: '关闭' }))
    await user.click(within(popover).getByRole('button', { name: '确认关闭' }))

    await waitFor(() => {
      expect(screen.getByTestId('assistant-specialty-empty-pill')).toBeTruthy()
      expect(screen.queryByTestId('assistant-specialty-guide-btn')).toBeNull()
    })
    expect(screen.getByTestId('starter-list').textContent).toContain('整理当前病例摘要')

    // 5. 模拟指南不可用保护态：无启用专病时仍不显示指南按钮；恢复启用专病包后按钮恢复并展示受保护告警
    guidelineStatus = 'unavailable'
    await client.invalidateQueries()
    expect(screen.queryByTestId('assistant-specialty-guide-btn')).toBeNull()

    await user.click(within(popover).getByRole('button', { name: '恢复自动' }))
    await waitFor(() => {
      expect(screen.getByTestId('assistant-specialty-guide-btn')).toBeTruthy()
    })
    await user.click(screen.getByTestId('assistant-specialty-guide-btn'))
    const unavailableAlert = await screen.findByTestId('assistant-guideline-unavailable-alert')
    expect(unavailableAlert.textContent).toContain('模拟撤回')
  })
})
