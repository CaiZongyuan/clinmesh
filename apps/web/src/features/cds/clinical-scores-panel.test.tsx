// @vitest-environment jsdom
import { Tabs, TabsList, TabsTrigger } from '@clinmesh/ui/components/tabs'
import { DoctorCasePanel } from '../outpatient/responsive-layout.tsx'
import { useState } from 'react'
import { clinicalRiskAssessmentRecordSchema } from '@clinmesh/contracts/clinical-scores'
import type { DoctorCaseDetail } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildInpatientClinicalScoreRevision,
  buildOutpatientClinicalScoreRevision,
  InpatientVitalsAndScoresDisclosure,
  OutpatientClinicalScoresDisclosure,
} from './clinical-scores-panel.tsx'
import { PatientVitals } from '../outpatient/patient-summary.tsx'
import type { useInpatientWriteIntent } from '../../shell/inpatient-write-intent.ts'
import { clinmeshUiAgentBridge } from '../../shell/ui-agent-bridge.ts'
import { getWorkspaceMessages } from '../../shell/workspace-catalogs.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

async function chooseSelectOption(
  user: ReturnType<typeof userEvent.setup>,
  label: string,
  optionLabel: string,
) {
  await user.click(screen.getByRole('combobox', { name: label }))
  await user.click(await screen.findByRole('option', { name: optionLabel }))
}

describe('ClinicalScoresPanel disclosures', () => {
  it('助手可在评分读取失败后重读，所有请求均只读', async () => {
    const requests: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      requests.push(init?.method ?? 'GET')
      return Response.json({ error: { code: 'OFFLINE', message: '评分暂不可读' } }, { status: 503 })
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(<QueryClientProvider client={client}><OutpatientClinicalScoresDisclosure caseId="retry-case" clinicalRevision="1" encounterId="retry-encounter" encounterVersion="1" locale="zh-CN" readOnly scope="retry" /></QueryClientProvider>)
    try {
      const details = screen.getByText('专病风险评估与临床评分').closest('details')!
      details.open = true
      fireEvent(details, new Event('toggle'))
      await screen.findByRole('button', { name: '重试' })
      expect(requests).toEqual(['GET'])
      expect((await clinmeshUiAgentBridge.act({ steps: [{ ref: '重试', action: 'press' }] })).result.ok).toBe(true)
      await waitFor(() => expect(requests).toEqual(['GET', 'GET']))
    } finally { view.unmount(); client.clear() }
  })

  it.each(['outpatient', 'inpatient'] as const)('%s：不详保存回显，远端更新保留未提交的不详草稿', async kind => {
    const record = clinicalRiskAssessmentRecordSchema.parse({
      effectiveStSegmentDeviation: null, observationId: null, observationVersion: null, provenanceId: null,
      recordedAt: null, recordedBy: null, revision: 0,
      values: { anginaEpisodes24h: null, aspirinUsedLast7Days: null, cardiacArrestOnAdmission: null, killipClass: null, priorBleedingHistory: null, smokingStatus: null, stSegmentDeviation: null },
    })
    const sent: unknown[] = []
    const bundle = () => ({
      encounterId: 'enc-unknown', encounterVersion: '1', evaluatedAt: '2026-10-25T10:00:00Z', riskAssessment: record, vitalSigns: null,
      scores: ['ckd-epi-2021-egfr', 'cockcroft-gault-crcl', 'grace-acs', 'timi-ua-nstemi', 'precise-dapt', 'ascvd-ldl-target'].map(id => ({
        id, missingInputs: ['weightKg'], sourceReferences: [], status: 'incomplete', summaryEn: 'Missing weight', summaryZh: '待补体重',
        tierCode: null, tierLabelEn: null, tierLabelZh: null, titleEn: id, titleZh: id, unit: '分', value: null,
      })),
    })
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      if (init?.method === 'PUT') {
        sent.push(JSON.parse(String(init.body)))
        return Response.json({ auditId: 'audit', requestId: 'request', warnings: [], effects: [], data: { encounterVersion: '1', riskAssessment: record } })
      }
      return Response.json(bundle())
    })
    const mutateAsync = vi.fn(async (command: unknown) => { sent.push(command); return {} })
    const write = { blocked: false, mutation: { isPending: false, mutateAsync, variables: undefined } } as unknown as ReturnType<typeof useInpatientWriteIntent>
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const ui = (revision: string) => <QueryClientProvider client={client}>{kind === 'outpatient'
      ? <OutpatientClinicalScoresDisclosure caseId="case-unknown" clinicalRevision={revision} encounterId="enc-unknown" encounterVersion="1" locale="zh-CN" readOnly={false} scope="unknown" />
      : <InpatientVitalsAndScoresDisclosure admissionId="enc-unknown" canEdit clinicalRevision={revision} encounterVersion="1" latestVitalSigns={undefined} locale="zh-CN" riskAssessment={record} scope={['unknown']} write={write} />}</QueryClientProvider>
    const { rerender } = render(ui('1'))
    const details = screen.getByText('专病风险评估与临床评分').closest('details')!
    details.open = true
    fireEvent(details, new Event('toggle'))
    await waitFor(() => expect((screen.getByRole('combobox', { name: '吸烟状态' }) as HTMLButtonElement).disabled).toBe(false))
    const user = userEvent.setup()
    await chooseSelectOption(user, '吸烟状态', '不详（患者答不清）')
    await chooseSelectOption(user, '24h 心绞痛次数状态', '不详（患者答不清）')
    record.revision = 1
    record.values.smokingStatus = 'never'
    rerender(ui('2'))
    await waitFor(() => expect(screen.getByText(/远端已有更新记录 #1/)).toBeTruthy())
    expect(screen.getByRole('combobox', { name: '吸烟状态' }).textContent).toContain('患者答不清')
    fireEvent.click(screen.getByRole('button', { name: '保存风险评估' }))
    await waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0]).toMatchObject({ input: {
      expectedRevision: 0, fields: { smokingStatus: null, anginaEpisodes24h: null },
      questionnaireAnswers: expect.arrayContaining([{ code: 'smoking-status', presence: 'unknown' }, { code: 'angina-episodes-24h', presence: 'unknown' }]),
    } })
    record.revision = 2
    record.values.smokingStatus = null
    record.questionnaireAnswers = [{ code: 'smoking-status', presence: 'unknown' }, { code: 'angina-episodes-24h', presence: 'unknown' }]
    rerender(ui('3'))
    await waitFor(() => expect(screen.queryByText(/远端已有更新记录/)).toBeNull())
    await waitFor(() => expect(screen.getByRole('combobox', { name: '吸烟状态' }).textContent).toContain('患者答不清'))
    expect(screen.getByRole('combobox', { name: '24h 心绞痛次数状态' }).textContent).toContain('患者答不清')
    client.clear()
  })
  it.each(['outpatient', 'inpatient'] as const)('%s：从实际页签打开风险入口，A→B→A 隔离不详草稿与各自保存结果', async kind => {
    const emptyRecord = () => clinicalRiskAssessmentRecordSchema.parse({
      effectiveStSegmentDeviation: null, observationId: null, observationVersion: null, provenanceId: null, recordedAt: null, recordedBy: null, revision: 0,
      values: { anginaEpisodes24h: null, aspirinUsedLast7Days: null, cardiacArrestOnAdmission: null, killipClass: null, priorBleedingHistory: null, smokingStatus: null, stSegmentDeviation: null },
    })
    const records = { a: emptyRecord(), b: emptyRecord() }
    const sent: Array<{ subject: string; input: unknown }> = []
    const save = (subject: 'a' | 'b', input: { fields: typeof records.a.values; questionnaireAnswers: NonNullable<typeof records.a.questionnaireAnswers> }) => {
      sent.push({ subject, input })
      records[subject] = { ...records[subject], values: input.fields, questionnaireAnswers: input.questionnaireAnswers, revision: records[subject].revision + 1 }
    }
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      const subject = url.includes('/a/') ? 'a' : 'b'
      if (init?.method === 'PUT') {
        save(subject, JSON.parse(String(init.body)).input)
        return Response.json({ auditId: 'audit', requestId: 'request', warnings: [], effects: [], data: { encounterVersion: '1', riskAssessment: records[subject] } })
      }
      return Response.json({ encounterId: subject, encounterVersion: '1', evaluatedAt: '2026-10-25T10:00:00Z', riskAssessment: records[subject], scores: ['ckd-epi-2021-egfr', 'cockcroft-gault-crcl', 'grace-acs', 'timi-ua-nstemi', 'precise-dapt', 'ascvd-ldl-target'].map(id => ({ id, missingInputs: ['weightKg'], sourceReferences: [], status: 'incomplete', summaryEn: 'Missing weight', summaryZh: '待补体重', tierCode: null, tierLabelEn: null, tierLabelZh: null, titleEn: id, titleZh: id, unit: '分', value: null })), vitalSigns: null })
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    function Workbench() {
      const [subject, setSubject] = useState<'a' | 'b'>('a')
      const write = { blocked: false, mutation: { isPending: false, variables: undefined, mutateAsync: async (command: { input: Parameters<typeof save>[1] & { admissionId: 'a' | 'b' } }) => { save(command.input.admissionId, command.input); setSubject(command.input.admissionId); await client.invalidateQueries(); return {} } } } as unknown as ReturnType<typeof useInpatientWriteIntent>
      return <QueryClientProvider client={client}>
        <button onClick={() => setSubject('a')}>患者 A</button><button onClick={() => setSubject('b')}>患者 B</button>
        {kind === 'outpatient' ? <Tabs defaultValue="record">
          <TabsList><TabsTrigger value="record">病历记录</TabsTrigger><TabsTrigger value="diagnosis">诊断</TabsTrigger></TabsList>
          <DoctorCasePanel value="record">病历内容</DoctorCasePanel>
          <DoctorCasePanel keepMounted value="diagnosis"><OutpatientClinicalScoresDisclosure key={subject} caseId={subject} clinicalRevision={String(records[subject].revision)} encounterId={subject} encounterVersion="1" locale="zh-CN" readOnly={false} scope="isolation" /></DoctorCasePanel>
        </Tabs> : <InpatientVitalsAndScoresDisclosure key={subject} admissionId={subject} canEdit clinicalRevision={String(records[subject].revision)} encounterVersion="1" latestVitalSigns={undefined} locale="zh-CN" riskAssessment={records[subject]} scope={['isolation']} write={write} />}
      </QueryClientProvider>
    }
    render(<Workbench />)
    const user = userEvent.setup()
    const open = async () => {
      if (kind === 'outpatient') await user.click(screen.getByRole('tab', { name: '诊断' }))
      const details = screen.getByText('专病风险评估与临床评分').closest('details')!
      details.open = true
      fireEvent(details, new Event('toggle'))
      await waitFor(() => expect(screen.getByRole('combobox', { name: '吸烟状态' })).toHaveProperty('disabled', false))
    }
    if (kind === 'outpatient') expect(screen.queryByRole('combobox', { name: '吸烟状态' })).toBeNull()
    await open()
    await chooseSelectOption(user, '吸烟状态', '不详（患者答不清）')
    await chooseSelectOption(user, '24h 心绞痛次数状态', '不详（患者答不清）')
    await user.click(screen.getByRole('button', { name: '患者 B' }))
    await open()
    expect(screen.getByRole('combobox', { name: '吸烟状态' }).textContent).toContain('未记录')
    await chooseSelectOption(user, '吸烟状态', '从不吸烟')
    await chooseSelectOption(user, '24h 心绞痛次数状态', '明确次数')
    await user.click(screen.getByRole('button', { name: '保存风险评估' }))
    await waitFor(() => expect(records.b.revision).toBe(1))
    expect(records.a.revision).toBe(0)
    await user.click(screen.getByRole('button', { name: '患者 A' }))
    await open()
    expect(screen.getByRole('combobox', { name: '吸烟状态' }).textContent).toContain('未记录')
    await chooseSelectOption(user, '吸烟状态', '不详（患者答不清）')
    await chooseSelectOption(user, '24h 心绞痛次数状态', '不详（患者答不清）')
    await user.click(screen.getByRole('button', { name: '保存风险评估' }))
    await waitFor(() => expect(records.a.revision).toBe(1))
    for (const subject of ['b', 'a'] as const) {
      await user.click(screen.getByRole('button', { name: `患者 ${subject.toUpperCase()}` }))
      await open()
      expect(screen.getByRole('combobox', { name: '吸烟状态' }).textContent).toContain(subject === 'a' ? '患者答不清' : '从不吸烟')
      expect(screen.getByRole('combobox', { name: '24h 心绞痛次数状态' }).textContent).toContain(subject === 'a' ? '患者答不清' : '明确次数')
    }
    expect(sent).toHaveLength(2)
    expect(records.b.values.anginaEpisodes24h).toBe(0)
    expect(records.a.questionnaireAnswers).toContainEqual({ code: 'smoking-status', presence: 'unknown' })
    client.clear()
  })

  it('does not fetch clinical-scores while collapsed, then renders complete/incomplete badges and saves tri-state risk assessment on expand', async () => {
    const calls: Array<{ body?: unknown; method: string; url: string }> = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      calls.push({ body, method, url })
      if (method === 'GET' && url.endsWith('/api/his/v1/doctor/cases/case-1/clinical-scores')) {
        return Response.json({
          encounterId: 'enc-1',
          encounterVersion: '3',
          evaluatedAt: '2026-10-25T10:00:00+08:00',
          riskAssessment: {
            effectiveStSegmentDeviation: {
              source: 'ecg-report',
              sourceReference: 'DiagnosticReport/ecg-1',
              value: true,
              versionId: '1',
            },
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
              killipClass: null,
              priorBleedingHistory: null,
              smokingStatus: null,
              stSegmentDeviation: null,
            },
          },
          scores: [
            {
              id: 'ckd-epi-2021-egfr',
              missingInputs: [],
              sourceReferences: [{ label: '血清肌酐', reference: 'Observation/scr-1', versionId: '1' }],
              status: 'complete',
              summaryEn: '88.2 mL/min/1.73m2 · G2',
              summaryZh: '88.2 mL/min/1.73m2 · G2 轻度下降',
              tierCode: 'G2',
              tierLabelEn: 'G2',
              tierLabelZh: 'G2 轻度下降',
              titleEn: 'CKD-EPI 2021 eGFR',
              titleZh: 'CKD-EPI 2021 估算肾小球滤过率 (eGFR)',
              unit: 'mL/min/1.73m2',
              value: 88.2,
            },
            ...(['cockcroft-gault-crcl', 'grace-acs', 'timi-ua-nstemi', 'precise-dapt', 'ascvd-ldl-target'] as const).map(id => ({
              id,
              missingInputs: ['weightKg'],
              sourceReferences: [],
              status: 'incomplete' as const,
              summaryEn: 'Missing required inputs: Body weight (kg)',
              summaryZh: '待补齐：体重 (kg)',
              tierCode: null,
              tierLabelEn: null,
              tierLabelZh: null,
              titleEn: id,
              titleZh: id,
              unit: '分',
              value: null,
            })),
          ],
          vitalSigns: null,
        })
      }
      if (method === 'PUT' && url.endsWith('/api/his/v1/encounters/enc-1/risk-assessment')) {
        return Response.json({
          auditId: 'audit-1',
          data: {
            encounterVersion: '3',
            riskAssessment: {
              effectiveStSegmentDeviation: null,
              observationId: 'obs-1',
              observationVersion: '1',
              provenanceId: 'prov-1',
              recordedAt: '2026-10-25T10:05:00+08:00',
              recordedBy: 'actor-1',
              revision: 1,
              values: {
                anginaEpisodes24h: null,
                aspirinUsedLast7Days: null,
                cardiacArrestOnAdmission: null,
                killipClass: 'II',
                priorBleedingHistory: null,
                smokingStatus: 'current',
                stSegmentDeviation: null,
              },
            },
          },
          effects: [],
          requestId: 'req-1',
          warnings: [],
        })
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`)
    })

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries')
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <OutpatientClinicalScoresDisclosure
          caseId="case-1"
          clinicalRevision="rev-1"
          encounterId="enc-1"
          encounterVersion="3"
          locale="zh-CN"
          readOnly={false}
          scope="scope-1"
        />
      </QueryClientProvider>,
    )

    expect(calls).toHaveLength(0)

    const details = screen.getByText('专病风险评估与临床评分').closest('details')!
    details.open = true
    fireEvent(details, new Event('toggle'))

    await waitFor(() => {
      expect(screen.getByText('88.2 mL/min/1.73m2 · G2 轻度下降')).toBeTruthy()
    })
    expect(screen.getAllByText('待补齐：体重 (kg)').length).toBe(5)
    expect(screen.getByText(/DiagnosticReport\/ecg-1#1/)).toBeTruthy()

    const user = userEvent.setup()
    await chooseSelectOption(user, 'Killip 分级', 'Killip II')
    await chooseSelectOption(user, '吸烟状态', '当前吸烟')
    const saveRiskButton = screen.getByRole('button', { name: '保存风险评估' })
    expect(saveRiskButton.getAttribute('data-agent-confirm')).toBe('保存风险评估')
    fireEvent.click(saveRiskButton)

    await waitFor(() => {
      expect(calls.some(call => call.method === 'PUT')).toBe(true)
    })
    const putCall = calls.find(call => call.method === 'PUT')!
    expect(putCall.body).toEqual({
      expectedVersions: { 'Encounter/enc-1': '3' },
      input: {
        questionnaireAnswers: [
          { code: 'killip-class', textValue: 'II' },
          { code: 'cardiac-arrest-on-admission', textValue: null },
          { code: 'angina-episodes-24h', textValue: null },
          { code: 'st-segment-deviation', textValue: null },
          { code: 'aspirin-used-last-7-days', textValue: null },
          { code: 'smoking-status', textValue: 'current' },
          { code: 'family-history-premature-cad', textValue: null },
          { code: 'known-coronary-stenosis-ge-50', textValue: null },
          { code: 'prior-bleeding-history', textValue: null },
        ],
        expectedRevision: 0,
        fields: {
          anginaEpisodes24h: null,
          aspirinUsedLast7Days: null,
          cardiacArrestOnAdmission: null,
          familyHistoryPrematureCad: null,
          killipClass: 'II',
          knownCoronaryStenosisGe50: null,
          priorBleedingHistory: null,
          smokingStatus: 'current',
          stSegmentDeviation: null,
        },
      },
    })
    expect(invalidateSpy).toHaveBeenCalledWith(expect.objectContaining({ predicate: expect.any(Function) }))

    // Updating clinicalRevision while expanded automatically refetches clinical-scores
    const getCountBefore = calls.filter(call => call.method === 'GET').length
    rerender(
      <QueryClientProvider client={client}>
        <OutpatientClinicalScoresDisclosure
          caseId="case-1"
          clinicalRevision="rev-2"
          encounterId="enc-1"
          encounterVersion="3"
          locale="zh-CN"
          readOnly={false}
          scope="scope-1"
        />
      </QueryClientProvider>,
    )
    await waitFor(() => {
      expect(calls.filter(call => call.method === 'GET').length).toBeGreaterThan(getCountBefore)
    })

    // Switching directly between two cached cases with identical revision (both 0) must reset unsaved/prior case form values
    await chooseSelectOption(user, 'Killip 分级', 'Killip IV')
    expect(screen.getByRole('combobox', { name: 'Killip 分级' }).textContent).toContain('Killip IV')
    rerender(
      <QueryClientProvider client={client}>
        <OutpatientClinicalScoresDisclosure
          caseId="case-2"
          clinicalRevision="rev-1"
          encounterId="enc-2"
          encounterVersion="1"
          locale="zh-CN"
          readOnly={false}
          scope="scope-1"
        />
      </QueryClientProvider>,
    )
    expect(screen.getByRole('combobox', { name: 'Killip 分级' }).textContent).toContain('未记录')
    expect((screen.getByRole('combobox', { name: 'Killip 分级' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('records inpatient nursing vital signs and risk assessment via InpatientVitalsAndScoresDisclosure and localizes PatientVitals weight/height', async () => {
    const mutateAsync = vi.fn().mockResolvedValue({})
    const write = {
      blocked: false,
      mutation: { isPending: false, mutateAsync, variables: undefined },
    } as unknown as ReturnType<typeof useInpatientWriteIntent>

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/api/his/v1/inpatient/admissions/adm-1/clinical-scores')) {
        return Response.json({
          encounterId: 'adm-1',
          encounterVersion: '2',
          evaluatedAt: '2026-10-25T10:00:00+08:00',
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
              killipClass: null,
              priorBleedingHistory: null,
              smokingStatus: null,
              stSegmentDeviation: null,
            },
          },
          scores: (['ckd-epi-2021-egfr', 'cockcroft-gault-crcl', 'grace-acs', 'timi-ua-nstemi', 'precise-dapt', 'ascvd-ldl-target'] as const).map(id => ({
            id,
            missingInputs: ['serumCreatinine'],
            sourceReferences: [],
            status: 'incomplete' as const,
            summaryEn: 'Missing serum creatinine',
            summaryZh: '待补齐：血清肌酐',
            tierCode: null,
            tierLabelEn: null,
            tierLabelZh: null,
            titleEn: id,
            titleZh: id,
            unit: '分',
            value: null,
          })),
          vitalSigns: null,
        })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <InpatientVitalsAndScoresDisclosure
          admissionId="adm-1"
          canEdit={true}
          encounterVersion="2"
          latestVitalSigns={undefined}
          locale="zh-CN"
          riskAssessment={undefined}
          scope={['inpatient', 'ws-1', 'ep-1', 'role-1']}
          write={write}
        />
        <PatientVitals
          detail={{
            presentation: {
              vitalSigns: {
                bloodPressure: { diastolicMmHg: 80, systolicMmHg: 128 },
                heightCm: 174,
                oxygenSaturationPct: 98,
                pulseBpm: 76,
                respirationBpm: 18,
                temperatureC: 36.7,
                weightKg: 71.5,
              },
            },
          } as unknown as DoctorCaseDetail}
          messages={getWorkspaceMessages('en-US')}
        />
      </QueryClientProvider>,
    )

    expect(screen.getByText('Weight (kg)')).toBeTruthy()
    expect(screen.getByText('Height (cm)')).toBeTruthy()
    expect(screen.getByText('71.5')).toBeTruthy()
    expect(screen.getByText('174')).toBeTruthy()

    const vitalsDetails = screen.getByText('护理生命体征').closest('details')!
    vitalsDetails.open = true
    // First save is disabled until required vital measurements are explicitly entered (never prefilled with fabricated normals)
    const recordVitalsButton = screen.getByRole('button', { name: '记录生命体征' }) as HTMLButtonElement
    expect(recordVitalsButton.getAttribute('data-agent-confirm')).toBe('记录生命体征')
    expect(recordVitalsButton.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('体温 (°C)'), { target: { value: '36.8' } })
    fireEvent.change(screen.getByLabelText('心率 (次/分)'), { target: { value: '76' } })
    fireEvent.change(screen.getByLabelText('呼吸 (次/分)'), { target: { value: '18' } })
    fireEvent.change(screen.getByLabelText('血氧 (%)'), { target: { value: '98' } })
    fireEvent.change(screen.getByLabelText('收缩压 (mmHg)'), { target: { value: '126' } })
    fireEvent.change(screen.getByLabelText('舒张压 (mmHg)'), { target: { value: '78' } })
    fireEvent.change(screen.getByLabelText('体重 (kg，选填)'), { target: { value: '75' } })
    fireEvent.change(screen.getByLabelText('身高 (cm，选填)'), { target: { value: '176' } })
    fireEvent.click(screen.getByRole('button', { name: '记录生命体征' }))

    await waitFor(() => {
      expect(mutateAsync).toHaveBeenCalledWith(expect.objectContaining({
        input: expect.objectContaining({
          admissionId: 'adm-1',
          encounterVersion: '2',
          expectedRevision: 0,
          heightCm: 176,
          weightKg: 75,
        }),
        operation: 'inpatient.vital-signs.record',
      }))
    })

    const scoresDetails = screen.getByText('专病风险评估与临床评分').closest('details')!
    scoresDetails.open = true
    fireEvent(scoresDetails, new Event('toggle'))
    await waitFor(() => {
      expect(screen.getAllByText('待补齐：血清肌酐')).toHaveLength(6)
    })

    const user = userEvent.setup()
    await user.click(screen.getByRole('combobox', { name: '既往自发性出血史' }))
    const spontaneousOption = await screen.findByRole('option', { name: '有自发性出血（需医疗救治/干预）' })
    expect(spontaneousOption).toBeTruthy()
    await user.click(spontaneousOption)
    const inpatientSaveRiskButton = screen.getByRole('button', { name: '保存风险评估' })
    expect(inpatientSaveRiskButton.getAttribute('data-agent-confirm')).toBe('保存风险评估')
    fireEvent.click(inpatientSaveRiskButton)
    await waitFor(() => {
      expect(mutateAsync).toHaveBeenCalledWith(expect.objectContaining({
        input: expect.objectContaining({
          admissionId: 'adm-1',
          expectedRevision: 0,
          fields: expect.objectContaining({ priorBleedingHistory: 'spontaneous' }),
        }),
        operation: 'inpatient.risk-assessment.record',
      }))
    })
  })

  it('preserves dirty risk edits and base expectedRevision across background remote revisions so CAS conflicts are surfaced', async () => {
    let remoteRevision = 1
    let remoteKillip: 'I' | 'III' = 'I'
    const putBodies: unknown[] = []

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      if (method === 'GET' && url.endsWith('/api/his/v1/doctor/cases/case-cas/clinical-scores')) {
        return Response.json({
          encounterId: 'enc-cas',
          encounterVersion: '3',
          evaluatedAt: '2026-10-25T10:00:00+08:00',
          riskAssessment: {
            effectiveStSegmentDeviation: null,
            observationId: `obs-${remoteRevision}`,
            observationVersion: String(remoteRevision),
            provenanceId: `prov-${remoteRevision}`,
            recordedAt: '2026-10-25T10:00:00+08:00',
            recordedBy: 'actor-other',
            revision: remoteRevision,
            values: {
              anginaEpisodes24h: null,
              aspirinUsedLast7Days: null,
              cardiacArrestOnAdmission: null,
              familyHistoryPrematureCad: null,
              killipClass: remoteKillip,
              knownCoronaryStenosisGe50: null,
              priorBleedingHistory: null,
              smokingStatus: null,
              stSegmentDeviation: null,
            },
          },
          scores: (['ckd-epi-2021-egfr', 'cockcroft-gault-crcl', 'grace-acs', 'timi-ua-nstemi', 'precise-dapt', 'ascvd-ldl-target'] as const).map(id => ({
            id,
            missingInputs: ['serumCreatinine'],
            sourceReferences: [],
            status: 'incomplete' as const,
            summaryEn: 'Missing serum creatinine',
            summaryZh: '待补齐：血清肌酐',
            tierCode: null,
            tierLabelEn: null,
            tierLabelZh: null,
            titleEn: id,
            titleZh: id,
            unit: '分',
            value: null,
          })),
          vitalSigns: null,
        })
      }
      if (method === 'PUT' && url.endsWith('/api/his/v1/encounters/enc-cas/risk-assessment')) {
        putBodies.push(JSON.parse(String(init?.body)))
        return new Response(
          JSON.stringify({
            error: {
              code: 'REVISION_CONFLICT',
              details: {},
              message: '风险评估已被并发更新，请刷新后重试',
              requestId: 'req-conflict',
              retryable: false,
            },
          }),
          { headers: { 'content-type': 'application/json' }, status: 409 },
        )
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`)
    })

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <OutpatientClinicalScoresDisclosure
          caseId="case-cas"
          clinicalRevision="rev-1"
          encounterId="enc-cas"
          encounterVersion="3"
          locale="zh-CN"
          readOnly={false}
          scope="scope-1"
        />
      </QueryClientProvider>,
    )

    const details = screen.getByText('专病风险评估与临床评分').closest('details')!
    details.open = true
    fireEvent(details, new Event('toggle'))
    const user = userEvent.setup()
    await waitFor(() => {
      expect(screen.getByRole('combobox', { name: 'Killip 分级' }).textContent).toContain('Killip I')
    })

    // Clinician edits Killip I -> II locally (dirty = true, baseRevision = 1)
    await chooseSelectOption(user, 'Killip 分级', 'Killip II')
    expect(screen.getByRole('combobox', { name: 'Killip 分级' }).textContent).toContain('Killip II')

    // Another clinician saves revision 2 (Killip III) and triggers background refetch
    remoteRevision = 2
    remoteKillip = 'III'
    rerender(
      <QueryClientProvider client={client}>
        <OutpatientClinicalScoresDisclosure
          caseId="case-cas"
          clinicalRevision="rev-2"
          encounterId="enc-cas"
          encounterVersion="3"
          locale="zh-CN"
          readOnly={false}
          scope="scope-1"
        />
      </QueryClientProvider>,
    )

    await waitFor(() => {
      expect(screen.getByText(/远端已有更新记录 #2/)).toBeTruthy()
    })
    // Unsaved dirty draft Killip II is preserved rather than clobbered with III
    expect(screen.getByRole('combobox', { name: 'Killip 分级' }).textContent).toContain('Killip II')

    // Clicking Save submits base expectedRevision: 1 so backend CAS surfaces 409 conflict
    fireEvent.click(screen.getByRole('button', { name: '保存风险评估' }))
    await waitFor(() => {
      expect(putBodies).toHaveLength(1)
    })
    expect(putBodies[0]).toMatchObject({
      input: {
        expectedRevision: 1,
        fields: expect.objectContaining({ killipClass: 'II' }),
      },
    })
    await waitFor(() => {
      expect(screen.getByText(/当前业务状态或前置条件不满足/)).toBeTruthy()
    })

    // Clinician can explicitly discard stale draft to sync remote #2 and clear the conflict alert
    fireEvent.click(screen.getByRole('button', { name: '放弃草稿并同步' }))
    expect(screen.getByRole('combobox', { name: 'Killip 分级' }).textContent).toContain('Killip III')
    await waitFor(() => {
      expect(screen.queryByText(/当前业务状态或前置条件不满足/)).toBeNull()
    })
  })

  it('preserves dirty nursing vital-sign edits and base expectedRevision across concurrent revisions', async () => {
    const mutateAsync = vi.fn().mockResolvedValue({})
    const write = {
      blocked: false,
      mutation: { isPending: false, mutateAsync, reset: vi.fn(), variables: undefined },
    } as unknown as ReturnType<typeof useInpatientWriteIntent>

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <InpatientVitalsAndScoresDisclosure
          admissionId="adm-cas"
          canEdit
          encounterVersion="2"
          latestVitalSigns={{
            bloodPressure: { diastolicMmHg: 78, systolicMmHg: 122 },
            observationId: 'obs-v1',
            observationVersion: '1',
            oxygenSaturationPct: 98,
            provenanceId: 'prov-v1',
            pulseBpm: 72,
            recordedAt: '2026-10-25T09:00:00+08:00',
            recordedBy: 'nurse-1',
            respirationBpm: 16,
            revision: 1,
            temperatureC: 36.5,
          }}
          locale="zh-CN"
          riskAssessment={undefined}
          scope={['inpatient']}
          write={write}
        />
      </QueryClientProvider>,
    )

    const vitalsDetails = screen.getByText('护理生命体征').closest('details')!
    vitalsDetails.open = true

    fireEvent.change(screen.getByLabelText('心率 (次/分)'), { target: { value: '96' } })
    expect((screen.getByLabelText('心率 (次/分)') as HTMLInputElement).value).toBe('96')

    // Another nurse records revision 2 (pulse 84) while local draft is dirty
    rerender(
      <QueryClientProvider client={client}>
        <InpatientVitalsAndScoresDisclosure
          admissionId="adm-cas"
          canEdit
          encounterVersion="2"
          latestVitalSigns={{
            bloodPressure: { diastolicMmHg: 80, systolicMmHg: 130 },
            observationId: 'obs-v2',
            observationVersion: '1',
            oxygenSaturationPct: 97,
            provenanceId: 'prov-v2',
            pulseBpm: 84,
            recordedAt: '2026-10-25T09:10:00+08:00',
            recordedBy: 'nurse-2',
            respirationBpm: 18,
            revision: 2,
            temperatureC: 36.7,
          }}
          locale="zh-CN"
          riskAssessment={undefined}
          scope={['inpatient']}
          write={write}
        />
      </QueryClientProvider>,
    )

    expect(screen.getByText(/远端已有更新生命体征 #2/)).toBeTruthy()
    expect((screen.getByLabelText('心率 (次/分)') as HTMLInputElement).value).toBe('96')

    // Submitting sends base expectedRevision: 1 (not 2) so backend CAS detects the conflict
    fireEvent.click(screen.getByRole('button', { name: '记录生命体征' }))
    await waitFor(() => {
      expect(mutateAsync).toHaveBeenCalledWith(expect.objectContaining({
        input: expect.objectContaining({
          admissionId: 'adm-cas',
          expectedRevision: 1,
          pulseBpm: 96,
        }),
        operation: 'inpatient.vital-signs.record',
      }))
    })

    // Nurse can explicitly discard draft to sync remote #2
    fireEvent.click(screen.getByRole('button', { name: '放弃体征草稿并同步' }))
    expect((screen.getByLabelText('心率 (次/分)') as HTMLInputElement).value).toBe('84')
  })

  it('advances outpatient clinical score revision when a 12-lead ECG examination report arrives even if base revision is unchanged', () => {
    const beforeReport = buildOutpatientClinicalScoreRevision({
      examinationRequests: {
        requests: [
          {
            id: 'exam-1',
            report: undefined,
            status: 'requested',
            version: 1,
          } as unknown as NonNullable<DoctorCaseDetail['examinationRequests']>['requests'][number],
        ],
      } as unknown as DoctorCaseDetail['examinationRequests'],
    }, 'rev-static')
    const afterReport = buildOutpatientClinicalScoreRevision({
      examinationRequests: {
        requests: [
          {
            id: 'exam-1',
            report: { diagnosticReportId: 'dr-ecg-1', diagnosticReportVersion: '1' },
            status: 'reported',
            version: 2,
          } as unknown as NonNullable<DoctorCaseDetail['examinationRequests']>['requests'][number],
        ],
      } as unknown as DoctorCaseDetail['examinationRequests'],
    }, 'rev-static')
    expect(afterReport).not.toBe(beforeReport)
  })

  it('refetches open inpatient clinical scores when a laboratory or 12-lead ECG report arrives', async () => {
    const baseInput = {
      chargesCount: 1,
      diagnosisRevision: 1,
      executions: [],
      orders: [],
      surgeries: undefined,
    }
    const revBeforeReport = buildInpatientClinicalScoreRevision({
      ...baseInput,
      investigations: {
        examinationRequests: [{ id: 'ecg-req-1', status: 'accepted', version: 1 }],
        imagingRequests: [],
        laboratoryRequests: [{ id: 'lab-req-1', status: 'in-progress', version: 1 }],
      },
    })
    const revAfterReport = buildInpatientClinicalScoreRevision({
      ...baseInput,
      investigations: {
        examinationRequests: [
          {
            id: 'ecg-req-1',
            report: { diagnosticReportId: 'dr-ecg-inp-1', diagnosticReportVersion: '1' },
            status: 'reported',
            version: 2,
          },
        ],
        imagingRequests: [],
        laboratoryRequests: [
          {
            id: 'lab-req-1',
            report: { diagnosticReportId: 'dr-lab-inp-1', diagnosticReportVersion: '1' },
            status: 'reported',
            version: 2,
          },
        ],
      },
    })
    expect(revAfterReport).not.toBe(revBeforeReport)
    const revBeforeSurgeryExec = buildInpatientClinicalScoreRevision({
      ...baseInput,
      surgeries: { executions: [], inProgress: [], requests: [{ id: 'sreq-1', status: 'ready', version: 1 }] },
    })
    const revDuringSurgery = buildInpatientClinicalScoreRevision({
      ...baseInput,
      surgeries: { executions: [], inProgress: [{ id: 'sexec-1', requestId: 'sreq-1' }], requests: [{ id: 'sreq-1', status: 'ready', version: 1 }] },
    })
    const revAfterSurgeryExec = buildInpatientClinicalScoreRevision({
      ...baseInput,
      surgeries: { executions: [{ id: 'sexec-1' }], inProgress: [], requests: [{ id: 'sreq-1', status: 'completed', version: 2 }] },
    })
    expect(revDuringSurgery).not.toBe(revBeforeSurgeryExec)
    expect(revAfterSurgeryExec).not.toBe(revDuringSurgery)

    let scoreReads = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/api/his/v1/inpatient/admissions/adm-rep/clinical-scores')) {
        scoreReads += 1
        return Response.json({
          encounterId: 'adm-rep',
          encounterVersion: '1',
          evaluatedAt: '2026-10-25T10:00:00+08:00',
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
              killipClass: null,
              priorBleedingHistory: null,
              smokingStatus: null,
              stSegmentDeviation: null,
            },
          },
          scores: (['ckd-epi-2021-egfr', 'cockcroft-gault-crcl', 'grace-acs', 'timi-ua-nstemi', 'precise-dapt', 'ascvd-ldl-target'] as const).map(id =>
            id === 'ckd-epi-2021-egfr' && scoreReads >= 2
              ? {
                  id,
                  missingInputs: [],
                  sourceReferences: [],
                  status: 'complete' as const,
                  summaryEn: '88 mL/min/1.73m²',
                  summaryZh: '88 mL/min/1.73m² · G2',
                  tierCode: 'G2',
                  tierLabelEn: 'G2',
                  tierLabelZh: 'G2',
                  titleEn: id,
                  titleZh: id,
                  unit: 'mL/min/1.73m²',
                  value: 88,
                }
              : {
                  id,
                  missingInputs: ['serumCreatinine'],
                  sourceReferences: [],
                  status: 'incomplete' as const,
                  summaryEn: 'Missing serum creatinine',
                  summaryZh: '待补齐：血清肌酐',
                  tierCode: null,
                  tierLabelEn: null,
                  tierLabelZh: null,
                  titleEn: id,
                  titleZh: id,
                  unit: '分',
                  value: null,
                },
          ),
          vitalSigns: null,
        })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const write = {
      blocked: false,
      mutation: { isPending: false, mutateAsync: vi.fn(), variables: undefined },
    } as unknown as ReturnType<typeof useInpatientWriteIntent>
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <InpatientVitalsAndScoresDisclosure
          admissionId="adm-rep"
          canEdit={true}
          clinicalRevision={revBeforeReport}
          encounterVersion="1"
          latestVitalSigns={undefined}
          locale="zh-CN"
          riskAssessment={undefined}
          scope={['inpatient', 'ws-1', 'ep-1', 'role-1']}
          write={write}
        />
      </QueryClientProvider>,
    )

    const scoresDetails = screen.getByText('专病风险评估与临床评分').closest('details')!
    scoresDetails.open = true
    fireEvent(scoresDetails, new Event('toggle'))
    await waitFor(() => expect(scoreReads).toBe(1))

    rerender(
      <QueryClientProvider client={client}>
        <InpatientVitalsAndScoresDisclosure
          admissionId="adm-rep"
          canEdit={true}
          clinicalRevision={revAfterReport}
          encounterVersion="1"
          latestVitalSigns={undefined}
          locale="zh-CN"
          riskAssessment={undefined}
          scope={['inpatient', 'ws-1', 'ep-1', 'role-1']}
          write={write}
        />
      </QueryClientProvider>,
    )
    await waitFor(() => expect(scoreReads).toBe(2))
    await waitFor(() => expect(screen.getByText('88 mL/min/1.73m² · G2')).toBeTruthy())
  })
})
