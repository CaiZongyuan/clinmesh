import type { WebSocketRoute } from '@playwright/test'
import { doctorCaseDetailSchema, doctorQueueSchema } from '@clinmesh/contracts/his'
import { expect, test } from './fixtures.ts'

function syntheticWav(): Buffer {
  const wav = Buffer.alloc(320_044)
  wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(16_000, 24); wav.writeUInt32LE(32_000, 28)
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40)
  return wav
}

test('中立语音在职工问诊、助手输入与设置试听入口完整连通', async ({ page, browserApp }) => {
  await page.addInitScript(() => {
    const originalRevoke = URL.revokeObjectURL.bind(URL)
    const revoked: string[] = []
    Object.defineProperty(window, '__voiceRevokedUrls', { value: revoked })
    URL.revokeObjectURL = url => { revoked.push(url); originalRevoke(url) }
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { value: async () => {
      const context = new AudioContext()
      const destination = context.createMediaStreamDestination()
      const oscillator = context.createOscillator()
      oscillator.connect(destination); oscillator.start()
      for (const track of destination.stream.getTracks()) {
        const stop = track.stop.bind(track)
        track.stop = () => { stop(); oscillator.stop(); void context.close() }
      }
      return destination.stream
    } })
    localStorage.setItem('clinmesh.voice-settings:v1', JSON.stringify({ preferredVoice: 'sambert-zhida-v1', speechRate: 1.3, autoSpeakPatient: false }))
  })
  let detail = doctorCaseDetailSchema.parse({
    registrationNumber: 'CM-VOICE-830', allergies: [], caseId: 'voice-830-case',
    consultation: { turns: [], version: 1 }, encounter: { id: 'voice-830-encounter', status: 'in-progress', versionId: '1' },
    laboratoryRequests: { draftVersion: 0, reportingSupported: true, requests: [] },
    patient: { id: 'voice-830-patient', identifier: 'SYNTHETIC-VOICE-830', name: '语音合成患者', gender: 'male', synthetic: true, versionId: '1' },
    presentation: { chiefComplaint: '合成问诊', summary: '合成问诊', vitalSigns: { temperatureC: 37, pulseBpm: 80,
      respirationBpm: 18, bloodPressure: { systolicMmHg: 120, diastolicMmHg: 80 }, oxygenSaturationPct: 98 } },
    priorFacts: [], status: 'first-visit', taskId: 'voice-830-task', taskVersion: '1',
  })
  await page.route('**/api/his/v1/doctor/queue?*', route => route.fulfill({ json: doctorQueueSchema.parse({
    items: [{ ...detail, encounterId: detail.encounter.id, encounterVersion: '1' }], page: 1, pageSize: 20, total: 1, hasNextPage: false,
  }) }))
  await page.route('**/api/his/v1/doctor/cases/voice-830-case', route => route.fulfill({ json: detail }))
  await page.route('**/api/voice/config', route => route.fulfill({ json: {
    sttProvider: 'server', ttsProvider: 'server', sttAvailable: true, ttsAvailable: true, browserFallbackAllowed: false,
    serverTokenConfigured: true, defaultVoice: 'neutral-voice', sampleRate: 16_000, ttsOptions: [],
    voices: [{ id: 'neutral-voice', nameZh: '通用测试音色', nameEn: 'Neutral Test Voice', gender: 'unknown', ageGroup: 'adult' }],
  } }))
  let currentSocket: WebSocketRoute | undefined
  const controls: string[] = []
  const segments = [
    { id: '1', text: '胸闷两天。', finalized: true, timing: { status: 'known', startMs: 10, endMs: 200 } },
    { id: '2', text: '未定稿尾句', finalized: false, timing: { status: 'unknown' } },
  ]
  await page.routeWebSocket('**/api/voice/stt', socket => {
    currentSocket = socket
    socket.onMessage(data => {
      if (typeof data !== 'string') return
      const message = JSON.parse(data) as { type: string; mode?: string }
      controls.push(message.type)
      if (message.type === 'start') socket.send(JSON.stringify({ type: 'ready', provider: 'server', mode: message.mode, sampleRate: 16_000 }))
      if (message.type === 'commit') socket.send(JSON.stringify({ type: 'final', text: '胸闷两天。未定稿尾句', segments }))
      if (message.type === 'stop') socket.send(JSON.stringify({ type: 'empty' }))
    })
  })
  const asked: string[] = []
  await page.route('**/api/his/v1/encounters/voice-830-encounter/actions/ask-consultation-question', async route => {
    const body = route.request().postDataJSON() as { input: { message: string } }
    asked.push(body.input.message)
    const turn = { id: 'voice-turn', kind: 'text', speaker: 'doctor', messageText: body.input.message,
      recordedAt: '2026-12-10T08:00:00Z', actorId: 'actor-outpatient-doctor', practitionerId: 'practitioner-outpatient-doctor',
      personaRevision: null, reportReference: null, sequence: 1, source: 'doctor-typed' }
    const patientTurn = { ...turn, id: 'voice-patient-turn', speaker: 'patient', source: 'patient-agent', sequence: 2,
      messageText: '这是受控合成回复。', actorId: null, practitionerId: null, personaRevision: 1 }
    detail = doctorCaseDetailSchema.parse({ ...detail, consultation: { turns: [turn, patientTurn], version: 2 } })
    await route.fulfill({ json: { auditId: 'voice-audit', requestId: 'voice-request', effects: [], warnings: [],
      data: { caseId: detail.caseId, consultationVersion: 2, doctorTurn: turn, patientTurn } } })
  })
  const ttsBodies: unknown[] = []
  await page.route('**/api/voice/tts', async route => {
    ttsBodies.push(route.request().postDataJSON())
    await route.fulfill({ body: syntheticWav(), headers: { 'Content-Type': 'audio/wav', 'X-ClinMesh-Voice': 'neutral-voice', 'X-ClinMesh-Voice-Rate': '1' } })
  })

  await page.goto(`${browserApp.origin}/consultation`)
  await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
  await page.getByLabel('账户密码').fill(browserApp.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await expect(page.getByRole('region', { name: '当前患者', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '展开问诊记录', exact: true }).click()
  const hold = page.locator('[data-consultation-pip]').getByTestId('voice-hold-btn')
  await hold.hover(); await page.mouse.down()
  await expect.poll(() => controls.includes('start')).toBe(true)
  currentSocket!.send(JSON.stringify({ type: 'interim', text: '胸闷两天。未定稿尾句', segments }))
  await page.waitForTimeout(700)
  await page.mouse.up()
  await expect.poll(() => asked).toEqual(['胸闷两天。未定稿尾句'])

  await page.getByRole('button', { name: '展开临床助手', exact: true }).click()
  const input = page.getByLabel('向临床助手提问', { exact: true })
  await input.fill('请整理')
  await page.getByTestId('assistant-voice-dictate-btn').click()
  await expect.poll(() => controls.filter(type => type === 'start').length).toBe(2)
  currentSocket!.send(JSON.stringify({ type: 'final', text: '胸闷两天。', segments: [segments[0]] }))
  await expect(input).toHaveValue('请整理 胸闷两天。')
  currentSocket!.send(JSON.stringify({ type: 'interim', text: '未定稿尾句', segments: [segments[1]] }))
  await page.getByTestId('assistant-voice-dictate-btn').click()
  await expect(input).toHaveValue('请整理 胸闷两天。 未定稿尾句')

  await page.goto(`${browserApp.origin}/settings/models`)
  await expect(page.getByLabel('患者合成音色', { exact: true })).toContainText('自动按患者')
  await expect(page.getByText('当前合成服务使用默认语速，不支持调整。', { exact: true })).toBeVisible()
  await page.getByTestId('voice-test-tts-btn').click()
  await expect.poll(() => ttsBodies.length).toBe(1)
  expect(ttsBodies[0]).toEqual({ text: '您好医生，我是合成患者，语音合成与实时转写已就绪。' })
  await expect(page.getByTestId('voice-test-tts-btn')).toContainText('停止试听')
  await page.getByTestId('voice-test-tts-btn').click()
  await expect.poll(() => page.evaluate(() => (window as unknown as { __voiceRevokedUrls: string[] }).__voiceRevokedUrls.length)).toBeGreaterThan(0)
})
