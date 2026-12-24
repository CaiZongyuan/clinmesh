import { randomUUID } from 'node:crypto'
import type { Browser, Page, Response } from '@playwright/test'
import { z } from 'zod'
import {
  billingCaseSchema, commandResponseSchema, encounterCompletionResponseSchema,
  paymentPreviewResponseSchema, paymentResponseSchema,
  PRACTITIONER_ROLE_HEADER, triageQueueSchema, triageResponseSchema, type SessionContext,
} from '../../packages/contracts/src/his.ts'
import { signClinicalChangesetResponseSchema } from '../../packages/contracts/src/clinical-proposal.ts'
import { authoredCasePackPrepareResponseSchema, goldenCasePackPrepareRequestSchema } from '../../packages/contracts/src/inpatient-pci-data.ts'
import { previsitTaskViewSchema } from '../../packages/contracts/src/previsit-task.ts'
import { patientSessionSchema } from '../../packages/contracts/src/patient-channel.ts'
import { issueEntryRequestSchema, issueEntryResponseSchema } from '../../packages/contracts/src/patient-channel-issue.ts'
import { startSyntheticCaseRequestSchema, startSyntheticCaseResultSchema } from '../../packages/contracts/src/scenario.ts'

export interface Staff {
  page: Page
  actor: SessionContext['actor']
  headers: Record<string, string>
  verify(): Promise<void>
}
type Visit = z.infer<typeof startSyntheticCaseResultSchema>
const labels = { laboratory: '检验费用', examination: '功能检查费用', imaging: '放射费用' }
const issued = z.object({ requests: z.array(z.object({ id: z.string().min(1) })).min(1) })

type Signed = z.infer<typeof signClinicalChangesetResponseSchema>['data']
type SignedGroup = Pick<Signed['groups'][number], 'groupKind' | 'status' | 'investigationKind' | 'receipt'>
export function signedOrders(
  { changeset, groups }: { changeset: Pick<Signed['changeset'], 'subjectKind' | 'subjectId' | 'patientId'>; groups: SignedGroup[] },
  visit: Pick<Visit, 'outpatientCaseId' | 'patientId'>,
) {
  if (changeset.subjectKind !== 'outpatient' || changeset.subjectId !== visit.outpatientCaseId) return []
  ensure(changeset.patientId === visit.patientId)
  return groups.flatMap(group => {
    if (group.groupKind !== 'investigation-batch' || group.status !== 'committed') return []
    const category = group.investigationKind
    if (category !== 'laboratory' && category !== 'examination' && category !== 'imaging') return []
    return issued.parse(group.receipt?.data ?? group.receipt).requests.map(({ id }) => ({ id, category, label: labels[category] }))
  })
}

const his = '/api/his/v1/'
const encode = encodeURIComponent

function ensure(condition: unknown): asserts condition {
  if (!condition) throw new Error('无法确认交接条件')
}

async function api(staff: Staff, path: string, data?: unknown) {
  const response = await staff.page.request.fetch(staff.headers.origin + his + path, {
    headers: { ...staff.headers, ...(data ? { 'idempotency-key': randomUUID() } : {}) },
    method: data ? 'POST' : 'GET', data, maxRedirects: 0, timeout: 15_000,
  })
  ensure(response.ok())
  return response.json()
}

async function focus(page: Page) {
  await page.bringToFront()
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
}

async function selectTask(page: Page, id: string) {
  ensure(/^[a-zA-Z0-9_.:-]+$/.test(id))
  await page.locator('[data-agent-selection="' + id + '"]').click({ timeout: 4000 })
}

export function startHandoff(browser: Browser, staff: Staff[], origin: string, patientOpened: (page: Page) => void,
  simulatorRule: 'success' | 'ambiguous' | 'decline' = 'success', initialManual = false) {
  const role = (code: string) => staff.find(item => item.actor.roleCode === code)!
  const admin = role('administrator')
  const registrar = role('registrar')
  const nurse = role('triage-nurse')
  const doctor = role('outpatient-doctor')
  const cashier = role('cashier')
  let active = true
  let manual = initialManual
  let locked = false
  let doctorReady = false
  let message = '请选择胸闷案例。办理中锁定模式，下一岗位交接前可切换。'
  let target: { label: string; page: Page } | undefined
  const history: string[] = []
  const notify = () => admin.page.evaluate(() => window.dispatchEvent(new Event('journey-change'))).catch(() => false)
  function update(text: string, busy = true, task?: typeof target) {
    if (!active) return
    message = text
    locked = busy
    target = task
    history.push(text)
    void notify()
  }
  function stop(reason = '已转人工。请先核对在途操作和原单回执，勿重复办理。', task = target) {
    if (!active) return
    console.info(reason)
    update(reason, true, task)
    active = false
  }
  const ready = admin.page.exposeBinding('clinmeshJourney', async ({ frame }, action: unknown) => {
    ensure(frame === admin.page.mainFrame() && frame.url() === origin + '/scenario-data')
    if (action !== 'status') {
      await admin.verify()
      if (action === 'task' && target) {
        await staff.find(item => item.page === target?.page)?.verify()
        if (target) await focus(target.page)
      }
      if (action === 'doctor' && doctorReady) {
        await doctor.verify()
        await focus(doctor.page)
      }
      if ((action === 'auto' || action === 'manual') && !locked && active) {
        manual = action === 'manual'
        history.push(manual ? '切换为逐岗核对' : '切换为自动交接')
      }
    }
    return { manual, locked, stopped: !active, message, task: target?.label ?? null, doctor: doctorReady, history }
  }).then(notify).catch(() => stop('交接入口未连接，请人工核对。'))
  async function verify() {
    ensure(active)
    await Promise.all([admin, registrar, nurse, doctor, cashier].map(async item => {
      const { epoch, scenarioRunId, workspaceId } = item.actor
      ensure(!item.page.isClosed() && epoch === admin.actor.epoch && scenarioRunId === admin.actor.scenarioRunId && workspaceId === admin.actor.workspaceId)
      await item.verify()
    }))
    ensure(active)
  }

  // Guard the browser's actual outgoing command before allowing either click through.
  async function clickRegistrar(label: string, path: string, matches: (body: unknown) => boolean) {
    const page = registrar.page
    const url = origin + his + path
    const filter = (target: URL) => target.pathname.startsWith(his)
    // 与岗位的常驻路由共用上下文，避免移除最后一条页面路由时 Playwright 自动放行在途请求。
    const context = page.context()
    await context.route(filter, async route => {
      const request = route.request()
      if (request.method() === 'GET') return route.fallback()
      try {
        ensure(request.url() === url && request.method() === 'POST' && matches(request.postDataJSON()))
        ensure(request.headers()[PRACTITIONER_ROLE_HEADER.toLowerCase()] === registrar.actor.practitionerRoleId)
        await verify()
      } catch {
        stop('挂号请求或岗位已变化，转人工核对。')
        return route.abort()
      }
      return route.fallback()
    })
    try {
      ensure(active)
      const [result] = await Promise.all([
        page.waitForResponse(response => response.url() === url && response.request().method() === 'POST', { timeout: manual ? 0 : 30_000 }),
        manual ? update('等待挂号员 · ' + label, true, { page, label: '进入挂号台' }) : page.getByRole('button', { name: label, exact: true }).click(),
      ])
      ensure(result.ok())
      return await result.json()
    } finally { await context.unroute(filter) }
  }

  async function register(response: Response) {
    await verify()
    const { selection } = goldenCasePackPrepareRequestSchema.parse(response.request().postDataJSON()).input
    const pack = authoredCasePackPrepareResponseSchema.parse(await response.json()).data
    ensure(selection && pack.packageVersion === selection.version && pack.cases.length === 1)
    const draft = pack.cases.find(entry => entry.draftId === selection.draftId)?.case
    ensure(draft?.status === 'brief-ready' && draft.workspaceId === admin.actor.workspaceId)
    await registrar.page.goto(origin + '/registration')
    if (manual) await focus(registrar.page)
    ensure(/^[a-zA-Z0-9_.:-]+$/.test(draft.caseId))
    const candidate = registrar.page.locator('[data-agent-selection="' + draft.caseId + '"]')
    if (await candidate.getAttribute('aria-pressed') !== 'true') await candidate.click()
    await registrar.page.getByRole('combobox', { name: '号别' }).filter({ hasText: '冠心病专病门诊' }).waitFor()
    const started = await clickRegistrar('确认挂号', 'synthetic-cases/' + encode(draft.caseId) + '/actions/start-outpatient-visit', body => {
      const request = startSyntheticCaseRequestSchema.parse(body)
      return request.visitTypeId === 'visit-specialist-cad' && request.expectedCaseRevision === draft.revision
        && request.activeBriefRevision === draft.activeBriefRevision
    })
    const visit = commandResponseSchema(startSyntheticCaseResultSchema).parse(started).data
    ensure(visit.syntheticCaseId === draft.caseId)
    await admin.page.evaluate(() => window.dispatchEvent(new Event('focus')))
    if (selection.participation === 'ai') return triage(visit, false)
    const issued = await clickRegistrar('签发诊前入口', 'identity/patient-channel/entries', body => {
      const { input } = issueEntryRequestSchema.parse(body)
      return input.scopeKind === 'previsit' && input.scopeId === visit.registrationId
    })
    const { entryPath } = issueEntryResponseSchema.parse(issued)
    ensure(active && entryPath?.startsWith('/p/previsit#'))
    const patient = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 390, height: 820 } })
    await patient.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
    patientOpened(patient)
    update('挂号完成 · 请患者填写预问诊', false, { label: '进入患者端', page: patient })
    let submitted = false
    let binding: string | undefined
    patient.on('response', result => {
      if (!active || submitted || result.request().method() !== 'POST') return
      if (result.url() !== origin + '/api/patient-channel/previsit/task' && result.url() !== origin + '/api/patient-channel/exchange') return
      void (async () => {
        ensure(result.ok())
        if (result.url().endsWith('/exchange')) {
          const session = patientSessionSchema.parse(await result.json())
          ensure(!binding && session.scopeKind === 'previsit' && session.scopeId === visit.registrationId)
          binding = z.uuid().parse(result.headers()['x-patient-page'])
          return
        }
        ensure(binding && result.request().headers()['x-patient-page'] === binding)
        if ((result.headers()['content-type'] ?? '').includes('text/event-stream')) return
        const view = previsitTaskViewSchema.parse(await result.json())
        if (view.receipt?.method !== 'patient' || submitted) return
        submitted = true
        update('正在核对本次预问诊回执')
        const receipt = await patient.request.get(origin + '/api/patient-channel/previsit/task', {
          headers: { 'X-Patient-Page': binding }, maxRedirects: 0, timeout: 15_000,
        })
        ensure(receipt.ok())
        const current = previsitTaskViewSchema.parse(await receipt.json())
        ensure(current.receipt?.method === 'patient' && current.receipt.handedAt === view.receipt.handedAt && current.revision === view.revision)
        await triage(visit, current.turns.some(turn => turn.needsOnsite))
      })().catch(() => stop('预问诊或分诊未核实，请在 3 分诊台人工核对。'))
    })
    await patient.goto(origin + entryPath)
    console.info('8  患者本人或代述人完成预问诊。')
  }

  async function triage(visit: Visit, urgent: boolean) {
    await verify()
    if (urgent) {
      stop('紧急症状，已停止自动办理，立即交医护人员处理。', { label: '进入分诊台', page: nurse.page })
      await focus(nurse.page)
      await selectTask(nurse.page, visit.outpatientCaseId)
      return
    }
    const queue = triageQueueSchema.parse(await api(nurse, 'triage/queue?page=1&pageSize=20&status=pending'))
    const item = queue.items.find(row => row.caseId === visit.outpatientCaseId)
    ensure(item && item.encounterId === visit.encounterId && item.patient.id === visit.patientId && item.taskId === visit.queueTaskId && !item.riskFlags.length)
    const path = 'encounters/' + encode(visit.encounterId) + '/actions/record-triage'
    if (manual) {
      await focus(nurse.page)
      await selectTask(nurse.page, visit.outpatientCaseId)
      update('等待护士核对主诉、体征与分级', true, { label: '进入分诊台', page: nurse.page })
      const response = await nurse.page.waitForResponse(result => result.url() === origin + his + path && result.request().method() === 'POST', { timeout: 0 })
      ensure(response.ok() && response.request().headers()[PRACTITIONER_ROLE_HEADER.toLowerCase()] === nurse.actor.practitionerRoleId)
      ensure(triageResponseSchema.parse(await response.json()).data.encounterId === visit.encounterId)
      await verify()
      return consult(visit)
    }
    update('自动分诊 · 三级，36.6 ℃，脉搏 78，呼吸 18，血压 128/78，血氧 98%。')
    await verify()
    const triaged = triageResponseSchema.parse(await api(nurse, path, {
      expectedVersions: { ['Encounter/' + visit.encounterId]: item.encounterVersion, ['Task/' + item.taskId]: item.taskVersion },
      input: {
        acuityCode: 'level-3', chiefComplaint: '详见本次患者预问诊自述',
        bloodPressure: { diastolicMmHg: 78, systolicMmHg: 128 }, oxygenSaturationPct: 98, pulseBpm: 78, respirationBpm: 18, temperatureC: 36.6,
      },
    }))
    ensure(active && triaged.data.encounterId === visit.encounterId)
    await consult(visit)
  }

  async function consult(visit: Visit) {
    doctorReady = true
    update((manual ? '人工' : '自动') + '分诊完成 · 等待医生接诊与签发', false)
    watchOrders(visit)
    await focus(doctor.page)
    const caseCard = doctor.page.locator(`[data-agent-selection="${visit.outpatientCaseId}"]`)
    const queueTab = doctor.page.getByRole('tab', { name: '待诊', exact: true })
    if (!(await caseCard.isVisible()) && await queueTab.isVisible() && await queueTab.getAttribute('aria-selected') !== 'true') {
      await queueTab.click()
    }
    console.info('请医生本人接诊、签发及复核。仅自动模拟收取本次签发的检验、功能检查和放射费用。')
  }

  function watchOrders(visit: Visit) {
    const signed = origin + his + 'clinical-changesets/actions/sign'
    const seen = new Set<string>()
    let tail = Promise.resolve()
    doctor.page.on('response', response => {
      if (!active || !response.ok() || response.request().method() !== 'POST') return
      if (response.url() === origin + his + 'encounters/' + encode(visit.encounterId) + '/actions/complete') {
        tail = tail.then(async () => {
          const receipt = encounterCompletionResponseSchema.parse(await response.json()).data
          ensure(receipt.encounterId === visit.encounterId && receipt.status === 'completed')
          update('医生已签署完诊 · 本院处方由收费台和药房独立办理。')
          active = false
        }).catch(() => stop('请医生核对完诊回执。'))
        return
      }
      if (response.url() !== signed) return
      tail = tail.then(async () => {
        ensure(response.request().headers()[PRACTITIONER_ROLE_HEADER.toLowerCase()] === doctor.actor.practitionerRoleId)
        for (const { id, category, label } of signedOrders(signClinicalChangesetResponseSchema.parse(await response.json()).data, visit)) {
          if (seen.has(id)) continue
          seen.add(id)
          update('正在核对' + label + '与原单回执')
          await verify()
          await pay(visit, id, category, label)
        }
      }).catch(() => stop('请在收费台核对原申请和支付回执，勿重复支付。', { label: '进入收费台', page: cashier.page }))
    })
  }

  async function pay(visit: Visit, requestId: string, category: string, label: string) {
    const caseId = visit.outpatientCaseId
    const bill = billingCaseSchema.parse(await api(cashier, 'billing/cases/' + encode(caseId)))
    ensure(bill.caseId === caseId && bill.encounterId === visit.encounterId && bill.patient.id === visit.patientId)
    const charge = bill.charges.find(item => item.requestId === requestId && item.category === category)
    ensure(charge)
    const { chargeItemId, chargeVersion, amountFen } = charge
    const task = { label: '进入收费台', page: cashier.page }
    const locate = async (status: string) => {
      if (status !== '待缴') stop('支付' + status + '，请在收费台核对原单，勿重复支付。', task)
      await focus(cashier.page)
      await cashier.page.locator('#billing-category-filter').click({ timeout: 4000 })
      await cashier.page.getByRole('option', { name: label, exact: true }).click()
      await cashier.page.getByRole('tab', { name: status, exact: true }).click()
      await selectTask(cashier.page, chargeItemId)
    }
    const attempt = bill.payments.find(item => item.outcome !== 'success' &&
      (item.chargeItemId === chargeItemId || item.allocations?.some(row => row.chargeItemId === chargeItemId)))
    if (attempt) return locate(attempt.outcome === 'ambiguous' ? '结果未知' : '已拒绝')
    ensure(bill.paymentsPagination.total === bill.payments.length && charge.status === 'billable' && amountFen > 0 && charge.remainingFen === amountFen)
    if (manual) {
      await locate('待缴')
      update('等待收费员核对' + label + '与金额', true, task)
      const response = await cashier.page.waitForResponse(result => {
        if (!result.url().startsWith(origin + his + 'payments/') || !result.url().endsWith('/actions/confirm') || result.request().method() !== 'POST') return false
        const body = z.object({ expectedVersions: z.record(z.string(), z.string()) }).parse(result.request().postDataJSON())
        return body.expectedVersions['ChargeItem/' + chargeItemId] === String(chargeVersion)
      }, { timeout: 0 })
      ensure(response.ok() && response.request().headers()[PRACTITIONER_ROLE_HEADER.toLowerCase()] === cashier.actor.practitionerRoleId)
      const result = paymentResponseSchema.parse(await response.json()).data
      await verify()
      const paid = billingCaseSchema.parse(await api(cashier, 'billing/cases/' + encode(caseId)))
      ensure(paid.caseId === caseId && paid.encounterId === visit.encounterId && paid.patient.id === visit.patientId)
      ensure(paid.payments.some(row => row.paymentId === result.paymentId && row.chargeItemId === chargeItemId && row.outcome === result.outcome))
      if (result.outcome !== 'success') return locate(result.outcome === 'ambiguous' ? '结果未知' : '已拒绝')
      ensure(result.amountFen === amountFen && paid.charges.some(row => row.chargeItemId === chargeItemId && row.remainingFen === 0))
      update(label + '已核对收款回执 · 等待医生复核报告', false)
      await focus(doctor.page)
      return
    }
    const expectedVersions = { ['ChargeItem/' + chargeItemId]: String(chargeVersion) }
    await verify()
    const preview = paymentPreviewResponseSchema.parse(await api(cashier, 'payments/actions/preview', {
      expectedVersions, input: { caseId, category, chargeItemId, simulatorRule },
    })).data
    ensure(preview.chargeItemId === chargeItemId && preview.chargeVersion === chargeVersion && preview.amountFen === amountFen
      && preview.allocations.length === 1 && preview.allocations[0]?.chargeItemId === chargeItemId && preview.expectedOutcome === (simulatorRule === 'decline' ? 'declined' : simulatorRule))
    await verify()
    const result = paymentResponseSchema.parse(await api(cashier, 'payments/' + encode(preview.previewId) + '/actions/confirm', {
      expectedVersions, input: { commitToken: preview.commitToken },
    })).data
    if (result.outcome !== 'success') return locate(result.outcome === 'ambiguous' ? '结果未知' : '已拒绝')
    ensure(result.amountFen === amountFen)
    update(label + '支付成功 · 等待医生复核报告', false)
  }

  console.info('请管理员在黄金案例中选择胸闷案例。')
  const prepare = origin + '/api/sim/v1/synthetic-cases/golden-pack/prepare'
  const chosen = (response: Response) => {
    if (!active || response.url() !== prepare || response.request().method() !== 'POST') return
    admin.page.off('response', chosen)
    const input = z.object({ input: z.object({ journey: z.literal('coronary-outpatient'), expectedEpoch: z.literal(admin.actor.epoch) }) })
    if (!response.ok() || !input.safeParse(response.request().postDataJSON()).success) return stop('未确认本次选例，请人工核对。')
    update(manual ? '正在定位挂号任务' : '正在自动挂号并签发诊前入口')
    void register(response).catch(() => stop('未完成挂号或签发，请在 2 挂号台核对原回执。'))
  }
  admin.page.on('response', chosen)
  return { stop, ready }
}
