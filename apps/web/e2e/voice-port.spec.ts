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
  const hold = page.locator('[data-consultation-pip]').getByTestId('voice-continuous-btn')
  await hold.hover(); await page.mouse.down()
  await expect.poll(() => controls.includes('start')).toBe(true)
  currentSocket!.send(JSON.stringify({ type: 'interim', text: '胸闷两天。未定稿尾句', segments }))
  await page.waitForTimeout(700)
  await page.mouse.up()
  await expect.poll(() => asked).toEqual(['胸闷两天。未定稿尾句'])

  await page.getByRole('button', { name: '助手对话', exact: true }).click()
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
  const voiceSelect = page.getByLabel('患者合成音色', { exact: true })
  await expect(voiceSelect).toHaveText('使用服务默认音色')
  await voiceSelect.click()
  await expect(page.getByRole('option', { name: '使用服务默认音色', exact: true })).toBeVisible()
  await expect(page.getByRole('option', { name: '通用测试音色', exact: true })).toBeVisible()
  await expect(page.getByRole('option', { name: /自动按患者/ })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(page.getByText('当前合成服务使用默认语速，不支持调整。', { exact: true })).toBeVisible()
  await page.getByTestId('voice-test-tts-btn').click()
  await expect.poll(() => ttsBodies.length).toBe(1)
  expect(ttsBodies[0]).toEqual({ text: '您好医生，我是合成患者，语音合成与实时转写已就绪。' })
  await expect(page.getByTestId('voice-test-tts-btn')).toContainText('停止试听')
  await page.getByTestId('voice-test-tts-btn').click()
  await expect.poll(() => page.evaluate(() => (window as unknown as { __voiceRevokedUrls: string[] }).__voiceRevokedUrls.length)).toBeGreaterThan(0)
})

type CaptureProbe = {
  tracks: MediaStreamTrack[]
  contexts: AudioContext[]
  connections: Array<{
    socket: WebSocket
    message: WebSocket['onmessage']
    close: WebSocket['onclose']
  }>
}
declare global {
  interface Window { __voiceCaptureProbe: CaptureProbe }
}

test('采集中切患者释放问诊与助手资源，旧连接迟到定稿和关闭回调不污染新患者', async ({ page, browserApp }) => {
  await page.addInitScript(() => {
    const probe: CaptureProbe = { tracks: [], contexts: [], connections: [] }
    Object.defineProperty(window, '__voiceCaptureProbe', { value: probe })
    const NativeContext = window.AudioContext
    window.AudioContext = class extends NativeContext {
      constructor(options?: AudioContextOptions) {
        super(options)
        probe.contexts.push(this)
      }
    }
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { value: async () => {
      const context = new AudioContext()
      const destination = context.createMediaStreamDestination()
      const oscillator = context.createOscillator()
      oscillator.connect(destination)
      oscillator.start()
      for (const track of destination.stream.getTracks()) {
        probe.tracks.push(track)
        const stop = track.stop.bind(track)
        track.stop = () => { stop(); oscillator.stop(); void context.close() }
      }
      return destination.stream
    } })
    localStorage.setItem('clinmesh.voice-settings:v1', JSON.stringify({ autoSpeakPatient: false }))
  })
  const details = ['甲', '乙'].map((name, index) => doctorCaseDetailSchema.parse({
    registrationNumber: `CM-VOICE-SWITCH-${index}`, allergies: [], caseId: `voice-switch-${index}`,
    consultation: { turns: [], version: 1 },
    encounter: { id: `voice-switch-encounter-${index}`, status: 'in-progress', versionId: '1' },
    laboratoryRequests: { draftVersion: 0, reportingSupported: true, requests: [] },
    patient: { id: `voice-switch-patient-${index}`, identifier: `SYNTHETIC-VOICE-SWITCH-${index}`, name: `合成语音患者${name}`, gender: 'male', synthetic: true, versionId: '1' },
    presentation: { chiefComplaint: '合成问诊', summary: '合成问诊', vitalSigns: { temperatureC: 37, pulseBpm: 80,
      respirationBpm: 18, bloodPressure: { systolicMmHg: 120, diastolicMmHg: 80 }, oxygenSaturationPct: 98 } },
    priorFacts: [], status: 'first-visit', taskId: `voice-switch-task-${index}`, taskVersion: '1',
  }))
  await page.route('**/api/his/v1/doctor/queue?*', route => route.fulfill({ json: doctorQueueSchema.parse({
    items: details.map(detail => ({ ...detail, encounterId: detail.encounter.id, encounterVersion: '1' })),
    page: 1, pageSize: 20, total: 2, hasNextPage: false,
  }) }))
  await page.route('**/api/his/v1/doctor/cases/voice-switch-*', route => route.fulfill({
    json: details.find(detail => new URL(route.request().url()).pathname.endsWith(`/${detail.caseId}`)),
  }))
  await page.route('**/api/voice/config', route => route.fulfill({ json: {
    sttProvider: 'server', ttsProvider: 'unavailable', sttAvailable: true, ttsAvailable: false,
    browserFallbackAllowed: false, serverTokenConfigured: false, defaultVoice: null, sampleRate: 16_000, ttsOptions: [], voices: [],
  } }))
  const connections: Array<{ socket: WebSocketRoute; controls: string[]; closed: boolean; audioFrames: number }> = []
  const activeSlots = () => browserApp.runtime.voice!.limiter!.activeSttGlobal
  await page.routeWebSocket('**/api/voice/stt', socket => {
    // Keep the real staff upgrade and concurrency lease; control recognition frames locally.
    const server = socket.connectToServer()
    const consultationInput = connections.length % 2 === 0
    const connection = { socket, controls: [] as string[], closed: false, audioFrames: 0 }
    connections.push(connection)
    socket.onMessage(data => {
      if (typeof data !== 'string') { connection.audioFrames += 1; return }
      const message = JSON.parse(data) as { type: string; mode?: string }
      connection.controls.push(message.type)
      if (message.type === 'start') socket.send(JSON.stringify({ type: 'ready', provider: 'server', mode: message.mode, sampleRate: 16_000 }))
      if (message.type === 'stop' && !consultationInput) socket.send(JSON.stringify({ type: 'empty' }))
    })
    socket.onClose(() => { connection.closed = true; void server.close() })
  })
  const asked: Array<{ encounterId: string; text: string }> = []
  await page.route('**/api/his/v1/encounters/voice-switch-encounter-*/actions/ask-consultation-question', async route => {
    const body = route.request().postDataJSON() as { input: { message: string } }
    const encounterId = new URL(route.request().url()).pathname.split('/')[5]!
    asked.push({ encounterId, text: body.input.message })
    const detail = details.find(item => item.encounter.id === encounterId)!
    const turn = { id: 'switch-doctor-turn', kind: 'text', speaker: 'doctor', messageText: body.input.message,
      recordedAt: '2026-12-10T08:00:00Z', actorId: 'actor-outpatient-doctor', practitionerId: 'practitioner-outpatient-doctor',
      personaRevision: null, reportReference: null, sequence: 1, source: 'doctor-typed' }
    const patientTurn = { ...turn, id: 'switch-patient-turn', speaker: 'patient', source: 'patient-agent', sequence: 2,
      messageText: '乙患者受控合成回复。', actorId: null, practitionerId: null, personaRevision: 1 }
    detail.consultation = doctorCaseDetailSchema.parse({ ...detail, consultation: { turns: [turn, patientTurn], version: 2 } }).consultation
    await route.fulfill({ json: { auditId: 'switch-audit', requestId: 'switch-request', effects: [], warnings: [],
      data: { caseId: detail.caseId, consultationVersion: 2, doctorTurn: turn, patientTurn } } })
  })
  const segment = (id: string, text: string, finalized = false) => ({ id, text, finalized, timing: { status: 'unknown' } })
  const emit = (index: number, type: 'interim' | 'final', text: string) => connections[index]!.socket.send(JSON.stringify({
    type, text, segments: [segment(`segment-${index}`, text, type === 'final')],
  }))

  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto(`${browserApp.origin}/consultation`)
  await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
  await page.getByLabel('账户密码').fill(browserApp.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  const patient = page.getByRole('region', { name: '当前患者', exact: true })
  await expect(patient.getByRole('heading', { name: '合成语音患者甲', exact: true })).toBeVisible()
  await page.evaluate(() => {
    const probe = window.__voiceCaptureProbe
    const NativeSocket = window.WebSocket
    window.WebSocket = class extends NativeSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols)
        probe.connections.push({ socket: this, message: null, close: null })
      }
    }
  })
  await page.getByRole('button', { name: '展开问诊记录', exact: true }).click()
  const consultation = page.locator('[data-consultation-pip]')
  await consultation.getByTestId('voice-continuous-btn').click()
  await expect.poll(() => connections[0]?.audioFrames ?? 0).toBeGreaterThan(0)
  emit(0, 'interim', '甲患者问诊未提交尾句')
  await expect(consultation.getByTestId('voice-live-status')).toContainText('甲患者问诊未提交尾句')
  await page.getByRole('button', { name: '助手对话', exact: true }).click()
  const input = page.getByLabel('向临床助手提问', { exact: true })
  await page.getByTestId('assistant-voice-dictate-btn').click()
  await expect.poll(() => connections[1]?.audioFrames ?? 0).toBeGreaterThan(0)
  expect(connections[0]!.controls).toEqual(['start', 'stop'])
  emit(1, 'interim', '甲患者助手未提交尾句')
  await expect(page.getByTestId('assistant-voice-listening-banner')).toContainText('甲患者助手未提交尾句')
  expect(await page.evaluate(() => {
    const connections = window.__voiceCaptureProbe.connections
    for (const connection of connections) {
      connection.message = connection.socket.onmessage
      connection.close = connection.socket.onclose
    }
    return connections.map(connection => connection.message !== null && connection.close !== null)
  })).toEqual([true, true])

  await page.getByRole('button', { name: '选择病例 合成语音患者乙', exact: true }).click()
  await expect(patient.getByRole('heading', { name: '合成语音患者乙', exact: true })).toBeVisible()
  await expect.poll(() => connections.map(item => ({ cancelled: item.controls.includes('cancel'), closed: item.closed }))).toEqual([
    { cancelled: true, closed: true }, { cancelled: true, closed: true },
  ])
  await expect.poll(activeSlots).toBe(0)
  await expect.poll(() => page.evaluate(() => {
    const probe = window.__voiceCaptureProbe
    return { tracks: probe.tracks.map(track => track.readyState), contexts: probe.contexts.map(context => context.state),
      sockets: probe.connections.map(item => item.socket.readyState) }
  })).toEqual({ tracks: ['ended', 'ended'], contexts: ['closed', 'closed', 'closed', 'closed'], sockets: [3, 3] })
  await expect(page.getByTestId('assistant-voice-listening-banner')).toHaveCount(0)
  await expect(consultation.getByTestId('voice-live-status')).not.toContainText('甲患者')
  await expect(input).toHaveValue('')
  expect(asked).toEqual([])

  await consultation.getByTestId('voice-continuous-btn').click()
  await expect.poll(() => connections[2]?.audioFrames ?? 0).toBeGreaterThan(0)
  await page.getByTestId('assistant-voice-dictate-btn').click()
  await expect.poll(() => connections[3]?.audioFrames ?? 0).toBeGreaterThan(0)
  expect(connections[2]!.controls).toEqual(['start', 'stop'])
  expect(activeSlots()).toBe(2)
  emit(2, 'interim', '乙患者问诊口述')
  emit(3, 'interim', '乙患者助手口述')
  await expect(consultation.getByTestId('voice-live-status')).toContainText('乙患者问诊口述')
  await expect(page.getByTestId('assistant-voice-listening-banner')).toContainText('乙患者助手口述')
  await page.evaluate(() => {
    for (const [index, connection] of window.__voiceCaptureProbe.connections.slice(0, 2).entries()) {
      const text = `甲患者迟到定稿${index}`
      connection.message?.call(connection.socket, new MessageEvent('message', { data: JSON.stringify({
        type: 'final', text, segments: [{ id: `segment-${index}`, text, finalized: true, timing: { status: 'unknown' } }],
      }) }))
      connection.close?.call(connection.socket, new CloseEvent('close', { code: 1000 }))
    }
  })
  await expect(input).toHaveValue('')
  await expect(consultation.getByTestId('voice-live-status')).toContainText('乙患者问诊口述')
  await expect(page.getByTestId('assistant-voice-listening-banner')).toContainText('乙患者助手口述')
  expect(asked).toEqual([])
  emit(2, 'final', '乙患者问诊口述')
  emit(3, 'final', '乙患者助手口述')
  await expect.poll(() => asked).toEqual([{ encounterId: 'voice-switch-encounter-1', text: '乙患者问诊口述' }])
  await expect(input).toHaveValue('乙患者助手口述')
  await expect(consultation).toContainText('乙患者受控合成回复。')
  await expect(consultation).not.toContainText('甲患者')
  await expect.poll(() => connections[2]!.closed).toBe(true)
  await expect.poll(activeSlots).toBe(1)
  expect(connections[3]!.closed).toBe(false)
  await page.getByTestId('assistant-voice-dictate-btn').click()
  await expect.poll(() => connections.every(item => item.closed)).toBe(true)
  await expect.poll(activeSlots).toBe(0)
  await expect.poll(() => page.evaluate(() => {
    const probe = window.__voiceCaptureProbe
    return probe.tracks.every(track => track.readyState === 'ended') && probe.contexts.every(context => context.state === 'closed')
  })).toBe(true)
  expect(asked).toEqual([{ encounterId: 'voice-switch-encounter-1', text: '乙患者问诊口述' }])
  await expect(input).toHaveValue('乙患者助手口述')
})
