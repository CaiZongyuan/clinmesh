import { randomUUID } from 'node:crypto'
import type { Browser, Page, Response } from '@playwright/test'
import { z } from 'zod'
import {
  billingCaseSchema, commandResponseSchema,
  paymentPreviewResponseSchema, paymentResponseSchema,
  PRACTITIONER_ROLE_HEADER, triageQueueSchema, triageResponseSchema, type SessionContext,
} from '../../packages/contracts/src/his.ts'
import { signClinicalChangesetResponseSchema } from '../../packages/contracts/src/clinical-proposal.ts'
import { authoredCasePackPrepareResponseSchema } from '../../packages/contracts/src/inpatient-pci-data.ts'
import { intakeViewSchema, patientSessionSchema } from '../../packages/contracts/src/patient-channel.ts'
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
  simulatorRule: 'success' | 'ambiguous' | 'decline' = 'success') {
  const role = (code: string) => staff.find(item => item.actor.roleCode === code)!
  const admin = role('administrator')
  const registrar = role('registrar')
  const nurse = role('triage-nurse')
  const doctor = role('outpatient-doctor')
  const cashier = role('cashier')
  let active = true
  function stop(reason = '已转人工。请先核对在途操作和原单回执，勿重复办理。') {
    if (active) console.info(reason)
    active = false
  }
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
    await page.route(filter, async route => {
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
        page.waitForResponse(response => response.url() === url && response.request().method() === 'POST'),
        page.getByRole('button', { name: label, exact: true }).click(),
      ])
      ensure(result.ok())
      return await result.json()
    } finally { await page.unroute(filter) }
  }

  async function register(response: Response) {
    await verify()
    const draft = authoredCasePackPrepareResponseSchema.parse(await response.json()).data.cases
      .find(entry => entry.draftId === 'fh-premature-cad-clue-v1')?.case
    ensure(draft?.status === 'brief-ready' && draft.workspaceId === admin.actor.workspaceId)
    await registrar.page.goto(origin + '/registration')
    await focus(registrar.page)
    await registrar.page.getByRole('combobox', { name: '号别' }).filter({ hasText: '冠心病专病门诊' }).waitFor()
    const started = await clickRegistrar('确认挂号', 'synthetic-cases/' + encode(draft.caseId) + '/actions/start-outpatient-visit', body => {
      const request = startSyntheticCaseRequestSchema.parse(body)
      return request.visitTypeId === 'visit-specialist-cad' && request.expectedCaseRevision === draft.revision
        && request.activeBriefRevision === draft.activeBriefRevision
    })
    const visit = commandResponseSchema(startSyntheticCaseResultSchema).parse(started).data
    ensure(visit.syntheticCaseId === draft.caseId)
    const issued = await clickRegistrar('签发诊前入口', 'identity/patient-channel/entries', body => {
      const { input } = issueEntryRequestSchema.parse(body)
      return input.scopeKind === 'previsit' && input.scopeId === visit.registrationId
    })
    const { entryPath } = issueEntryResponseSchema.parse(issued)
    ensure(active && entryPath?.startsWith('/p/previsit#'))
    const patient = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 390, height: 820 } })
    await patient.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
    patientOpened(patient)
    let submitted = false
    let binding: string | undefined
    patient.on('response', result => {
      if (!active || submitted || result.request().method() !== 'POST') return
      if (result.url() !== origin + '/api/patient-channel/previsit' && result.url() !== origin + '/api/patient-channel/exchange') return
      void (async () => {
        ensure(result.ok())
        if (result.url().endsWith('/exchange')) {
          const session = patientSessionSchema.parse(await result.json())
          ensure(!binding && session.scopeKind === 'previsit' && session.scopeId === visit.registrationId)
          binding = z.uuid().parse(result.headers()['x-patient-page'])
          return
        }
        ensure(binding && result.request().headers()['x-patient-page'] === binding)
        const view = intakeViewSchema.parse(await result.json())
        if (view.status !== 'submitted' || submitted) return
        submitted = true
        await triage(visit, view.urgent)
      })().catch(() => stop('预问诊或分诊未核实，请在 3 分诊台人工核对。'))
    })
    await patient.goto(origin + entryPath)
    console.info('8  患者本人或代述人完成预问诊。')
  }

  async function triage(visit: Visit, urgent: boolean) {
    await verify()
    if (urgent) {
      stop('紧急症状，已停止自动办理，立即交医护人员处理。')
      await focus(nurse.page)
      await selectTask(nurse.page, visit.outpatientCaseId)
      return
    }
    const queue = triageQueueSchema.parse(await api(nurse, 'triage/queue?page=1&pageSize=20&status=pending'))
    const item = queue.items.find(row => row.caseId === visit.outpatientCaseId)
    ensure(item && item.encounterId === visit.encounterId && item.patient.id === visit.patientId && item.taskId === visit.queueTaskId && !item.riskFlags.length)
    console.info('合成分诊 · 三级，36.6 ℃，脉搏 78，呼吸 18，血压 128/78，血氧 98%。')
    await verify()
    const triaged = triageResponseSchema.parse(await api(nurse, 'encounters/' + encode(visit.encounterId) + '/actions/record-triage', {
      expectedVersions: { ['Encounter/' + visit.encounterId]: item.encounterVersion, ['Task/' + item.taskId]: item.taskVersion },
      input: {
        acuityCode: 'level-3', chiefComplaint: '详见本次患者预问诊自述（合成分诊体征）',
        bloodPressure: { diastolicMmHg: 78, systolicMmHg: 128 }, oxygenSaturationPct: 98, pulseBpm: 78, respirationBpm: 18, temperatureC: 36.6,
      },
    }))
    ensure(active && triaged.data.encounterId === visit.encounterId)
    watchOrders(visit)
    await focus(doctor.page)
    const queueTab = doctor.page.getByRole('tab', { name: '待诊', exact: true })
    if (await queueTab.isVisible()) await queueTab.click()
    console.info('请医生本人接诊、签发及复核。仅自动模拟收取本次签发的检验、功能检查和放射费用。')
  }

  function watchOrders(visit: Visit) {
    const signed = origin + his + 'clinical-changesets/actions/sign'
    const seen = new Set<string>()
    let tail = Promise.resolve()
    doctor.page.on('response', response => {
      if (!active || response.url() !== signed || !response.ok() || response.request().method() !== 'POST') return
      tail = tail.then(async () => {
        ensure(response.request().headers()[PRACTITIONER_ROLE_HEADER.toLowerCase()] === doctor.actor.practitionerRoleId)
        for (const { id, category, label } of signedOrders(signClinicalChangesetResponseSchema.parse(await response.json()).data, visit)) {
          if (seen.has(id)) continue
          seen.add(id)
          await verify()
          await pay(visit, id, category, label)
        }
      }).catch(() => stop('请在 5 收费台核对原申请和支付回执。已停止自动办理。'))
    })
  }

  async function pay(visit: Visit, requestId: string, category: string, label: string) {
    const caseId = visit.outpatientCaseId
    const bill = billingCaseSchema.parse(await api(cashier, 'billing/cases/' + encode(caseId)))
    ensure(bill.caseId === caseId && bill.encounterId === visit.encounterId && bill.patient.id === visit.patientId)
    const charge = bill.charges.find(item => item.requestId === requestId && item.category === category)
    ensure(charge)
    const { chargeItemId, chargeVersion, amountFen } = charge
    const manual = async (status: string) => {
      stop('支付未核实，已转人工。请在 5 收费台核对原单，勿重复支付。')
      await focus(cashier.page)
      await cashier.page.locator('#billing-category-filter').click({ timeout: 4000 })
      await cashier.page.getByRole('option', { name: label, exact: true }).click()
      await cashier.page.getByRole('tab', { name: status, exact: true }).click()
      await selectTask(cashier.page, chargeItemId)
    }
    const attempt = bill.payments.find(item => item.outcome !== 'success' &&
      (item.chargeItemId === chargeItemId || item.allocations?.some(row => row.chargeItemId === chargeItemId)))
    if (attempt) return manual(attempt.outcome === 'ambiguous' ? '结果未知' : '已拒绝')
    ensure(bill.paymentsPagination.total === bill.payments.length && charge.status === 'billable' && amountFen > 0 && charge.remainingFen === amountFen)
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
    if (result.outcome !== 'success') return manual(result.outcome === 'ambiguous' ? '结果未知' : '已拒绝')
    ensure(result.amountFen === amountFen)
    console.info(label + '合成支付成功，已交医技系统执行。')
  }

  console.info('请管理员在黄金案例中选择冠心病门诊。')
  const prepare = origin + '/api/sim/v1/synthetic-cases/golden-pack/prepare'
  const chosen = (response: Response) => {
    if (!active || response.url() !== prepare || response.request().method() !== 'POST') return
    admin.page.off('response', chosen)
    const input = z.object({ input: z.object({ journey: z.literal('coronary-outpatient'), expectedEpoch: z.literal(admin.actor.epoch) }) })
    if (!response.ok() || !input.safeParse(response.request().postDataJSON()).success) return stop('未确认本次选例，请人工核对。')
    void register(response).catch(() => stop('未完成挂号或签发，请在 2 挂号台核对原回执。'))
  }
  admin.page.on('response', chosen)
  return { stop }
}
