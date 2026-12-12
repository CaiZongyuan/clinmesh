import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { persona, startConsultationCase, StubSyntheaProvider } from '../../server/tests/fixtures/consultation.ts'
import { startControlledCloudDictation, startOnPremVoiceProtocols } from '../../server/tests/fixtures/on-prem-voice.ts'
import { expect, test } from './fixtures.ts'
import { openWorkspaceTab } from './workspace-tabs.fixture.ts'

for (const provider of ['院内','受控云']) test(`${provider}：医生本人同意后听写，隐私暂停零帧，拒绝后仍可口述查体`, async ({ page, webRoot }) => {
  const voice = provider === '院内' ? await startOnPremVoiceProtocols() : await startControlledCloudDictation()
  const server = await startBrowserServer(webRoot, {
    extraEnabledModules: ['clinical-proposal','voice'], syntheaProvider: new StubSyntheaProvider(),
    chatCompletionsProvider: { async completeJson() { return { content: JSON.stringify(persona), model: 'synthetic' } } },
    ...('endpoints' in voice ? {onPremSpeechEndpoints:voice.endpoints,voice:{sttProvider:'funasr' as const,sttEndpointId:'asr'}} : {voice:voice.voice}),
  })
  try {
    await startConsultationCase(server.runtime, server.password, server.origin)
    await page.addInitScript(() => {
      Object.defineProperty(navigator.mediaDevices,'getUserMedia',{value:async () => {
        const context = new AudioContext()
        const target = context.createMediaStreamDestination()
        const oscillator = context.createOscillator()
        oscillator.connect(target); oscillator.start()
        const track = target.stream.getAudioTracks()[0]!
        const stop = track.stop.bind(track)
        track.stop = () => { stop(); oscillator.stop(); void context.close() }
        return target.stream
      }})
    })
    const button = (name: string) => page.getByRole('button',{name,exact:true})
    await page.goto(`${server.origin}/consultation`)
    await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
    await page.getByLabel('账户密码').fill(server.password)
    await button('登录').click()
    await page.getByRole('tab',{name:'待诊',exact:true}).click()
    await page.getByText('张琴',{exact:true}).first().click()
    await button('开始首诊').click()
    await openWorkspaceTab(page,'病历记录')
    await button('听写与口述').click()
    await button('患者同意开启').evaluate(element => (element as HTMLElement).click())
    expect(voice.starts).toBe(0)
    await button('患者同意开启').click()
    await expect(page.getByText('未定稿尾句',{ exact:true })).toBeVisible()
    await page.keyboard.press('Escape')
    await button('展开问诊记录').click()
    await expect(page.getByTestId('voice-hold-btn')).toHaveCount(0)
    await page.locator('[data-consultation-pip-compact-btn]').click()
    await button('隐私暂停').click()
    await button('听写与口述').click()
    await expect(button('恢复听写')).toBeEnabled()
    const frames = voice.audioFrames
    await page.waitForTimeout(400)
    expect(voice.audioFrames).toBe(frames)
    await button('患者拒绝录音').click()
    await expect(button('记录撤回拒绝')).toBeEnabled()
    await page.reload()
    await openWorkspaceTab(page,'病历记录')
    await button('听写与口述').click()
    await expect(button('记录撤回拒绝')).toBeEnabled()
    await expect(button('患者同意开启')).toHaveCount(0)
    expect(voice.starts).toBe(1)
    await button('按住口述').click()
    await page.keyboard.press('Escape')
    const field = page.locator('textarea[data-dictation-case][id$="physicalExamination"]')
    await expect(field).toHaveValue('T 36.5 °C，P 82 次/分，R 18 次/分，BP 162/96 mmHg，SpO₂ 98%。')
    await field.selectText()
    await page.keyboard.down('Alt'); await page.keyboard.down('Space')
    await expect.poll(() => voice.audioFrames).toBeGreaterThan(frames)
    await page.waitForTimeout(900)
    await page.keyboard.up('Space'); await page.keyboard.up('Alt')
    await expect(field).toHaveValue('院内口述。未定稿尾句')
    expect(voice.starts).toBe(2)
    const other = page.getByLabel('家族史',{exact:true})
    const prior = await other.inputValue()
    const before = voice.audioFrames
    await field.focus()
    await page.keyboard.down('Alt'); await page.keyboard.down('Space')
    await expect.poll(() => voice.audioFrames).toBeGreaterThan(before+3)
    await other.focus()
    await page.keyboard.up('Space'); await page.keyboard.up('Alt')
    await page.waitForTimeout(700)
    await expect(field).toHaveValue('院内口述。未定稿尾句')
    await expect(other).toHaveValue(prior)
  } finally { await server.close(); await voice.close() }
})
