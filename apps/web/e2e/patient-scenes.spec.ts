import { historyEvent } from '../../server/tests/fixtures/previsit-turn.ts'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { documentReceiptSchema } from '@clinmesh/contracts/patient-channel'
import { apiErrorSchema, doctorCaseDetailSchema } from '@clinmesh/contracts/his'
import { CLINICAL_EVIDENCE_PORT } from '../../server/src/modules/clinical-evidence/ports.ts'
import { persona, signIn, startConsultationCase, StubSyntheaProvider } from '../../server/tests/fixtures/consultation.ts'
import { satisfyOutpatientOrderPrerequisites } from '../../server/tests/fixtures/outpatient-order-gate.ts'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { previsitTaskViewSchema } from '@clinmesh/contracts/previsit-task'
import { PREVISIT_TASK_PORT } from '../../server/src/modules/previsit/ports.ts'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { commandHeaders, createTriagedCase } from '../../server/tests/fixtures/outpatient-workflow-http-helpers.ts'
import { buildPatientH5Bundle } from './outpatient-longitudinal-journey.journey.ts'
import { test, expect } from './fixtures.ts'

const base = { gap: null, guides: [], intents: [], changes: [], needsOnsite: false, closure: null, card: null }
const date = '2026-12-01'
const card = (kind: string, ...recordIds: string[]) => ({ kind, recordIds })
for (const group of ['开场和对话', '交接和核对', '资料和降级']) {
  test('PF-05 PF-07 PF-09 PF-14 真实患者入口 · ' + group, async ({ page, webRoot }, info) => {
    const patientRoot = await buildPatientH5Bundle(info.outputPath('patient'))
    let output: unknown
    const server = await startBrowserServer(webRoot, {
      patientRoot,
      trustedOrigins: ['http://localhost'],
      consultationModel: 'controlled-intake',
      patientPersonaModel: 'controlled-persona',
      syntheaProvider: new StubSyntheaProvider(),
      chatCompletionsProvider: {
        supportsUsageAccounting: true,
        async completeJson(input) {
          if (input.schemaName === 'patient_persona') return { model: input.model, content: JSON.stringify(persona) }
          if (input.schemaName !== 'previsit_intake') return { model: input.model, content: '{}' }
          return { model: input.model, content: JSON.stringify(output) }
        },
      },
    })
    const errors: string[] = []
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.location().url + ' ' + m.text())
    })
    page.on('pageerror', (error) => errors.push(error.message))
    await page.addInitScript(() =>
      document.addEventListener('securitypolicyviolation', (e) => console.error(e.violatedDirective)),
    )
    const { runtime, origin } = server
    const tasks = runtime.moduleHost.ports.resolve(PREVISIT_TASK_PORT)
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const click = (name: string) => button(name).click()
    const reply = page.getByLabel('回复', { exact: true })
    const recognition = { name: '血常规报告', source: '市北检验中心', date }
    const recognized = new Map<string, typeof recognition>()
    const file = async (name: string, register = false) => {
      const buffer = await page.evaluate((title) => {
        const sheet = document.createElement('canvas')
        sheet.width = 540
        sheet.height = 760
        const ctx = sheet.getContext('2d')!
        ctx.fillStyle = 'white'
        ctx.fillRect(0, 0, 540, 760)
        ctx.fillStyle = 'dimgray'
        ctx.font = '24px sans-serif'
        ctx.fillText('合成门诊资料 · ' + title, 68, 88)
        for (let i = 0; i < 12; i++) ctx.fillRect(56, 145 + i * 32, i % 4 === 3 ? 230 : 415, 5)
        return {
          png: sheet.toDataURL().split(',').at(-1)!,
          jpeg: sheet.toDataURL('image/jpeg', 0.87).split(',').at(-1)!,
        }
      }, name)
      if (register) {
        recognized.set(createHash('sha256').update(Buffer.from(buffer.jpeg, 'base64')).digest('hex'), recognition)
        runtime.moduleHost.ports.resolve(CLINICAL_EVIDENCE_PORT).attachDocumentRecognition?.(recognized)
      }
      return { name, mimeType: 'image/png', buffer: Buffer.from(buffer.png, 'base64') }
    }
    const shot = async (id: string) => {
      for (const [width, height] of [
        [390, 844],
        [1440, 900],
      ] as const) {
        await page.setViewportSize({ width, height })
        if (id === 'open-first') {
          const ticket = button('本次挂号')
          await expect(ticket.locator('.num')).toHaveText('018号')
          await expect(ticket).toContainText('CM-OP-20261218-000018')
        }
        if (id === 'review' || id === 'degraded-review') {
          const dialog = page.getByRole('dialog')
          const raw = id === 'degraded-review'
          await expect(dialog.getByRole('heading', { level: 2 })).toHaveText(raw ? '您提供的内容' : '整理的情况')
          await expect(dialog.getByText(raw ? '您说的话' : '主要情况')).toBeVisible()
          await expect(dialog.getByText(raw ? '主要情况' : '您说的话')).toHaveCount(0)
        }
        if (id === 'receipt') {
          await expect(button('本次挂号')).toContainText('前面 4 人')
          await expect(page.getByText(/已交给医生 · \d\d:\d\d/)).toBeVisible()
        }
        if (id === 'up-recognized') {
          await expect(page.getByText('收到了，是市北检验中心 2026-12-01 的血常规报告，共 2 页，会交给医生核对。')).toBeVisible()
          const report = page.getByRole('button', { name: /外院血常规报告/ })
          await expect(report).toContainText('市北检验中心 · 2026-12-01 · 2 页')
          await expect(report.getByText('待医生核对')).toBeVisible()
          await expect(reply).toHaveValue('我还想补充一下')
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
        if (process.env.CLINMESH_PATIENT_SHOTS)
          await page.screenshot({
            path: join(process.env.CLINMESH_PATIENT_SHOTS, 'app-' + id + '-' + width + 'x' + height + '.png'),
            animations: 'disabled',
          })
      }
    }
    let phase: 'waiting' | 'called' | 'received' = 'waiting'
    let ahead: number | undefined = 4
    tasks.bindWaitingRoom(() => ({
      registration: {
        hospital: '市立健康中心',
        department: '内科门诊',
        visitDate: '2026-12-18',
        slotLabel: '普通号',
        room: '二楼 05 诊室',
        sessionPeriod: '下午',
      },
      waiting: { phase, doctor: '周医生', ticketNumber: 'CM-OP-20261218-000018', aheadCount: ahead, voiceAllowed: false },
    }))
    async function consultation() {
      const started = await startConsultationCase(runtime, server.password)
      return {
        registration: started, caseId: started.outpatientCaseId, patient: { id: started.patientId }, triage: started,
        doctorCookie: await signIn(runtime, 'doctor@demo.clinmesh.local', server.password),
        registrarCookie: await signIn(runtime, 'registrar@demo.clinmesh.local', server.password),
      }
    }
    async function open(text: string, fields: object = {}) {
      const visit = group === '资料和降级' ? await consultation() : await createTriagedCase(runtime, server.password)
      const { registrationId, encounterId } = visit.registration
      const { actor } = await runtime.identity.resolveSessionContext(new Headers({ cookie: visit.registrarCookie }))
      tasks.authorizeRecords(actor, { visitId: registrationId, patientId: visit.patient.id }, [
        { id: 'doc', type: 'document', origin: 'hospital', name: '血液常规', source: '本院检验中心', date },
        { id: 'rx', type: 'prescription', name: '合成片甲', alias: '常用药', dose: '每日一次', date, dept: '内科门诊' },
        {
          id: 'metric',
          type: 'metric',
          name: '血红蛋白',
          value: '145',
          unit: 'g/L',
          ref: '120–160 g/L',
          source: '本院检验中心',
          date,
        },
      ])
      const issued = await runtime.app.request('/api/his/v1/identity/patient-channel/entries', {
        method: 'POST',
        headers: commandHeaders(visit.registrarCookie),
        body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: registrationId } }),
      })
      output = { ...base, reply: text, ...fields }
      await page.goto(origin + issueEntryResponseSchema.parse(await issued.json()).entryPath)
      await expect(page.getByText(text, { exact: true })).toBeVisible()
      return async () => {
        phase = 'received'
        const result = await runtime.app.request('/api/his/v1/encounters/' + encounterId + '/actions/start-first-visit', {
          method: 'POST',
          headers: commandHeaders(visit.doctorCookie),
          body: JSON.stringify({
            input: {},
            expectedVersions: { ['Encounter/' + encounterId]: '2', ['Task/' + visit.triage.doctorTaskId]: '1' },
          }),
        })
        expect(result.status).toBe(200)
        await expect(page.getByText(/医生已接诊/)).toBeVisible()
        return visit
      }
    }
    async function send(text: string, response: string, fields: object = {}) {
      output = { ...base, reply: response, ...fields }
      await reply.fill(text)
      const result = page.waitForResponse((res) => res.url().endsWith('/previsit/task') && res.request().method() === 'POST')
      await page.getByRole('form').getByRole('button', { name: '发送' }).click()
      const res = await result
      expect(res.status()).toBe(200)
      await expect(reply).toBeEnabled()
      const contentType = res.headers()['content-type'] ?? ''
      if (contentType.includes('text/event-stream')) {
        const snapshot = await page.evaluate(async () => {
          const state = history.state as { page?: string } | null
          const taskRes = await fetch('/api/patient-channel/previsit/task', {
            cache: 'no-store',
            headers: { 'X-Patient-Page': state?.page ?? '' },
          })
          if (!taskRes.ok) throw new Error('读取任务快照失败: ' + taskRes.status)
          return taskRes.json() as Promise<unknown>
        })
        return previsitTaskViewSchema.parse(snapshot)
      }
      return previsitTaskViewSchema.parse(await res.json())
    }
    try {
      if (group === '开场和对话') {
        await open('您好，我是这次门诊的助手。您可以先聊聊来意。')
        await shot('open-first')
        await open('又见面了。今天想继续聊上回的情况吗？', { guides: ['继续上次的话题', '这次有别的事', '都想聊聊'] })
        await shot('open-return')
        await open('有一份近期的检验结果，您想一起看看吗？', {
          guides: ['请帮我看看', '暂时不看'],
          card: card('document', 'doc'),
        })
        await expect(page.getByText('血液常规')).toBeVisible()
        await shot('open-report')
        await send('我不太会讲', '可以从日常生活里的变化说起。', { guides: ['早上起床时', '做家务时'] })
        await shot('open-hard')
        await send('我替妈妈讲，她总睡不好', '我会按您母亲的情况记录。', { speakingFor: 'mother' })
        await expect(page.getByText('代填 · 母亲')).toBeVisible()
        await shot('proxy')
        await open('您好，您这次想看什么？')
        const v = await send('前天头晕，昨天反酸', '我记下了这两件事。您当时在做什么？', {
          changes: [historyEvent('symptom.dizziness', { time: '前天' }), historyEvent('symptom.acid-reflux', { time: '昨天' })],
          guides: ['刚起床', '坐车时', '我也不确定'],
        })
        await shot('chat-reply')
        output = { ...base, reply: '当时还记得哪些细节？', guides: ['没吃早饭', '吃过早饭了'] }
        await click('刚起床')
        await expect(page.getByText('没吃早饭')).toBeVisible()
        await shot('chat-sent')
        await send('还没洗脸', '您能描述一下当时的感受吗？')
        await shot('chat-open')
        await send('这里不舒服', '在图上指给我看吧。', { card: card('location'), guides: ['我用话说吧', '不太确定位置'] })
        await click('胸骨后')
        await click('左臂 / 左手')
        await shot('chat-location')
        await send('还是看一下顺序', '这样记准确吗？', { card: card('timeline', ...v.visitFacts.facts.map((f) => f.factId)) })
        await expect(button('对的')).toBeVisible()
        await shot('chat-timeline')
        await send('想看看化验结果', '这是您报告里的结果和参考范围。', { card: card('metric', 'metric') })
        await expect(page.getByText('145')).toBeVisible()
        await shot('chat-explain')
        await send('之前的处方呢', '这些药您还在用吗？', { card: card('prescription', 'rx') })
        await expect(page.getByText('合成片甲')).toBeVisible()
        await shot('chat-meds')
        await send('好像不是前天', '您记得头晕是哪天开始的吗？', { guides: ['周一早晨', '周二晚上'] })
        await shot('chat-conflict')
        await send('是另外那次', '您指哪一次？', { guides: ['这次头晕', '反酸那次'] })
        await shot('chat-clarify')
        await send('现在非常难受', '请找工作人员', { needsOnsite: true, guides: ['不该显示'] })
        await expect(page.getByRole('group', { name: '可以这样回复' })).toHaveCount(0)
        await shot('urgent')
      } else if (group === '交接和核对') {
        ahead = undefined
        await open('欢迎，今天来门诊是为了什么？')
        await expect(page.getByText('暂无排队信息')).toBeVisible()
        await expect(page.getByText(/前面|即将叫号/)).toHaveCount(0)
        await shot('q-unknown')
        ahead = 0
        await open('请告诉我今天的来意。')
        await send('我在候诊', '您可以核对了。', { closure: 'calling' })
        await expect(page.getByText('即将叫号')).toBeVisible()
        await shot('q-soon')
        phase = 'called'
        await send('我看到了', '好的。')
        await expect(page.getByText('请进 二楼 05 诊室')).toBeVisible()
        await shot('q-called')
        phase = 'waiting'
        ahead = 4
        const start = await open('请说说今天的情况。')
        const first = await send('周三头晕\n周五胃痛。可以游泳吗？', '记下了。', {
          questions: ['可以游泳吗？'],
          changes: [
            historyEvent('symptom.dizziness', { quote: 1, time: '周三' }),
            historyEvent('symptom.abdominal-pain', { quote: 2, time: '周五' }),
          ],
        })
        const index = (view: typeof first, concept: string) => {
          const position = view.visitFacts.facts.findIndex(f => f.concept === concept)
          expect(position, concept).toBeGreaterThanOrEqual(0)
          return position
        }
        await send('周四头晕\n周六胃痛', '已按您说的改了这两处。', {
          changes: [
            historyEvent('symptom.dizziness', { quote: 1, time: '周四', factId: index(first, 'symptom.dizziness') }),
            historyEvent('symptom.abdominal-pain', { quote: 2, time: '周六', factId: index(first, 'symptom.abdominal-pain') }),
          ],
        })
        await shot('chat-multi')
        const latest = await send('还有一张化验单', '您可以把化验单也传上来。', {
          closure: 'clear',
          clues: [{ title: '化验单', quote: '化验单' }],
        })
        await shot('end-wrap')
        await page.getByText('看一下，交给医生').click()
        const dialog = page.getByRole('dialog')
        await expect(dialog.getByText('已改')).toHaveCount(2)
        await expect(dialog.getByRole('button', { name: '周六腹痛 已改', exact: true })).toBeVisible()
        await shot('review')
        await dialog.getByRole('button', { name: '周四头晕 已改', exact: true }).click()
        await expect(dialog.locator('mark')).toHaveText(['周三头晕', '周四头晕'])
        await shot('source')
        await page.getByLabel('更正内容').fill('周日头晕')
        output = { ...base, reply: '已经更正。', changes: [
          historyEvent('symptom.dizziness', { time: '周日', factId: index(latest, 'symptom.dizziness') }),
        ] }
        await click('改')
        await expect(page.getByText('已经更正。')).toBeVisible()
        await send('到这就可以了', '您再看一下记录吧。', { closure: 'declined' })
        await shot('end-say')
        await reply.fill('今天已经好多了')
        await page.getByText('看一下，交给医生').click()
        await click('交给医生')
        await expect(page.getByText('还有一句没发送')).toBeVisible()
        await shot('unsent')
        output = { ...base, reply: '新情况也记下了。' }
        await click('发送后再交')
        await expect(page.getByText('新情况也记下了。')).toBeVisible()
        await page.getByText('查看', { exact: true }).click()
        await click('交给医生')
        await expect(page.getByText('二楼 05 诊室 · 周医生', { exact: true })).toBeVisible()
        await shot('receipt')
        await click('查看')
        await expect(dialog.getByRole('button', { name: '交给医生' })).toHaveCount(0)
        await click('关闭')
        await start()
        await shot('after')
        await click('补充资料')
        await page.getByLabel('相册').setInputFiles([await file('报告单.png'), await file('药盒.png')])
        await expect(page.getByText('第 2 页', { exact: true })).toBeVisible()
        await expect(page.getByText('未能识别，医生会查看原图。')).toBeVisible()
        // 接诊后面板刷新会用逐页换版列表替换本地回执，核对状态以对话中的整批回执为准。
        await expect(button('报告单.png · 2 页 待医生核对').getByText('待医生核对')).toBeVisible()
        await click('补充资料')
        const replacements = page.getByRole('dialog', { name: '补充资料' }).getByText('换版', { exact: true })
        await expect(replacements).toHaveCount(2)
        await expect(replacements.first()).toBeVisible()
        await expect(replacements.last()).toBeVisible()
        await shot('after-upload')
        phase = 'waiting'
        const receive = await open('请说说这次想问什么。')
        await send('我有一份检验单', '您可以上传。')
        await receive()
        await shot('after-auto')
      } else {
        const receive = await open('您好，有什么想说的？')
        await send('我带了照片', '可以直接上传照片。')
        await click('添加资料')
        await shot('up-choose')
        let release!: () => void
        const pending = new Promise<void>((resolve) => {
          release = resolve
        })
        let attempts = 0
        await page.route('**/patient-channel/documents', async (route) => {
          if (route.request().method() === 'POST' && ++attempts === 2) {
            await pending
            return route.fulfill({ status: 200, json: {} })
          }
          return route.continue()
        })
        const uploaded = page.waitForResponse(res => res.url().endsWith('/patient-channel/documents') && res.request().method() === 'POST')
        await page.getByLabel('相册').setInputFiles([await file('资料甲.png', true), await file('资料乙.png', true)])
        await reply.fill('我还想补充一下')
        await expect(page.getByText('第 1 页', { exact: true })).toBeVisible()
        await shot('up-progress')
        release()
        await expect(page.getByText(/重试第 2 页/)).toBeVisible()
        await shot('up-failed')
        await page.getByText(/重试第 2 页/).click()
        await expect(page.getByText('第 2 页', { exact: true })).toBeVisible()
        expect(attempts).toBe(3)
        await expect(page.getByText('待医生核对')).toBeVisible()
        await shot('up-recognized')
        await click('查看第 1 页')
        await click('第 2 页')
        await expect(page.getByRole('dialog').getByRole('img')).toHaveAttribute('alt', '资料乙.png')
        await shot('up-viewer')
        await click('删除')
        await expect(page.getByRole('dialog')).toHaveCount(0)
        await expect(page.getByText('第 2 页', { exact: true })).toHaveCount(0)
        await reply.clear()
        const original = documentReceiptSchema.parse(await (await uploaded).json())
        expect(original.recognition).toEqual(recognition)
        const referenced = await send('还有一页是什么资料？', '请看看这份报告。', { card: card('document', original.documentId) })
        expect(referenced.turns.at(-1)?.presentation).toMatchObject({
          type: 'document', items: [{ id: original.documentId, origin: 'external', ...recognition }],
        })
        await click('添加资料')
        await page.getByLabel('拍照').setInputFiles(await file('心电图.png'))
        await expect(page.getByText('未能识别，医生会查看原图。')).toBeVisible()
        const log = page.getByRole('log')
        expect.soft(await log.innerText()).toMatch(/我带了照片[\s\S]*第 1 页[\s\S]*还有一页是什么资料[\s\S]*未能识别/)
        expect.soft(await button('查看第 1 页').count()).toBe(2)
        await shot('up-between')
        await button('查看第 1 页').first().click()
        await expect(page.getByRole('dialog').getByRole('button', { name: '第 2 页' })).toHaveCount(0)
        await click('返回')
        await send('我还想问点别的', '', { changes: null })
        await shot('degraded')
        await page.getByText('查看', { exact: true }).click()
        await expect(page.getByText('您说的话')).toBeVisible()
        await shot('degraded-review')
        await click('关闭')
        const { doctorCookie, caseId, registration } = await receive()
        const { encounterId } = registration
        await satisfyOutpatientOrderPrerequisites(runtime, doctorCookie, caseId)
        const closed = page.waitForResponse(res => res.url().endsWith('/previsit/task') && res.status() === 401)
        for (const [action, input] of [
          ['medication-conclusion/actions/confirm-no-medication', { expectedDraftVersion: 0 }],
          ['actions/complete', {}],
        ] as const) {
          const response = await runtime.app.request('/api/his/v1/doctor/cases/' + caseId, { headers: { cookie: doctorCookie } })
          const detail = doctorCaseDetailSchema.parse(await response.json())
          const result = await runtime.app.request('/api/his/v1/encounters/' + encounterId + '/' + action, {
            method: 'POST', headers: commandHeaders(doctorCookie),
            body: JSON.stringify({ input, expectedVersions: { ['Encounter/' + encounterId]: detail.encounter.versionId } }),
          })
          if (!result.ok) throw new Error(action + ' ' + apiErrorSchema.parse(await result.json()).error.message)
          expect(result.status).toBe(200)
        }
        await expect(page.getByText('本次就诊已结束')).toBeVisible()
        const rejection = await closed
        expect(apiErrorSchema.parse(await rejection.json()).error.code).toBe('PATIENT_CHANNEL_VISIT_ENDED')
        expect(rejection.request().headers()['x-previsit-wait']).toBeTruthy()
        await expect(button('补充资料')).toHaveCount(0)
        // Chromium 会为完诊后被拒绝的长轮询记录一次 HTTP 401。
        expect(errors).toEqual([rejection.url() + ' Failed to load resource: the server responded with a status of 401 (Unauthorized)'])
        await shot('closed')
      }
      if (group !== '资料和降级') expect(errors).toEqual([])
    } finally {
      await page.close()
      await server.close()
    }
  })
}
