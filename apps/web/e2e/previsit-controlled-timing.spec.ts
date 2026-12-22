import { randomUUID } from 'node:crypto'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { previsitTaskViewSchema } from '@clinmesh/contracts/previsit-task'
import type { PrevisitMultiStepProvider, PrevisitMultiStepStepResult } from '../../server/src/kernel/index.ts'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { commandHeaders, createTriagedCase } from '../../server/tests/fixtures/outpatient-workflow-http-helpers.ts'
import { test, expect } from './fixtures.ts'
import { buildPatientH5Bundle } from './outpatient-longitudinal-journey.journey.ts'

const SAMPLES = 5

interface MetricSummary {
  readonly n: number
  readonly medianMs: number
  readonly p95Ms: number
  readonly maxMs: number
  readonly timeoutRate: number
  readonly fallbackRate: number
}

function summarize(values: readonly number[], timeouts = 0, fallbacks = 0): MetricSummary {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 === 0
    ? (sorted[mid - 1]! + sorted[mid]!) / 2
    : sorted[mid]!
  const p95Index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)
  return {
    n: sorted.length,
    medianMs: Math.round(median * 10) / 10,
    p95Ms: Math.round(sorted[p95Index]! * 10) / 10,
    maxMs: Math.round(sorted[sorted.length - 1]! * 10) / 10,
    timeoutRate: sorted.length > 0 ? timeouts / sorted.length : 0,
    fallbackRate: sorted.length > 0 ? fallbacks / sorted.length : 0,
  }
}

async function issuePrevisitUrl(
  server: Awaited<ReturnType<typeof startBrowserServer>>,
  visit: Awaited<ReturnType<typeof createTriagedCase>>,
) {
  const issued = await server.runtime.app.request('/api/his/v1/identity/patient-channel/entries', {
    method: 'POST',
    headers: commandHeaders(visit.registrarCookie),
    body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: visit.registration.registrationId } }),
  })
  expect(issued.status).toBe(200)
  return server.origin + issueEntryResponseSchema.parse(await issued.json()).entryPath
}

test('受控合成流计时采集（N=5）：发送反馈、流式状态、普通首句、普通完成、多步工具完成与正式刷新恢复', async ({ page, webRoot }, info) => {
  test.setTimeout(120_000)
  const patientRoot = await buildPatientH5Bundle(info.outputPath('patient-timing'))
  const provider: PrevisitMultiStepProvider = {
    supportsUsageAccounting: true,
    async runStep(input): Promise<PrevisitMultiStepStepResult> {
      const payload = input.messages[0]?.role === 'user' ? JSON.parse(input.messages[0].content) : { text: '' }
      const text = String(payload.text ?? '')
      if (text.startsWith('复杂轮次-')) {
        const idx = text.slice('复杂轮次-'.length)
        if (input.stepIndex === 1) {
          return {
            text: '',
            stopReason: 'toolUse',
            toolCalls: [{ id: `k-${idx}-${randomUUID()}`, name: 'read_knowledge', arguments: {} }],
          }
        }
        if (input.stepIndex === 2) {
          const existingFactId = payload.visitFacts?.facts?.[0]?.factId as string | undefined
          return {
            text: '',
            stopReason: 'toolUse',
            toolCalls: [{
              id: `f-${idx}-${randomUUID()}`,
              name: 'stage_visit_fact',
              arguments: {
                ...(existingFactId ? { factId: existingFactId } : {}),
                concept: 'symptom.tinnitus',
                conceptName: '耳鸣',
                status: 'present',
                q: { location: '左耳' },
                time: `${Number(idx) + 2}天`,
                quote: text,
              },
            }],
          }
        }
        if (input.stepIndex === 3) {
          return {
            text: '',
            stopReason: 'toolUse',
            toolCalls: [{
              id: `w-${idx}-${randomUUID()}`,
              name: 'select_question_widget',
              arguments: {
                topic: `symptom.tinnitus.mode-${idx}`,
                chiefComplaint: '左耳耳鸣三天',
                summary: '自述左耳耳鸣三天。',
                widget: {
                  kind: 'single_choice',
                  id: `mode-${idx}`,
                  title: `请选择耳鸣特点-${idx}`,
                  options: [
                    { id: 'sudden', label: `突然出现-${idx}` },
                    { id: 'gradual', label: `慢慢加重-${idx}` },
                    { id: 'unsure', label: '记不清了', role: 'unknown' },
                  ],
                },
              },
            }],
          }
        }
        const firstChunk = `复杂回复完成-${idx}，`
        const restChunk = '请继续选择耳鸣特点。'
        const reply = `${firstChunk}${restChunk}`
        input.onTextDelta?.(firstChunk)
        await new Promise(resolve => setTimeout(resolve, 15))
        input.onTextDelta?.(restChunk)
        return { text: reply, stopReason: 'stop', toolCalls: [] }
      }
      const idx = text.startsWith('普通轮次-') ? text.slice('普通轮次-'.length) : text
      if (input.stepIndex === 1) {
        return {
          text: '',
          stopReason: 'toolUse',
          toolCalls: [{ id: `sel-${idx}-${randomUUID()}`, name: 'select_question_widget', arguments: { topic: `ordinary-${idx}` } }],
        }
      }
      const firstSentence = `普通首句-${idx}。`
      const reply = `${firstSentence}请问还有其他不适吗？`
      input.onTextDelta?.(firstSentence)
      await new Promise(resolve => setTimeout(resolve, 25))
      input.onTextDelta?.('请问还有其他不适吗？')
      return { text: reply, stopReason: 'stop', toolCalls: [] }
    },
  }

  const server = await startBrowserServer(webRoot, {
    patientRoot,
    trustedOrigins: ['http://localhost'],
    previsitMultiStepProvider: provider,
  })
  try {
    const visit = await createTriagedCase(server.runtime, server.password)
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(await issuePrevisitUrl(server, visit))
    const input = page.getByLabel('回复')
    const sendBtn = page.getByRole('button', { name: '发送', exact: true })
    await expect(input).toBeVisible()

    const sendFeedbackMs: number[] = []
    const streamStatusMs: number[] = []
    const ordinaryFirstTextMs: number[] = []
    const ordinaryCompleteMs: number[] = []
    const complexToolCompleteMs: number[] = []
    const formalRefreshRestoreMs: number[] = []

    // 在浏览器主线程挂载 MutationObserver，精确捕获瞬间出现的乐观气泡、状态提示与首句预览
    for (let i = 1; i <= SAMPLES; i += 1) {
      const msg = `普通轮次-${i}`
      const firstToken = `普通首句-${i}`
      const finalReply = `${firstToken}。请问还有其他不适吗？`
      await input.fill(msg)
      await page.evaluate(({ firstToken: ft }) => {
        const w = window as unknown as {
          __pvTiming?: {
            t0: number
            sendFeedback?: number
            streamStatus?: number
            firstText?: number
            observer: MutationObserver
          }
        }
        w.__pvTiming?.observer.disconnect()
        const t0 = performance.now()
        const rec: NonNullable<typeof w.__pvTiming> = {
          t0,
          observer: new MutationObserver(() => {}),
        }
        const form = document.querySelector('form.composer')
        const markT0 = () => { rec.t0 = performance.now() }
        form?.addEventListener('submit', markT0, { capture: true, once: true })
        const scan = () => {
          const now = performance.now() - rec.t0
          if (rec.sendFeedback === undefined && document.querySelector('[data-slot="optimistic-turn"]')) {
            rec.sendFeedback = now
          }
          if (
            rec.streamStatus === undefined
            && (document.querySelector('[data-slot="stream-status"]') || document.querySelector('[data-slot="stream-preview"]'))
          ) {
            rec.streamStatus = now
          }
          const preview = document.querySelector('[data-slot="stream-preview"]')
          if (rec.firstText === undefined && preview?.textContent?.includes(ft)) {
            rec.firstText = now
          }
        }
        rec.observer = new MutationObserver(scan)
        rec.observer.observe(document.body, { childList: true, subtree: true, characterData: true })
        w.__pvTiming = rec
      }, { firstToken })

      await sendBtn.click()
      await page.locator('.msg.a:not([data-slot="stream-preview"])').filter({ hasText: finalReply }).waitFor({ state: 'visible' })
      await expect(input).toBeEnabled()

      const sample = await page.evaluate(() => {
        const w = window as unknown as {
          __pvTiming?: {
            t0: number
            sendFeedback?: number
            streamStatus?: number
            firstText?: number
            observer: MutationObserver
          }
        }
        const rec = w.__pvTiming!
        rec.observer.disconnect()
        const complete = performance.now() - rec.t0
        return {
          sendFeedback: rec.sendFeedback ?? null,
          streamStatus: rec.streamStatus ?? null,
          firstText: rec.firstText ?? null,
          complete,
        }
      })
      expect(sample.sendFeedback, `ordinary ${i} sendFeedback`).not.toBeNull()
      expect(sample.streamStatus, `ordinary ${i} streamStatus`).not.toBeNull()
      expect(sample.firstText, `ordinary ${i} firstText`).not.toBeNull()
      sendFeedbackMs.push(sample.sendFeedback!)
      streamStatusMs.push(sample.streamStatus!)
      ordinaryFirstTextMs.push(sample.firstText!)
      ordinaryCompleteMs.push(sample.complete)
    }

    for (let i = 1; i <= SAMPLES; i += 1) {
      const msg = `复杂轮次-${i}`
      await input.fill(msg)
      const t0 = Date.now()
      await sendBtn.click()
      await page.locator('.msg.a:not([data-slot="stream-preview"])').filter({ hasText: `复杂回复完成-${i}，请继续选择耳鸣特点。` }).waitFor({ state: 'visible' })
      await page.getByRole('button', { name: `突然出现-${i}`, exact: true }).waitFor({ state: 'visible' })
      await expect(input).toBeEnabled()
      complexToolCompleteMs.push(Date.now() - t0)
    }

    const taskCheck = await page.evaluate(async () => {
      const state = window.history.state as { page?: string } | null
      const response = await fetch('/api/patient-channel/previsit/task', {
        cache: 'no-store',
        headers: { 'X-Patient-Page': state?.page ?? '' },
      })
      if (!response.ok) throw new Error(`读取任务失败: ${response.status}`)
      return response.json() as Promise<unknown>
    })
    const parsedTask = previsitTaskViewSchema.parse(taskCheck)
    const fallbackCount = parsedTask.turns.filter(turn => turn.mode !== 'model').length
    expect(parsedTask.turns.length).toBeGreaterThanOrEqual(SAMPLES * 2)
    expect(fallbackCount).toBe(0)

    for (let i = 1; i <= SAMPLES; i += 1) {
      const t0 = Date.now()
      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.locator('.msg.a:not([data-slot="stream-preview"])').filter({ hasText: `复杂回复完成-${SAMPLES}，请继续选择耳鸣特点。` }).waitFor({ state: 'visible' })
      formalRefreshRestoreMs.push(Date.now() - t0)
    }

    const report = {
      mode: 'controlled-synthetic-stream',
      network: 'localhost-loopback',
      device: 'playwright-chromium-390x844',
      provider: 'synthetic-previsit-multistep',
      samples: SAMPLES,
      targetsMs: {
        sendFeedback: 100,
        streamStatus: 300,
        ordinaryFirstText: 2000,
        ordinaryComplete: 5000,
        complexToolComplete: 10000,
        formalRefreshRestore: 1000,
      },
      metrics: {
        sendFeedback: summarize(sendFeedbackMs, 0, 0),
        streamStatus: summarize(streamStatusMs, 0, 0),
        ordinaryFirstText: summarize(ordinaryFirstTextMs, 0, 0),
        ordinaryComplete: summarize(ordinaryCompleteMs, 0, 0),
        complexToolComplete: summarize(complexToolCompleteMs, 0, 0),
        formalRefreshRestore: summarize(formalRefreshRestoreMs, 0, 0),
      },
      fallbackTurns: fallbackCount,
    }
    console.log(`CONTROLLED_TIMING_REPORT=${JSON.stringify(report)}`)

    expect(report.metrics.sendFeedback.maxMs).toBeLessThan(1000)
    expect(report.metrics.streamStatus.maxMs).toBeLessThan(2000)
    expect(report.metrics.ordinaryFirstText.maxMs).toBeLessThan(4000)
    expect(report.metrics.ordinaryComplete.maxMs).toBeLessThan(8000)
    expect(report.metrics.complexToolComplete.maxMs).toBeLessThan(12000)
    expect(report.metrics.formalRefreshRestore.maxMs).toBeLessThan(4000)
  } finally {
    await server.close()
  }
})
