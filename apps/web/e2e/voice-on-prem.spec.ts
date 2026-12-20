import { startOnPremVoiceProtocols } from '../../server/tests/fixtures/on-prem-voice.ts'
import { doctorCaseDetailSchema, doctorQueueSchema } from '@clinmesh/contracts/his'
import { createDefaultDeploymentPolicy } from '@clinmesh/contracts/runtime-assembly'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { test as base, expect } from './fixtures.ts'

type OnPremServices = Awaited<ReturnType<typeof startOnPremVoiceProtocols>>
const test = base.extend<{ onPremServices: OnPremServices }>({
  onPremServices: async ({ browserName: _browserName }, use) => {
    const services = await startOnPremVoiceProtocols()
    try { await use(services) } finally { await services.close() }
  },
  browserApp: async ({ webRoot, onPremServices }, use) => {
    const app = await startBrowserServer(webRoot, {
      extraEnabledModules: ['clinical-proposal', 'voice'],
      deploymentPolicy: createDefaultDeploymentPolicy('live'), onPremSpeechEndpoints: onPremServices.endpoints,
      voice: { sttProvider: 'funasr', sttEndpointId: 'asr', ttsProvider: 'cosyvoice', ttsEndpointId: 'tts' },
    })
    try { await use(app) } finally { await app.close() }
  },
})

test('云与浏览器出口关闭时，职工问诊、助手和设置经真实院内适配器识别与播放', async ({ page, browserApp, onPremServices }) => {
  await page.addInitScript(() => {
    const forbiddenCalls = { recognition: 0, synthesis: 0 }
    Object.defineProperty(window, '__onPremForbiddenCalls', { value: forbiddenCalls })
    Object.defineProperty(window, 'SpeechRecognition', { value: class { constructor() { forbiddenCalls.recognition += 1; throw new Error('Forbidden browser recognition') } } })
    Object.defineProperty(window, 'speechSynthesis', { value: { cancel() {}, speak() { forbiddenCalls.synthesis += 1 } } })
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
    localStorage.setItem('clinmesh.voice-settings:v1', JSON.stringify({ autoSpeakPatient: false }))
  })
  const detail = doctorCaseDetailSchema.parse({
    registrationNumber: 'CM-VOICE-831', allergies: [], caseId: 'voice-831-case', consultation: { turns: [], version: 1 },
    encounter: { id: 'voice-831-encounter', status: 'in-progress', versionId: '1' },
    laboratoryRequests: { draftVersion: 0, reportingSupported: true, requests: [] },
    patient: { id: 'voice-831-patient', identifier: 'SYNTHETIC-VOICE-831', name: '合成院内语音患者', gender: 'male', synthetic: true, versionId: '1' },
    presentation: { chiefComplaint: '合成问诊', summary: '合成问诊', vitalSigns: { temperatureC: 37, pulseBpm: 80, respirationBpm: 18,
      bloodPressure: { systolicMmHg: 120, diastolicMmHg: 80 }, oxygenSaturationPct: 98 } }, priorFacts: [], status: 'first-visit', taskId: 'voice-831-task', taskVersion: '1',
  })
  await page.route('**/api/his/v1/doctor/queue?*', route => route.fulfill({ json: doctorQueueSchema.parse({
    items: [{ ...detail, encounterId: detail.encounter.id, encounterVersion: '1' }], page: 1, pageSize: 20, total: 1, hasNextPage: false,
  }) }))
  await page.route('**/api/his/v1/doctor/cases/voice-831-case', route => route.fulfill({ json: detail }))
  const asked: string[] = []
  await page.route('**/api/his/v1/encounters/voice-831-encounter/actions/ask-consultation-question', async route => {
    const body = route.request().postDataJSON() as { input: { message: string } }
    asked.push(body.input.message)
    await route.fulfill({ status: 409, json: { error: { code: 'SYNTHETIC_NO_WRITE', message: '合成验证保留人工输入' } } })
  })
  await page.goto(`${browserApp.origin}/consultation`)
  await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
  await page.getByLabel('账户密码').fill(browserApp.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await expect(page.getByRole('region', { name: '当前患者', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '展开问诊记录', exact: true }).click()
  const consultation = page.locator('[data-consultation-pip]')
  const hold = consultation.getByTestId('voice-continuous-btn')
  await hold.hover(); await page.mouse.down()
  await expect(consultation.getByTestId('voice-live-status')).toContainText('未定稿尾句')
  await page.waitForTimeout(700)
  await page.mouse.up()
  await expect.poll(() => asked).toEqual(['院内口述。未定稿尾句'])
  await page.getByRole('button', { name: '助手对话', exact: true }).click()
  await page.getByTestId('assistant-voice-dictate-btn').click()
  const composer = page.getByLabel('向临床助手提问', { exact: true })
  await expect(composer).toHaveValue('院内口述。')
  await expect(page.getByTestId('assistant-voice-listening-banner')).toContainText('未定稿尾句')
  await page.getByTestId('assistant-voice-dictate-btn').click()
  await expect(composer).toHaveValue('院内口述。 未定稿尾句')
  expect(onPremServices.starts).toBe(2)
  await page.goto(`${browserApp.origin}/settings/models`)
  await expect(page.getByTestId('voice-browser-fallback-disabled')).toBeVisible()
  await expect(page.getByText('服务端能力：识别可用 · 合成可用', { exact: true })).toBeVisible()
  const responses: number[] = []
  page.on('response', response => { if (new URL(response.url()).pathname === '/api/voice/tts') responses.push(response.status()) })
  await page.getByTestId('voice-test-tts-btn').click()
  await expect.poll(() => responses).toEqual([200])
  await expect(page.getByTestId('voice-test-tts-btn')).toContainText('试听语音合成')
  onPremServices.failSynthesis = true
  await page.getByTestId('voice-test-tts-btn').click()
  await expect.poll(() => responses).toEqual([200, 502])
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  expect(await page.evaluate(() => (window as unknown as { __onPremForbiddenCalls: { recognition: number; synthesis: number } }).__onPremForbiddenCalls)).toEqual({ recognition: 0, synthesis: 0 })
  expect(onPremServices.synthesis).toBe(2)
})
