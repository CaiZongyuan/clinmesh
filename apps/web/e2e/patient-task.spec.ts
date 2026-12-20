import { historyEvent } from '../../server/tests/fixtures/previsit-turn.ts'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { commandHeaders, createTriagedCase } from '../../server/tests/fixtures/outpatient-workflow-http-helpers.ts'
import { test, expect } from './fixtures.ts'

test('PF-02 PF-12 PF-06 PF-11 真实入口按回合切换代填、点选并恢复草稿，接诊推送只读回执，CSP 零违例', async ({
  page,
  webRoot,
}, info) => {
  const patientRoot = info.outputPath('patient')
  await build({
    root: fileURLToPath(new URL('../../patient-h5/', import.meta.url)),
    envDir: false,
    logLevel: 'silent',
    build: { outDir: patientRoot },
  })
  const output = {
    reply: '这次从哪天开始？',
    guides: ['上周一', '昨天傍晚', '想不起来了'],
    gap: 'symptom.dizziness.onset',
    intents: [],
    changes: [],
    needsOnsite: false,
    closure: null,
    card: null,
  }
  const turns: unknown[] = [
    { ...output, reply: '您好，想聊点什么？', guides: [] },
    { ...output, speakingFor: 'mother' },
    {
      ...output,
      reply: '现在怎么样？',
      guides: ['好多了', '还不太好'],
      changes: [historyEvent('symptom.dizziness', { subject: null, time: '上周一' })],
    },
  ]
  const server = await startBrowserServer(webRoot, {
    patientRoot,
    trustedOrigins: ['http://localhost'],
    consultationModel: 'controlled-intake',
    chatCompletionsProvider: {
      supportsUsageAccounting: true,
      async completeJson(input) {
        if (input.schemaName === 'background_draft') {
          return { model: input.model, content: JSON.stringify({ summaryZh: '暂无新增书写建议', proposals: [] }) }
        }
        return { model: input.model, content: JSON.stringify(turns.shift()) }
      },
    },
  })
  try {
    const { app } = server.runtime
    const visit = await createTriagedCase(server.runtime, server.password)
    const { registrationId, encounterId } = visit.registration
    const issued = await app.request('/api/his/v1/identity/patient-channel/entries', {
      method: 'POST',
      headers: commandHeaders(visit.registrarCookie),
      body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: registrationId } }),
    })
    const url = server.origin + issueEntryResponseSchema.parse(await issued.json()).entryPath
    const errors: string[] = []
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text())
    })
    page.on('pageerror', (error) => errors.push(error.message))
    await page.addInitScript(() =>
      document.addEventListener('securitypolicyviolation', (event) => console.error(event.violatedDirective)),
    )
    await page.setViewportSize({ width: 390, height: 844 })
    const response = await page.goto(url)
    expect(response?.headers()['content-security-policy']).toContain("default-src 'self'")
    expect(response?.headers()['referrer-policy']).toBe('no-referrer')
    expect(response?.headers()['cache-control']).toBe('no-store')
    const reply = page.getByLabel('回复', { exact: true })
    const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
    await expect(page.getByText('您好，想聊点什么？')).toBeVisible()
    await reply.fill('我替妈妈讲，她有点晕')
    await click('发送')
    await expect(page.getByText('代填 · 母亲')).toBeVisible()
    await expect(page.getByRole('group', { name: '可以这样回复' }).getByRole('button')).toHaveCount(3)
    await click('上周一')
    await expect(page.locator('[data-source=guide]')).toHaveText(['上周一'])
    await expect(page.getByText('昨天傍晚')).toHaveCount(0)
    await reply.fill('等我想想')
    await expect(page.getByText('好多了')).toHaveCount(0)
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')))
    await expect(page.locator('main')).toBeHidden()
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })))
    await expect(reply).toHaveValue('等我想想')
    const start = await app.request('/api/his/v1/encounters/' + encounterId + '/actions/start-first-visit', {
      method: 'POST',
      headers: commandHeaders(visit.doctorCookie),
      body: JSON.stringify({
        input: {},
        expectedVersions: { ['Encounter/' + encounterId]: '2', ['Task/' + visit.triage.doctorTaskId]: '1' },
      }),
    })
    expect(start.status).toBe(200)
    await expect(page.getByText(/已交给医生 · \d\d:\d\d/)).toBeVisible()
    await expect(reply).toHaveCount(0)
    await expect(page.getByText('医生已接诊', { exact: false })).toBeVisible()
    await expect(page.getByRole('button', { name: '补充资料' })).toBeEnabled()
    expect(errors).toEqual([])
  } finally {
    await page.close()
    await server.close()
  }
})

test('开场未返回时挂号卡可见、刷新能先说，重签后旧入口不报完诊', async ({ page, webRoot }, info) => {
  const patientRoot = info.outputPath('patient')
  await build({ root: fileURLToPath(new URL('../../patient-h5/', import.meta.url)), envDir: false,
    logLevel: 'silent', build: { outDir: patientRoot } })
  let release!: () => void
  const slow = new Promise<void>(resolve => { release = resolve })
  const calls: string[] = []
  const server = await startBrowserServer(webRoot, {
    patientRoot, trustedOrigins: ['http://localhost'], consultationModel: 'controlled-intake',
    chatCompletionsProvider: {
      supportsUsageAccounting: true,
      async completeJson(input) {
        const { text } = input.userPayload as { text: string }
        calls.push(text)
        if (!text) await slow
        return { model: input.model, content: JSON.stringify({
          reply: text ? '还想和医生说什么？' : '今天想聊什么？', gap: 'history', guides: [], card: null,
          intents: [], closure: null, needsOnsite: false, changes: text ? [
            historyEvent('symptom.dizziness', { time: '昨天' }),
            historyEvent('symptom.syncope', { status: 'absent' }),
            historyEvent('allergy.drug', { conceptName: '药物过敏', status: 'absent' }),
          ] : [], questions: text ? ['和睡眠有关吗？'] : [],
          clues: text ? [{ title: '体检单', quote: '体检单' }] : [],
        }) }
      },
    },
  })
  const shot = async (id: string) => {
    if (process.env.CLINMESH_PATIENT_SHOTS) await page.screenshot({
      path: process.env.CLINMESH_PATIENT_SHOTS + '/' + id + '.png', animations: 'disabled',
    })
  }
  try {
    const visit = await createTriagedCase(server.runtime, server.password)
    const issue = async () => {
      const issued = await server.runtime.app.request('/api/his/v1/identity/patient-channel/entries', {
        method: 'POST', headers: commandHeaders(visit.registrarCookie),
        body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: visit.registration.registrationId } }),
      })
      return server.origin + issueEntryResponseSchema.parse(await issued.json()).entryPath
    }
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(await issue())
    const reply = page.getByLabel('回复', { exact: true })
    await expect.poll(() => calls.length).toBe(1)
    await expect(page.getByLabel('本次挂号')).toBeVisible()
    await expect(reply).toBeEditable()
    await shot('opening')
    await page.reload()
    const text = '昨天头晕，没晕过去，没有药物过敏。有张体检单，和睡眠有关吗？'
    await reply.fill(text)
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(page.getByText('还想和医生说什么？')).toBeVisible()
    release()
    await page.getByText('查看', { exact: true }).click()
    const review = page.getByRole('dialog')
    await expect(review.getByText('没有药物过敏')).toBeVisible()
    await expect(review.getByText('没有晕过去')).toBeVisible()
    await expect(review).not.toContainText(/本人|存在|否认/)
    await shot('review')
    const next = await issue()
    await expect(page.getByRole('status')).toHaveText('入口已失效，请用最新的入口或二维码继续')
    await shot('expired')
    await page.goto(next)
    await expect(page.getByText('还想和医生说什么？')).toBeVisible()
    await expect(page.getByText('今天想聊什么？')).toHaveCount(0)
    expect(calls).toEqual(['', text])
  } finally {
    release()
    await page.close()
    await server.close()
  }
})
