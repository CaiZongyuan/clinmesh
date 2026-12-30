import { clinicalFactLedgerSchema } from '@clinmesh/contracts/clinical-fact-ledger'
import { readClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { ambientViewSchema } from '@clinmesh/contracts/voice'
import type { Page } from '@playwright/test'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { ambientProposalResponder } from '../../server/tests/fixtures/ambient-proposal.ts'
import { persona, startConsultationCase, StubSyntheaProvider } from '../../server/tests/fixtures/consultation.ts'
import { startControlledCloudDictation, startOnPremVoiceProtocols } from '../../server/tests/fixtures/on-prem-voice.ts'
import { expect, test } from './fixtures.ts'
import { pageRoleHeader } from './request-role.ts'
import { openWorkspaceTab } from './workspace-tabs.fixture.ts'

async function openFaceToFaceScribe(page: Page, server?: Awaited<ReturnType<typeof startBrowserServer>>) {
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  if (server !== undefined) {
    await page.addInitScript(() => {
      Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { value: async () => {
        const context = new AudioContext()
        const target = context.createMediaStreamDestination()
        const oscillator = context.createOscillator()
        oscillator.connect(target)
        oscillator.start()
        const track = target.stream.getAudioTracks()[0]!
        const stop = track.stop.bind(track)
        track.stop = () => { stop(); oscillator.stop(); void context.close() }
        return target.stream
      } })
    })
    await page.goto(`${server.origin}/consultation`)
    await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
    await page.getByLabel('账户密码').fill(server.password)
    await button('登录').click()
    await page.getByRole('tab', { name: '待诊', exact: true }).click()
    await page.getByText('张琴', { exact: true }).first().click()
    await button('开始首诊').click()
    await openWorkspaceTab(page, '病历')
  }
  const panel = page.getByTestId('face-to-face-scribe-panel')
  if (!await panel.isVisible()) {
    const expand = button('展开问诊记录')
    if (await expand.isVisible()) await expand.click()
    const switchBtn = page.locator('[data-consultation-pip]').getByRole('button', { name: '真人面对面', exact: true })
    if (await switchBtn.isVisible() && await switchBtn.isEnabled()) {
      await switchBtn.click()
      await page.locator('[data-consultation-pip]').getByRole('button', { name: '确认切换', exact: true }).click()
    }
    await expect(panel).toBeVisible()
  }
  return { button, panel }
}

for (const provider of ['院内','受控云']) test(`${provider}：医生本人同意后听写，隐私暂停零帧，拒绝后仍可口述查体`, async ({ page, webRoot }) => {
  const voice = provider === '院内' ? await startOnPremVoiceProtocols() : await startControlledCloudDictation()
  const server = await startBrowserServer(webRoot, {
    extraEnabledModules: ['clinical-proposal','voice'], syntheaProvider: new StubSyntheaProvider(),
    chatCompletionsProvider: { async completeJson() { return { content: JSON.stringify(persona), model: 'synthetic' } } },
    ...('endpoints' in voice ? {onPremSpeechEndpoints:voice.endpoints,voice:{sttProvider:'funasr' as const,sttEndpointId:'asr'}} : {voice:voice.voice}),
  })
  try {
    await startConsultationCase(server.runtime, server.password, server.origin)
    const { panel } = await openFaceToFaceScribe(page, server)
    const panelButton = (name: string) => panel.getByRole('button', { name, exact: true })
    await panelButton('患者同意开启录音').evaluate(element => (element as HTMLElement).click())
    expect(voice.starts).toBe(0)
    await panelButton('患者同意开启录音').click()
    await expect(panel.getByText('未定稿尾句', { exact: true })).toBeVisible()
    await expect(panel.getByText('院内口述。', { exact: true })).toBeVisible()
    await expect(page.getByTestId('voice-hold-btn')).toHaveCount(0)
    await expect(page.getByTestId('voice-continuous-btn')).toHaveCount(0)
    await panelButton('隐私暂停').click()
    await expect(panelButton('恢复录音')).toBeEnabled()
    const frames = voice.audioFrames
    await page.waitForTimeout(400)
    expect(voice.audioFrames).toBe(frames)
    await panelButton('拒绝录音').click()
    await expect(panelButton('撤回拒绝')).toBeEnabled()
    await page.reload()
    await openWorkspaceTab(page, '病历')
    await openFaceToFaceScribe(page)
    await expect(panelButton('撤回拒绝')).toBeEnabled()
    await expect(panelButton('患者同意开启录音')).toHaveCount(0)
    await expect(panelButton('按住口述')).toHaveCount(0)
    expect(voice.starts).toBe(1)
    // 患者拒绝录音后，不重启录音，仍可通过面对面双说话人快捷录入记录医生口述查体
    await panelButton('医生发言').click()
    await panel.getByRole('checkbox', { name: '标记为医生口述查体', exact: true }).check()
    await panel.getByRole('textbox', { name: '输入面对面原话', exact: true }).fill('听诊双肺呼吸音清。')
    const recorded = page.waitForResponse(response =>
      response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/his/v1/voice/ambient-scribe/manual-segment')
    await panelButton('记录').click()
    expect((await recorded).status()).toBe(200)
    await page.reload()
    await openWorkspaceTab(page, '病历')
    await openFaceToFaceScribe(page)
    await expect(panelButton('撤回拒绝')).toBeEnabled()
    await expect(panel.getByText('听诊双肺呼吸音清。', { exact: true })).toBeVisible()
    expect(voice.starts).toBe(1)

    // 撤回拒绝回到授权状态后，启用面对面「按住口述」：语音帧转写落到目标病历字段，切换焦点字段不串写。
    await panelButton('撤回拒绝').click()
    await expect(panelButton('按住口述')).toBeEnabled()
    await panelButton('按住口述').click()
    await expect(panelButton('按住口述')).toHaveAttribute('aria-pressed', 'true')
    const field = page.locator('textarea[data-dictation-case][id$="physicalExamination"]')
    await expect(field).toHaveValue('分诊生命体征：T 36.5 °C，P 82 次/分，R 18 次/分，BP 162/96 mmHg，SpO₂ 98%。')
    await field.selectText()
    await page.keyboard.down('Alt')
    await page.keyboard.down('Space')
    await expect.poll(() => voice.audioFrames).toBeGreaterThan(frames)
    await page.waitForTimeout(900)
    await page.keyboard.up('Space')
    await page.keyboard.up('Alt')
    await expect(field).toHaveValue('院内口述。未定稿尾句')
    expect(voice.starts).toBe(2)

    await page.getByRole('button', { name: '家族史', exact: true }).press('Enter')
    const other = page.getByLabel('家族史', { exact: true })
    const prior = await other.inputValue()
    const before = voice.audioFrames
    await field.focus()
    await page.keyboard.down('Alt')
    await page.keyboard.down('Space')
    await expect.poll(() => voice.audioFrames).toBeGreaterThan(before + 3)
    await other.focus()
    await page.keyboard.up('Space')
    await page.keyboard.up('Alt')
    await page.waitForTimeout(700)
    await expect(field).toHaveValue('院内口述。未定稿尾句')
    await expect(other).toHaveValue(prior)
  } finally { await server.close(); await voice.close() }
})

for (const exam of [false, true]) test(exam
  ? '#900 口述查体专道原句经中栏对照、追加后才采信'
  : '#900 普通听写原句经中栏采纳，分诊体温独立按原值引用', async ({ page, webRoot }) => {
  const text = exam ? '双肺呼吸音清。' : '一周前开始头晕。'
  let startMs: number | undefined = exam ? undefined : 0
  page.on('websocket', socket => {
    let bytes = 0
    socket.on('framesent', ({ payload }) => {
      if (typeof payload !== 'string') bytes += payload.byteLength
      else if (payload.includes('"exam-boundary"')) startMs = Math.ceil(bytes / 32)
    })
  })
  const voice = await startOnPremVoiceProtocols({ sentence: { text, startMs: () => startMs } })
  const visit = { outpatientCaseId: '', triageObservationId: '' }
  const server = await startBrowserServer(webRoot, {
    extraEnabledModules: ['clinical-proposal', 'voice'], syntheaProvider: new StubSyntheaProvider(),
    chatCompletionsProvider: { async completeJson() { return { content: JSON.stringify(persona), model: 'synthetic' } } },
    onPremSpeechEndpoints: voice.endpoints, voice: { sttProvider: 'funasr', sttEndpointId: 'asr' },
    mockResponder: ambientProposalResponder(visit), mockTokensPerSecond: 10_000,
  })
  try {
    const { outpatientCaseId: caseId, triageObservationId } = await startConsultationCase(server.runtime, server.password, server.origin)
    visit.outpatientCaseId = caseId
    visit.triageObservationId = triageObservationId
    await page.addInitScript(() => localStorage.setItem('clinmesh.llm-settings:v1', JSON.stringify({
      mockMode: true, provider: 'openai-compatible', baseUrl: '', showLiveThinking: true,
      assistant: { modelId: 'clinmesh-mock', reasoningEffort: 'low', thinkingMode: 'auto', localProviderId: null },
      patient: { modelId: 'clinmesh-mock', reasoningEffort: 'off', thinkingMode: 'auto', localProviderId: null },
    })))
    const { panel } = await openFaceToFaceScribe(page, server)
    const panelButton = (name: string) => panel.getByRole('button', { name, exact: true })
    await panelButton('患者同意开启录音').click()
    if (exam) await panelButton('口述查体').click()
    await expect(panel.getByText(text, { exact: true })).toBeVisible()
    await expect(panel.getByText('未定稿尾句', { exact: true })).toBeVisible()
    await expect(panelButton('引用到助手')).toHaveCount(1)
    const read = async (path: string) => {
      const response = await page.request.get(`${server.origin}/api/his/v1/${path}`, {
        headers: await pageRoleHeader(page, server.origin),
      })
      expect(response.status()).toBe(200)
      return response.json()
    }
    const view = ambientViewSchema.parse(await read(`voice/ambient-scribe?caseId=${caseId}`))
    const { sessionId, streamId, seq } = view.segments[0]!
    const endMs = startMs! + 600
    expect(view.segments[0]).toMatchObject({ text, seq: 0, finalized: true, examLane: exam, timing: { status: 'known', startMs, endMs } })
    await panelButton('引用到助手').click()
    await panelButton('隐私暂停').click()
    // 说话人默认选“患者”，口述查体专道的句段仍须标为医生。
    await expect.poll(async () => ambientViewSchema.parse(await read(`voice/ambient-scribe?caseId=${caseId}`)).segments[0]!.speaker)
      .toBe(exam ? 'doctor' : 'patient')
    await page.locator('[data-consultation-pip-collapse]').click()
    const composer = page.locator('#clinician-assistant-composer')
    await expect(composer).toHaveValue(exam ? /口述查体 clinicalNote.physicalExamination/ : /病史相关字段，不得起草查体/)
    const ambientSource = { sessionId, seq, streamId, startMs, endMs }
    expect(await composer.inputValue()).toContain(JSON.stringify({ value: text, ambientSource }))
    await composer.press('Enter')

    const fieldPath = exam ? 'clinicalNote.physicalExamination' : 'clinicalNote.presentIllness'
    const field = page.locator(`[data-changeset-section="record"] [data-changeset-field="${fieldPath}"]`)
    const physical = page.locator('textarea[data-dictation-case][id$="physicalExamination"]')
    const vitals = '分诊生命体征：T 36.5 °C，P 82 次/分，R 18 次/分，BP 162/96 mmHg，SpO₂ 98%。'
    await expect(field).toHaveAttribute('data-changeset-draft-mode', exam ? 'suggestion' : 'fill')
    await field.getByRole('button', { name: '听写' }).click()
    const source = page.getByRole('dialog', { name: '来源' })
    await expect(source.locator('p').first()).toHaveText(`${exam ? '口述查体' : '听写原句'} · 第 1 句 · ${startMs}–${endMs} ms`)
    await expect(source.locator('blockquote')).toHaveText(text)
    await expect(source.getByText(`会话 ${sessionId} · 版本 ${streamId}`, { exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(physical).toHaveValue(vitals)
    const note = async () => readClinicalChangesetResponseSchema.parse(await read(
      `clinical-changesets?subjectKind=outpatient&subjectId=${caseId}`)).changeset!.groups.find(group => group.groupKind === 'clinical-note')!
    const facts = async () => clinicalFactLedgerSchema.parse(await read(`outpatient/cases/${caseId}/clinical-fact-ledger`))
      .facts.filter(fact => fact.provenance.sourceSystemId === 'clinmesh-ambient-scribe')
    const proposed = await note()
    const draft = proposed.agentDrafts.find(entry => entry.fieldPath === fieldPath)!
    expect(draft).toMatchObject({ value: text, ambientSource: { ...ambientSource, text, examLane: exam, finalized: true },
      reportedFactReferences: [{ sourceReference: `AmbientScribeSegment/${sessionId}:${seq}`, sourceVersion: streamId }] })
    const factId = draft.reportedFactReferences![0]!.factId
    if (exam) {
      await expect(field.locator('ins')).toHaveText(text)
      await expect(page.getByTestId(`draft-suggestion-strip-${fieldPath}`)).toContainText(text)
    } else {
      expect(proposed.agentDrafts.map(entry => entry.fieldPath)).not.toContain('clinicalNote.physicalExamination')
      await expect(page.getByLabel('现病史', { exact: true })).toHaveValue(text)
    }
    await expect(page.locator('[data-changeset-sign-bar="true"]')).toHaveCount(0)
    expect(await facts()).toMatchObject([{ factId, eligibleForScoringAndRedLine: false, clinicianVerification: { verified: false } }])
    const confirm = page.getByTestId(`draft-field-actions-${fieldPath}`)
    await confirm.getByRole('button', { name: exam ? '追加' : '采纳', exact: true }).click()
    await expect(field).not.toHaveAttribute('data-changeset-draft-mode', /fill|suggestion/)
    await expect(page.locator('[data-changeset-sign-bar="true"]')).toBeVisible()
    expect(await facts()).toMatchObject([{ factId, eligibleForScoringAndRedLine: true, clinicianVerification: { verified: true } }])
    if (exam) {
      await expect(physical).toHaveValue(`${vitals}\n${text}`)
      expect((await note()).payload.physicalExamination).toBe(`${vitals}\n${text}`)
    } else {
      const measurements = page.getByTestId('physical-exam-measurement-drafts')
      await expect(measurements).toContainText('体温 36.5 °C')
      await expect(measurements).toContainText('来自已记录生命体征')
      const before = await note()
      expect(before.payload.presentIllness).toBe(text)
      expect(before.payload.physicalExamMeasurements).toBeUndefined()
      await measurements.getByRole('button', { name: '采纳', exact: true }).click()
      await expect(measurements).toHaveCount(0)
      expect((await note()).payload.physicalExamMeasurements).toEqual([{
        rowId: 'vital-temp', code: 'temperature', label: '体温', value: 36.5, unit: '°C', sourceReference: `Observation/${triageObservationId}`,
      }])
      await expect(physical).toHaveValue(vitals)
    }
  } finally { await server.close(); await voice.close() }
})

test('面对面切换说话人及停止时，受控云识别的尾段归切换前的说话人', async ({ page, webRoot }) => {
  const voice = await startControlledCloudDictation()
  const server = await startBrowserServer(webRoot, {
    extraEnabledModules: ['clinical-proposal', 'voice'], syntheaProvider: new StubSyntheaProvider(),
    chatCompletionsProvider: { async completeJson() { return { content: JSON.stringify(persona), model: 'synthetic' } } },
    voice: voice.voice,
  })
  try {
    const { outpatientCaseId } = await startConsultationCase(server.runtime, server.password, server.origin)
    const { panel, button } = await openFaceToFaceScribe(page, server)
    await button('患者同意开启录音').click()
    await expect(panel.getByText('未定稿尾句', { exact: true })).toBeVisible()
    await page.locator('[data-consultation-pip-collapse]').click()
    await expect(page.locator('[data-consultation-pill]')).toHaveAttribute('data-recording', 'true')
    await button('展开问诊记录').click()
    await expect(button('隐私暂停')).toBeEnabled()
    expect(voice.starts).toBe(1)
    await button('医生发言').click()
    await expect.poll(() => voice.starts).toBe(2)
    await expect(panel.getByText('未定稿尾句', { exact: true })).toHaveCount(2)
    await panel.getByRole('button', { name: '结束', exact: true }).click()
    await expect(panel.getByText('已结束记录')).toBeVisible()
    const response = await page.request.get(`${server.origin}/api/his/v1/voice/ambient-scribe?caseId=${outpatientCaseId}`, {
      headers: await pageRoleHeader(page, server.origin),
    })
    expect(response.status()).toBe(200)
    const { segments } = ambientViewSchema.parse(await response.json())
    expect(segments.map(({ text, speaker, finalized }) => [text, speaker, finalized])).toEqual([
      ['院内口述。', 'patient', true], ['未定稿尾句', 'patient', false],
      ['院内口述。', 'doctor', true], ['未定稿尾句', 'doctor', false],
    ])
  } finally { await server.close(); await voice.close() }
})

test('助手私语立即暂停面诊，私语不写入面诊或问诊，结束后手动返回原说话人', async ({ page, webRoot }) => {
  const voice = await startControlledCloudDictation()
  const server = await startBrowserServer(webRoot, {
    extraEnabledModules: ['clinical-proposal', 'voice'], syntheaProvider: new StubSyntheaProvider(),
    chatCompletionsProvider: { async completeJson() { return { content: JSON.stringify(persona), model: 'synthetic' } } },
    voice: voice.voice,
  })
  try {
    const { outpatientCaseId } = await startConsultationCase(server.runtime, server.password, server.origin)
    const { panel, button } = await openFaceToFaceScribe(page, server)
    const read = async () => {
      const response = await page.request.get(`${server.origin}/api/his/v1/voice/ambient-scribe?caseId=${outpatientCaseId}`, {
        headers: await pageRoleHeader(page, server.origin),
      })
      expect(response.status()).toBe(200)
      return ambientViewSchema.parse(await response.json())
    }
    await button('医生发言').click()
    await button('患者同意开启录音').click()
    await expect(panel.getByText('未定稿尾句', { exact: true })).toBeVisible()
    await button('助手对话').click()
    const whisper = page.getByTestId('assistant-voice-dictate-btn')
    await whisper.click()
    await expect(page.getByTestId('assistant-voice-listening-banner')).toContainText('未定稿尾句')
    const resume = button('恢复录音')
    await expect(resume).toBeVisible()
    await expect(resume).toBeDisabled()
    await expect.poll(async () => (await read()).segments.map(s => s.speaker)).toEqual(['doctor', 'doctor'])
    await whisper.click()
    await expect(page.getByLabel('向临床助手提问', { exact: true })).toHaveValue('院内口述。 未定稿尾句')
    await expect(resume).toBeEnabled()
    const paused = await read()
    expect(paused.session?.status).toBe('paused')
    expect(paused.segments).toHaveLength(2)
    expect(voice.starts).toBe(2)
    await resume.click()
    await expect(panel.getByText('未定稿尾句', { exact: true })).toHaveCount(2)
    await panel.getByRole('button', { name: '结束', exact: true }).click()
    await expect(panel.getByText('已结束记录')).toBeVisible()
    expect((await read()).segments.map(s => s.speaker)).toEqual(['doctor', 'doctor', 'doctor', 'doctor'])
    expect(voice.starts).toBe(3)
  } finally { await server.close(); await voice.close() }
})
