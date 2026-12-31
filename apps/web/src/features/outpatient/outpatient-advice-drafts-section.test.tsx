// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { formatGuidelinePassageForReading, OutpatientGuidelineSheet, OutpatientSpecialtyScoresBody, parseGuidelinePassageBlocks } from './advice-specialty-drawer.tsx'
import type { AdviceDismissedDraftCardItem, AdviceDraftCardItem } from './outpatient-advice-drafts-model.ts'
import { OutpatientAdviceDraftsSection, type AdviceDraftsView } from './outpatient-advice-drafts-section.tsx'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('OutpatientAdviceDraftsSection S1/S3 交互弹窗与恢复流', () => {
  it('顶部提醒：手改冲突默认保留医生内容、仍可追加；安全拦截可看原因并忽略', async () => {
    const onResolveConflict = vi.fn().mockResolvedValue(undefined)
    const onDismiss = vi.fn().mockResolvedValue(undefined)
    const items: AdviceDraftCardItem[] = [
      {
        id: 'grp-note:d-conflict',
        domain: 'record',
        section: 'record',
        groupKind: 'clinical-note',
        fieldPath: 'clinicalNote.assessment',
        groupId: 'grp-note',
        draftId: 'd-conflict',
        title: '「评估与计划」草稿建议',
        domainTag: '病历录入',
        sourceLabel: '临床助手草稿',
        status: 'conflict',
        preview: '智能体建议评估文本',
        alertText: '中栏该字段存在医生手改内容',
        evidenceSections: {
          rationale: '结合胸痛主诉',
          caseBasis: ['Observation/obs-1 (v1)'],
          guidelineRef: '冠心病指南 §3.2',
        },
        conflictResolution: {
          fieldPath: 'clinicalNote.assessment',
          fieldLabel: '评估与计划',
          currentValue: '医生手写评估',
          proposedValue: '智能体建议评估文本',
          canAppend: true,
        },
        canAdopt: false,
        canDismiss: true,
      },
      {
        id: 'grp-rx:d-blocked',
        domain: 'prescription',
        section: 'prescription',
        groupKind: 'prescription-sheet',
        groupId: 'grp-rx',
        draftId: 'd-blocked',
        title: '阿司匹林肠溶片',
        domainTag: '处方',
        sourceLabel: '临床助手草稿',
        sourceCatalogLabel: '本院药房',
        referencePriceText: '¥15.20',
        status: 'blocked',
        preview: '100mg · qd · oral',
        alertText: '命中阿司匹林过敏禁忌',
        precheckIssues: [
          { severity: 'hard-block', source: 'cds', code: 'ALLERGY_HARD', message: '患者记录阿司匹林过敏，禁止开立' },
        ],
        canAdopt: false,
        canDismiss: true,
      },
    ]

    const user = userEvent.setup()
    render(
      <OutpatientAdviceDraftsSection
        disabled={false}
        items={items}
        onAdopt={vi.fn()}
        onDismiss={onDismiss}
        onResolveConflict={onResolveConflict}
        view="notices"
        zh
      />,
    )

    // 打开冲突双栏对比弹窗并点击「追加到末尾」
    await user.click(screen.getByTestId('draft-conflict-btn-d-conflict'))
    expect(screen.getByTestId('draft-conflict-dialog')).toBeTruthy()
    expect(screen.getByText('医生手写评估')).toBeTruthy()
    await user.click(screen.getByTestId('conflict-append-btn'))
    await waitFor(() => expect(onResolveConflict).toHaveBeenCalledWith(items[0], 'append'))
    await waitFor(() => expect(screen.queryByTestId('draft-conflict-dialog')).toBeNull())

    // 主按钮“保留我的”只忽略建议，不改字段
    await user.click(screen.getByTestId('draft-conflict-btn-d-conflict'))
    await user.click(screen.getByRole('button', { name: '保留我的' }))
    await waitFor(() => expect(onDismiss).toHaveBeenCalledWith('grp-note', 'd-conflict'))
    expect(onResolveConflict).toHaveBeenCalledOnce()

    // 打开安全拦截详情弹窗并忽略该建议
    await user.click(screen.getByTestId('draft-blocked-btn-d-blocked'))
    expect(screen.getByTestId('draft-blocked-dialog')).toBeTruthy()
    expect(screen.getByText('患者记录阿司匹林过敏，禁止开立')).toBeTruthy()
    await user.click(screen.getByTestId('blocked-dismiss-btn'))
    await waitFor(() => expect(onDismiss).toHaveBeenCalledWith('grp-rx', 'd-blocked'))
  })

  it('待签条目可撤销（手改先确认），已忽略的建议可从汇总行恢复', async () => {
    const onUndoAdopted = vi.fn().mockResolvedValue(undefined)
    const onRestore = vi.fn().mockResolvedValue(undefined)
    const items: AdviceDraftCardItem[] = [
      {
        id: 'adopted:grp-dx:dx-r1',
        domain: 'diagnosis',
        section: 'diagnosis',
        groupKind: 'diagnosis-set',
        rowId: 'dx-r1',
        groupId: 'grp-dx',
        title: '劳力性心绞痛',
        code: 'I20.800',
        domainTag: '诊断',
        sourceLabel: '待签批草稿',
        status: 'adopted',
        preview: '主诊断 · 初步诊断',
        undoInfo: {
          kind: 'delete-row',
          groupKind: 'diagnosis-set',
          fieldPath: 'diagnosis.items',
          rowId: 'dx-r1',
          rowSnapshot: { rowId: 'dx-r1', catalogItemId: 'dx-1', role: 'primary' },
          wasDoctorEdited: true,
        },
        canAdopt: false,
        canDismiss: false,
      },
    ]
    const dismissedItems: AdviceDismissedDraftCardItem[] = [
      {
        id: 'dismissed:grp-note:d-old',
        groupId: 'grp-note',
        draftId: 'd-old',
        domain: 'record',
        domainTag: '病历录入',
        title: '「随访计划」草稿建议',
        preview: '1 周后复查心电图',
        proposedAt: '2026-12-23T14:00:00+08:00',
      },
    ]

    const user = userEvent.setup()
    const view = (which: AdviceDraftsView) => (
      <OutpatientAdviceDraftsSection
        disabled={false}
        dismissedItems={dismissedItems}
        items={items}
        onAdopt={vi.fn()}
        onDismiss={vi.fn()}
        onRestore={onRestore}
        onUndoAdopted={onUndoAdopted}
        view={which}
        zh
      />
    )
    const { rerender } = render(view('diagnosis'))

    // 医生改过的条目，撤销前要确认
    expect(screen.getByText('待签')).toBeTruthy()
    await user.click(screen.getByTestId('draft-undo-btn-adopted:grp-dx:dx-r1'))
    expect(screen.getByTestId('draft-undo-confirm-dialog')).toBeTruthy()
    await user.click(screen.getByTestId('undo-confirm-btn'))
    await waitFor(() => expect(onUndoAdopted).toHaveBeenCalledWith(items[0]))

    rerender(view('summary'))
    await user.click(screen.getByTestId('dismissed-drafts-toggle'))
    expect(screen.getByTestId('dismissed-draft-row-d-old')).toBeTruthy()
    await user.click(screen.getByTestId('restore-dismissed-btn-d-old'))
    await waitFor(() => expect(onRestore).toHaveBeenCalledWith('grp-note', 'd-old'))
  })
})

describe('S2 专病评分与离线指南原文只读抽屉', () => {
  it('阅读排版合并双栏 PDF 句内中文断行，并将竖排拆分的推荐分类/证据级别自动还原为结构化推荐表格', () => {
    const raw = [
      '·422· 中华急诊医学杂志 2019 年 4 月第 28 卷第 4 期',
      '患者出现急性心力衰',
      '竭或不良风险评',
      '估升高时应立即评估。',
      '表 1 ACS 诊断方法',
      '推荐意见 建议',
      '分类',
      '证据级别',
      '根据患者病史、症状和体征作出初始诊断。',
      'I A',
      '生物标记物',
      '检测 cTn 或 hs-cTn 作为诊断 AMI 的生物标记物；',
      '如不能检测 cTn，可以 CK-MB 质量检测作为替代。',
      '有条件者可行床旁快速检测（POCT 方法）。',
      'I',
      'I',
      'I',
      'A',
      'C',
      'C',
    ].join('\n')
    const formatted = formatGuidelinePassageForReading(raw)
    expect(formatted).toContain('患者出现急性心力衰竭或不良风险评估升高时应立即评估。')
    const blocks = parseGuidelinePassageBlocks(raw)
    expect(blocks[0]).toEqual({ kind: 'header-meta', text: '·422· 中华急诊医学杂志 2019 年 4 月第 28 卷第 4 期' })
    expect(blocks[1]).toEqual({ kind: 'paragraph', text: '患者出现急性心力衰竭或不良风险评估升高时应立即评估。' })
    expect(blocks[2]).toEqual({ kind: 'table-title', text: '表 1 ACS 诊断方法' })
    expect(blocks[3]).toEqual({
      kind: 'table',
      rows: [
        { text: '根据患者病史、症状和体征作出初始诊断。', recClass: 'I', evidenceLevel: 'A' },
        { category: '生物标记物', text: '检测 cTn 或 hs-cTn 作为诊断 AMI 的生物标记物；', recClass: 'I', evidenceLevel: 'A' },
        { text: '如不能检测 cTn，可以 CK-MB 质量检测作为替代。', recClass: 'I', evidenceLevel: 'C' },
        { text: '有条件者可行床旁快速检测（POCT 方法）。', recClass: 'I', evidenceLevel: 'C' },
      ],
    })

    // 回归校验：首行以「建议…」开头时绝不误删「建议」二字，独立表头词「证据」不误抓成分类标签，
    // 带空格的推荐等级（如 `II a A`）正常合并为 `IIa / A`，类别列与证据级别列间存在空行仍能正确配对
    const edgeRaw = [
      '表 2 抗栓治疗建议',
      '推荐意见',
      '分类',
      '证据',
      '级别',
      '建议所有无禁忌证患者尽早接受阿司匹林负荷治疗。',
      '对于高出血风险患者可个体化调整双抗疗程。',
      'I',
      'II a',
      '',
      'A',
      'B',
      '如果 cTn 和心电图结果正常，但仍怀疑 ACS，建议行 MDCT 冠脉造影检查 [7]。',
      'II a A',
    ].join('\n')
    const edgeBlocks = parseGuidelinePassageBlocks(edgeRaw)
    expect(edgeBlocks).toEqual([
      { kind: 'table-title', text: '表 2 抗栓治疗建议' },
      {
        kind: 'table',
        rows: [
          { text: '建议所有无禁忌证患者尽早接受阿司匹林负荷治疗。', recClass: 'I', evidenceLevel: 'A' },
          { text: '对于高出血风险患者可个体化调整双抗疗程。', recClass: 'IIa', evidenceLevel: 'B' },
          { text: '如果 cTn 和心电图结果正常，但仍怀疑 ACS，建议行 MDCT 冠脉造影检查 [7]。', recClass: 'IIa', evidenceLevel: 'A' },
        ],
      },
    ])
  })

  it('按需读取门诊确定性评分与只读指南专题原文及患者指标对照', async () => {
    const hash64 = 'a'.repeat(64)
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname.endsWith('/clinical-scores')) {
        return Response.json({
          encounterId: 'enc-1',
          encounterVersion: '1',
          evaluatedAt: '2026-12-23T14:15:00+08:00',
          vitalSigns: null,
          scores: [
            {
              id: 'grace-acs',
              titleZh: 'GRACE 风险评分',
              titleEn: 'GRACE Score',
              status: 'complete',
              value: 118,
              unit: 'points',
              tierCode: 'intermediate',
              tierLabelZh: '中危',
              tierLabelEn: 'Intermediate',
              summaryZh: '118 分 · 中危',
              summaryEn: '118 · Intermediate',
              missingInputs: [],
              sourceReferences: [
                { reference: 'Observation/hr-1', versionId: '1', label: '心率 76 /min' },
                { reference: 'Observation/sbp-1', versionId: '1', label: '收缩压 146 mmHg' },
              ],
            },
            {
              id: 'timi-ua-nstemi',
              titleZh: 'TIMI 评分',
              titleEn: 'TIMI Score',
              status: 'incomplete',
              value: null,
              unit: 'points',
              tierCode: null,
              tierLabelZh: null,
              tierLabelEn: null,
              summaryZh: '待补充心电图 ST 段变化',
              summaryEn: 'Missing ST deviation',
              missingInputs: ['stSegmentDeviation'],
              sourceReferences: [],
            },
            {
              id: 'ckd-epi-2021-egfr',
              titleZh: 'eGFR (CKD-EPI 2021)',
              titleEn: 'eGFR',
              status: 'incomplete',
              value: null,
              unit: 'mL/min/1.73m²',
              tierCode: null,
              tierLabelZh: null,
              tierLabelEn: null,
              summaryZh: '待补充血清肌酐',
              summaryEn: 'Missing Cr',
              missingInputs: ['serumCreatinine'],
              sourceReferences: [],
            },
            {
              id: 'cockcroft-gault-crcl',
              titleZh: '肌酐清除率 CrCl',
              titleEn: 'CrCl',
              status: 'incomplete',
              value: null,
              unit: 'mL/min',
              tierCode: null,
              tierLabelZh: null,
              tierLabelEn: null,
              summaryZh: '待补充体重与肌酐',
              summaryEn: 'Missing weight & Cr',
              missingInputs: ['weightKg', 'serumCreatinine'],
              sourceReferences: [],
            },
            {
              id: 'precise-dapt',
              titleZh: 'PRECISE-DAPT 出血评分',
              titleEn: 'PRECISE-DAPT',
              status: 'incomplete',
              value: null,
              unit: 'points',
              tierCode: null,
              tierLabelZh: null,
              tierLabelEn: null,
              summaryZh: '待补充血常规与出血史',
              summaryEn: 'Missing CBC',
              missingInputs: ['hemoglobin', 'wbc'],
              sourceReferences: [],
            },
            {
              id: 'ascvd-ldl-target',
              titleZh: 'ASCVD LDL-C 达标评估',
              titleEn: 'ASCVD LDL-C Target',
              status: 'incomplete',
              value: null,
              unit: 'mmol/L',
              tierCode: null,
              tierLabelZh: null,
              tierLabelEn: null,
              summaryZh: '待补充血脂全项',
              summaryEn: 'Missing LDL-C',
              missingInputs: ['ldlCholesterol'],
              sourceReferences: [],
            },
          ],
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
        })
      }
      if (url.pathname.endsWith('/guideline-topics')) {
        return Response.json({
          encounterId: 'enc-1',
          evaluatedAt: '2026-12-23T14:15:00+08:00',
          items: [
            {
              topic: {
                id: 'acs-chest-pain',
                fingerprint: hash64,
                specialty: 'cardiology',
                version: '2026.1',
                titleZh: '急性冠脉综合征 / 胸痛评估',
                titleEn: 'ACS / Chest Pain',
              },
              status: 'available',
              degradedReason: null,
              navigation: '胸痛首诊评估路径',
              population: 'adult',
              missingSources: [],
              patientIndicators: [
                {
                  code: 'bp',
                  labelZh: '诊室血压',
                  labelEn: 'Blood Pressure',
                  status: 'present',
                  valueText: '146/88 mmHg',
                  sourceReference: 'Observation/bp-1',
                  versionId: '1',
                },
              ],
              missingPatientInputs: ['动态肌钙蛋白复查'],
              guidelines: [
                {
                  id: 'g-1',
                  title: '中国冠心病基层诊疗指南',
                  version: '2026',
                  documentType: 'guideline',
                  url: 'https://example.org/guidelines/cad-2026',
                  locator: '第 3 章 §3.1',
                  scope: '成人门诊胸痛评估',
                  publisher: '中华医学会',
                  sourceHash: hash64,
                  text: '劳力性胸闷伴心血管危险因\n素者应行十二导联心电图及肌钙蛋白评估。',
                },
                {
                  id: 'g-2',
                  title: '急诊胸痛分诊专家共识',
                  version: '2025',
                  documentType: 'expert-consensus',
                  url: 'https://example.org/guidelines/chest-pain-2025',
                  locator: '第 2 章 §2.1',
                  scope: '胸痛分诊',
                  publisher: '中华医学会急诊医学分会',
                  sourceHash: hash64,
                  text: '表 2 ACS 的诊断标准\nSTEMI cTn>99th 正常参考值上限。\nUA cTn 阴性，缺血性胸痛。',
                },
              ],
              limitations: ['仅作临床参考，最终由接诊医生结合临床判断。'],
            },
          ],
        })
      }
      return new Response(null, { status: 404 })
    }))

    const user = userEvent.setup()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <OutpatientSpecialtyScoresBody caseId="case-1" locale="zh-CN" scope="scope-1" />
        <OutpatientGuidelineSheet
          activePackTitle="冠心病管理包"
          caseId="case-1"
          locale="zh-CN"
          onOpenChange={vi.fn()}
          open
          scope="scope-1"
        />
      </QueryClientProvider>,
    )

    expect(await screen.findByText('GRACE 风险评分')).toBeTruthy()
    expect(screen.getByText('118 分 · 中危')).toBeTruthy()
    expect(screen.getByText('关键事实：心率 76 /min · 收缩压 146 mmHg')).toBeTruthy()
    const sheet = await screen.findByTestId('outpatient-guideline-sheet')
    expect(sheet.hasAttribute('data-agent-hidden')).toBe(true)
    const resizer = screen.getByTestId('guideline-sheet-resizer')
    expect(resizer.getAttribute('aria-valuemin')).toBe('384')
    expect(await screen.findByText('中国冠心病基层诊疗指南')).toBeTruthy()
    // 首条默认展开且句内断行已合并，第二条默认折叠
    expect(screen.getByTestId('guideline-passage-body-g-1').textContent).toContain('劳力性胸闷伴心血管危险因素者应行十二导联心电图')
    expect(screen.queryByTestId('guideline-passage-body-g-2')).toBeNull()
    // 切换为原始提取文本可逐字查看原换行
    await user.click(screen.getByTestId('guideline-raw-toggle'))
    expect(screen.getByTestId('guideline-passage-body-g-1').textContent).toContain('危险因\n素者')
    // 切回阅读模式后展开第二条，确认无分级列的诊断标准表不渲染「分类 / 证据」表头
    await user.click(screen.getByTestId('guideline-raw-toggle'))
    await user.click(screen.getByTestId('guideline-passage-toggle-g-2'))
    const g2Body = screen.getByTestId('guideline-passage-body-g-2')
    expect(g2Body.textContent).toContain('STEMI cTn>99th 正常参考值上限。')
    expect(g2Body.textContent).not.toContain('分类 / 证据')
    resizer.focus()
    await user.keyboard('{ArrowLeft}')
    await user.click(screen.getByTestId('guideline-sheet-wide-toggle'))
    expect(sheet.getAttribute('data-wide')).toBe('true')
    expect(screen.getByText('动态肌钙蛋白复查')).toBeTruthy()
    // pdfAvailable=false 时不渲染原件 PDF 按钮或 iframe，优雅降级为文本摘录 + 原始提取文本
    expect(screen.queryByTestId('guideline-view-pdf-g-1')).toBeNull()
    expect(screen.queryByTestId('guideline-pdf-iframe-g-1')).toBeNull()
  })

  it('收紧后的表格启发式解析在表注与表后正文出现时退出表格，避免正文误吸入表格', () => {
    const raw = [
      '表 3 降脂治疗推荐',
      '推荐意见',
      '分类',
      '证据级别',
      '建议超高危 ASCVD 患者将 LDL-C 降至 1.4 mmol/L 以下。',
      'I A',
      '注：LDL-C 为低密度脂蛋白胆固醇；ASCVD 为动脉粥样硬化性心血管疾病。',
      '对于合并慢性肾脏病或肝功能异常的患者，应结合基线肝肾功能动态监测肌酶与转氨酶变化。若出现明显肌痛或肌酸激酶显著升高，应及时评估减量或换药方案。',
    ].join('\n')

    const blocks = parseGuidelinePassageBlocks(raw)
    expect(blocks[0]).toEqual({ kind: 'table-title', text: '表 3 降脂治疗推荐' })
    expect(blocks[1]).toEqual({
      kind: 'table',
      rows: [
        {
          text: '建议超高危 ASCVD 患者将 LDL-C 降至 1.4 mmol/L 以下。',
          recClass: 'I',
          evidenceLevel: 'A',
        },
      ],
    })
    expect(blocks[2]).toEqual({
      kind: 'paragraph',
      text: '注：LDL-C 为低密度脂蛋白胆固醇；ASCVD 为动脉粥样硬化性心血管疾病。',
    })
    expect(blocks[3]?.kind).toBe('paragraph')
  })

  it('当 pdfAvailable=true 时经 apiGetBinary + Blob URL 渲染受控原件 PDF iframe（含 #page、no-referrer、data-agent-hidden），切回文本与关闭抽屉彻底卸载并释放 Blob URL', async () => {
    const hash64 = 'b'.repeat(64)
    let blobSeq = 0
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:mock-guideline-pdf-${++blobSeq}`)
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    let failPdfRequest = false
    const requestedPdfUrls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname.endsWith('/guideline-topics')) {
        return Response.json({
          encounterId: 'enc-pdf-1',
          evaluatedAt: '2026-12-23T14:20:00+08:00',
          items: [
            {
              topic: {
                id: 'acs-chest-pain',
                fingerprint: hash64,
                specialty: 'cardiology',
                version: '2026.1',
                titleZh: '急性冠脉综合征 / 胸痛评估',
                titleEn: 'ACS / Chest Pain',
              },
              status: 'available',
              degradedReason: null,
              navigation: '胸痛首诊评估路径',
              population: 'adult',
              missingSources: [],
              patientIndicators: [],
              missingPatientInputs: [],
              guidelines: [
                {
                  id: 'g-pdf-1',
                  sourceId: 'csc-ccs-2024',
                  pageNumber: 12,
                  pdfAvailable: true,
                  title: '慢性冠脉综合征诊断与治疗指南',
                  version: '2024',
                  documentType: 'guideline',
                  url: 'https://example.org/guidelines/ccs-2024.pdf',
                  locator: 'PDF 物理第 12 页；提取文本第 1–8 行',
                  scope: '成人冠心病',
                  publisher: '中华医学会心血管病学分会',
                  sourceHash: hash64,
                  text: '建议所有无禁忌证患者尽早接受阿司匹林抗血小板治疗。',
                },
              ],
              limitations: ['仅作临床参考。'],
            },
          ],
        })
      }
      if (url.pathname.endsWith('/guideline-sources/csc-ccs-2024/pdf')) {
        requestedPdfUrls.push(url.pathname)
        if (failPdfRequest) {
          return Response.json({ error: { code: 'GUIDELINE_PDF_NOT_FOUND', message: '原件不可用' } }, { status: 404 })
        }
        return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]), {
          status: 200,
          headers: { 'content-type': 'application/pdf' },
        })
      }
      return new Response(null, { status: 404 })
    }))

    try {
      const user = userEvent.setup()
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      const { rerender } = render(
        <QueryClientProvider client={client}>
          <OutpatientGuidelineSheet
            activePackTitle="冠心病管理包"
            caseId="case-pdf-1"
            locale="zh-CN"
            onOpenChange={vi.fn()}
            open
            scope="scope-pdf-1"
          />
        </QueryClientProvider>,
      )

      // 宽屏默认经 apiGetBinary 拉取原件并以 Blob URL + #page=12 直渲
      const iframe = await screen.findByTestId('guideline-pdf-iframe-g-pdf-1')
      expect(requestedPdfUrls).toEqual(['/api/his/v1/doctor/cases/case-pdf-1/guideline-sources/csc-ccs-2024/pdf'])
      expect(iframe.tagName).toBe('IFRAME')
      expect(iframe.getAttribute('src')).toBe('blob:mock-guideline-pdf-1#page=12')
      expect(iframe.getAttribute('referrerpolicy')).toBe('no-referrer')
      expect(iframe.hasAttribute('data-agent-hidden')).toBe(true)
      expect(iframe.getAttribute('title')).toContain('第 12 页')
      expect(screen.getByTestId('guideline-view-pdf-g-pdf-1').textContent).toContain('原件版面（第 12 页）')

      // 切回文本摘录 -> iframe 彻底卸载并释放首个 Blob URL
      await user.click(screen.getByTestId('guideline-view-reading-g-pdf-1'))
      expect(screen.queryByTestId('guideline-pdf-iframe-g-pdf-1')).toBeNull()
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-guideline-pdf-1')
      expect(screen.getByTestId('guideline-passage-body-g-pdf-1').textContent).toContain('阿司匹林抗血小板治疗')

      // 切换至原始提取文本 -> 仍无 iframe
      await user.click(screen.getByTestId('guideline-view-raw-g-pdf-1'))
      expect(screen.queryByTestId('guideline-pdf-iframe-g-pdf-1')).toBeNull()
      expect(screen.getByTestId('guideline-passage-body-g-pdf-1').tagName).toBe('BLOCKQUOTE')

      // 模拟原件拉取失败 -> 不渲染空白/错误 iframe，展示明确提示并支持一键回退文本
      failPdfRequest = true
      await user.click(screen.getByTestId('guideline-view-pdf-g-pdf-1'))
      expect(await screen.findByTestId('guideline-pdf-error-g-pdf-1')).toBeTruthy()
      expect(screen.queryByTestId('guideline-pdf-iframe-g-pdf-1')).toBeNull()
      await user.click(screen.getByTestId('guideline-pdf-fallback-g-pdf-1'))
      expect(screen.getByTestId('guideline-passage-body-g-pdf-1').textContent).toContain('阿司匹林抗血小板治疗')

      // 恢复成功后重新切回原件版面 -> 重新挂载新 Blob URL，关闭抽屉彻底卸载并释放
      failPdfRequest = false
      await user.click(screen.getByTestId('guideline-view-pdf-g-pdf-1'))
      expect(await screen.findByTestId('guideline-pdf-iframe-g-pdf-1')).toBeTruthy()
      rerender(
        <QueryClientProvider client={client}>
          <OutpatientGuidelineSheet
            activePackTitle="冠心病管理包"
            caseId="case-pdf-1"
            locale="zh-CN"
            onOpenChange={vi.fn()}
            open={false}
            scope="scope-pdf-1"
          />
        </QueryClientProvider>,
      )
      expect(screen.queryByTestId('guideline-pdf-iframe-g-pdf-1')).toBeNull()
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-guideline-pdf-2')
    } finally {
      createObjectURL.mockRestore()
      revokeObjectURL.mockRestore()
    }
  })
})
