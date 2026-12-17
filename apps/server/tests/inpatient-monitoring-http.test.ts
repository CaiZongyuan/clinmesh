import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apiErrorSchema } from '@clinmesh/contracts/his'
import { inpatientListSchema } from '@clinmesh/contracts/inpatient'
import { inpatientFullClinicalResponseSchema } from '@clinmesh/contracts/inpatient-clinical'
import {
  inpatientMonitoringBundleSchema,
  inpatientMonitoringCommandResponseSchema,
  inpatientWardMonitoringOverviewSchema,
} from '@clinmesh/contracts/inpatient-monitoring'
import { afterEach, describe, expect, it } from 'vitest'
import { compactHisOperationOutput } from '../src/modules/agent-runtime/application/agent-his-tools.ts'
import { previewChiefPhysicianAccount } from '../src/modules/identity/index.ts'
import type { createClinMeshRuntime } from '../src/runtime.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

describe('Issue #970: 住院每日照料与健康监测（MEWS / 24h出入量 / POCT血糖 / 护理交班）', () => {
  const runtimes: Array<Awaited<ReturnType<typeof createClinMeshRuntime>>> = []
  const tempDirs: string[] = []

  afterEach(async () => {
    while (runtimes.length > 0) {
      await runtimes.pop()!.close()
    }
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { force: true, recursive: true })
    }
  })

  const createRuntime = async (previewMode = true) => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-inpatient-monitoring-'))
    tempDirs.push(dir)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createTestClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(dir, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      previewMode,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
    })
    runtimes.push(runtime)
    return { password, runtime }
  }

  const signIn = async (
    runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
    email: string,
    password: string,
  ): Promise<string> => {
    const res = await runtime.app.request('/api/auth/sign-in/email', {
      body: JSON.stringify({ email, password }),
      headers: { 'content-type': 'application/json', origin: 'http://localhost' },
      method: 'POST',
    })
    expect(res.status).toBe(200)
    return res.headers.get('set-cookie')?.split(';', 1)[0] ?? ''
  }

  const selectRole = async (
    runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
    cookie: string,
    practitionerRoleId: string,
  ) => {
    const res = await runtime.app.request('/api/auth/role', {
      body: JSON.stringify({ practitionerRoleId }),
      headers: { 'content-type': 'application/json', cookie, origin: 'http://localhost' },
      method: 'POST',
    })
    expect(res.status).toBe(200)
  }

  it('Preview 周秀兰默认预置多班次体征/MEWS/出入量/血糖/SBAR，并支持护士与医生全流程读写、FHIR投影、幂等重放与权限隔离', async () => {
    const { password, runtime } = await createRuntime(true)
    const linhaiCookie = await signIn(runtime, previewChiefPhysicianAccount.email, password)
    const nurseCookie = await signIn(runtime, 'ward-nurse@demo.clinmesh.local', password)
    const cashierCookie = await signIn(runtime, 'cashier@demo.clinmesh.local', password)
    const recordsCookie = await signIn(runtime, 'medical-records@demo.clinmesh.local', password)

    await selectRole(runtime, linhaiCookie, 'practitioner-role-preview-cardio-ward')

    // 1. 查询周秀兰住院列表并读取监测总览
    const admissions = inpatientListSchema.parse(
      await (await runtime.app.request('/api/his/v1/inpatient/admissions', {
        headers: { cookie: linhaiCookie },
      })).json(),
    )
    const zhou = admissions.items.find(item => item.patientName === '周秀兰')!
    expect(zhou).toBeTruthy()

    const initialRes = await runtime.app.request(`/api/his/v1/inpatient/admissions/${zhou.id}/monitoring`, {
      headers: { cookie: linhaiCookie },
    })
    expect(initialRes.status).toBe(200)
    const initial = inpatientMonitoringBundleSchema.parse(await initialRes.json())

    expect(initial.readOnly).toBe(false)
    expect(initial.vitalSignsHistory).toHaveLength(4)
    expect(initial.vitalSignsRevision).toBe(4)
    expect(initial.summary.latestVital?.pulseBpm).toBe(51)
    expect(initial.summary.latestMews?.total).toBe(1)
    expect(initial.summary.latestMews?.riskLevel).toBe('low')
    expect(initial.businessDays.length).toBeGreaterThanOrEqual(2)
    expect(initial.fluidEntries).toHaveLength(5)
    expect(initial.glucoseReadings).toHaveLength(2)
    expect(initial.dailyCareEntries).toHaveLength(2)
    expect(initial.summary.currentNursingLevel).toBe('level-1')
    expect(initial.summary.currentPunctureSite?.siteLabel).toBe('右桡动脉穿刺处')
    expect(initial.summary.unacknowledgedEscalationCount).toBe(1)
    expect(initial.summary.watchFlags.map(f => f.code)).toEqual(
      expect.arrayContaining(['bradycardia', 'nurse-escalation']),
    )

    // 校验事件轴显示真实中文术式名（不回退为“手术/介入操作”）且与入科安床时间错峰不重叠
    const admittedEvent = initial.clinicalEvents.find(e => e.kind === 'admitted')
    const surgeryEvent = initial.clinicalEvents.find(e => e.kind === 'surgery-started')
    expect(admittedEvent).toBeDefined()
    expect(surgeryEvent).toBeDefined()
    expect(surgeryEvent!.labelZh).not.toContain('手术/介入操作')
    expect(surgeryEvent!.labelZh).toContain('冠状动脉造影')
    expect(admittedEvent!.occurredAt).not.toBe(surgeryEvent!.occurredAt)

    // 校验全病区床位监护汇总 API：3 床梯度在院患者（周秀兰/赵德明高危 MEWS 4/林建国平稳 MEWS 0）+ 4床空床
    const wardRes = await runtime.app.request('/api/his/v1/inpatient/ward-monitoring', {
      headers: { cookie: linhaiCookie },
    })
    expect(wardRes.status).toBe(200)
    const wardOverview = inpatientWardMonitoringOverviewSchema.parse(await wardRes.json())
    expect(wardOverview.summary.totalBeds).toBe(4)
    expect(wardOverview.summary.occupiedBeds).toBe(3)
    expect(wardOverview.summary.emptyBeds).toBe(1)
    expect(wardOverview.summary.highRiskCount).toBe(1)
    const zhouBed = wardOverview.beds.find(b => b.patientName === '周秀兰')
    const zhaoBed = wardOverview.beds.find(b => b.patientName === '赵德明')
    const linBed = wardOverview.beds.find(b => b.patientName === '林建国')
    const emptyBed = wardOverview.beds.find(b => !b.occupied)
    expect(zhouBed).toMatchObject({ bedId: 'bed-general-1', hasStandbyPciDecision: true, riskTier: 'medium' })
    expect(zhaoBed).toMatchObject({ bedId: 'bed-general-2', currentNursingLevel: 'special', riskTier: 'high' })
    expect(zhaoBed?.latestMews?.total).toBe(4)
    expect(zhaoBed?.todayFluidBalance?.oliguriaAlert).toBe(true)
    expect(zhaoBed?.todayFluidBalance?.balanceAlert).toBe('positive-overload')
    expect(linBed).toMatchObject({ bedId: 'bed-general-3', currentNursingLevel: 'level-2', riskTier: 'low' })
    expect(linBed?.latestMews?.total).toBe(0)
    expect(emptyBed).toMatchObject({ bedId: 'bed-general-4', occupied: false, riskTier: 'empty' })

    // 校验 #1061：2床 赵德明预置 7 天连续演变轨迹（7 自然日、12 次体征、7 日出入量汇总与复查检验）且支持历史补录时间
    const zhaoAdmission = admissions.items.find(item => item.patientName === '赵德明')!
    const zhaoMonRes = await runtime.app.request(`/api/his/v1/inpatient/admissions/${zhaoAdmission.id}/monitoring`, {
      headers: { cookie: linhaiCookie },
    })
    expect(zhaoMonRes.status).toBe(200)
    const zhaoMon = inpatientMonitoringBundleSchema.parse(await zhaoMonRes.json())
    expect(zhaoMon.businessDays.length).toBeGreaterThanOrEqual(7)
    expect(zhaoMon.vitalSignsHistory.length).toBeGreaterThanOrEqual(12)
    expect(zhaoMon.dailyFluidBalances.length).toBeGreaterThanOrEqual(7)
    expect(zhaoMon.glucoseReadings.length).toBeGreaterThanOrEqual(7)
    expect(zhaoMon.summary.latestMews?.total).toBe(4)

    // 验证支持补录 48h 前的历史体征并按时间先后正确排序
    const backdatedIso = new Date(Date.parse(zhaoMon.vitalSignsHistory.at(-1)!.recordedAt) - 48 * 3_600_000).toISOString()
    const backdateRes = await runtime.app.request(`/api/his/v1/inpatient/admissions/${zhaoAdmission.id}/vital-signs`, {
      body: JSON.stringify({
        input: {
          bloodPressure: { diastolicMmHg: 84, systolicMmHg: 142 },
          consciousness: 'alert',
          encounterVersion: zhaoMon.encounterVersion,
          expectedRevision: zhaoMon.vitalSignsRevision,
          measuredAt: backdatedIso,
          note: '补录 48h 前查房复测体征',
          oxygenSaturationPct: 95,
          oxygenSupport: 'room-air',
          painNrs: 2,
          pulseBpm: 94,
          respirationBpm: 19,
          temperatureC: 36.8,
        },
      }),
      headers: {
        'content-type': 'application/json',
        cookie: nurseCookie,
        'idempotency-key': randomUUID(),
        origin: 'http://localhost',
      },
      method: 'POST',
    })
    expect(backdateRes.status).toBe(200)
    const zhaoMonAfterBackdate = inpatientMonitoringBundleSchema.parse(
      await (await runtime.app.request(`/api/his/v1/inpatient/admissions/${zhaoAdmission.id}/monitoring`, {
        headers: { cookie: linhaiCookie },
      })).json(),
    )
    expect(zhaoMonAfterBackdate.vitalSignsHistory.length).toBe(zhaoMon.vitalSignsHistory.length + 1)
    expect(zhaoMonAfterBackdate.vitalSignsHistory.some(v => v.note === '补录 48h 前查房复测体征')).toBe(true)
    // 最新一条仍应为当日 12:00 的高危记录而非刚补录的 48h 前记录
    expect(zhaoMonAfterBackdate.summary.latestMews?.total).toBe(4)

    // 验证助手宏精简函数对全病区监护汇总与单床监测数据的投影
    const compactedWard = compactHisOperationOutput('inpatient.ward-monitoring.read', wardOverview) as Record<string, unknown>
    expect(compactedWard.summary).toBeDefined()
    expect(Array.isArray(compactedWard.beds)).toBe(true)

    // 验证助手宏精简函数对监测数据的投影
    const compacted = compactHisOperationOutput('inpatient.monitoring.read', initial) as Record<string, unknown>
    expect(compacted.vitalSignsCount).toBe(4)
    expect(compacted.summary).toBeDefined()

    // 2. 病区护士录入带 AVPU/氧疗/NRS/备注的生命体征（复用 inpatient.vital-signs.record v3），验证冲突与幂等
    const vitalKey = randomUUID()
    const vitalPayload = {
      input: {
        bloodPressure: { diastolicMmHg: 74, systolicMmHg: 128 },
        consciousness: 'alert',
        encounterVersion: initial.encounterVersion,
        expectedRevision: initial.vitalSignsRevision,
        note: '术后 4h 复测，心率维持 52 次/分',
        oxygenSaturationPct: 99,
        oxygenSupport: 'room-air',
        painNrs: 0,
        pulseBpm: 52,
        respirationBpm: 16,
        shiftCode: 'day',
        temperatureC: 36.5,
      },
    }
    const vitalRes = await runtime.app.request(`/api/his/v1/inpatient/admissions/${zhou.id}/vital-signs`, {
      body: JSON.stringify(vitalPayload),
      headers: {
        'content-type': 'application/json',
        cookie: nurseCookie,
        'idempotency-key': vitalKey,
        origin: 'http://localhost',
      },
      method: 'POST',
    })
    expect(vitalRes.status).toBe(200)
    const vitalBody = inpatientFullClinicalResponseSchema.parse(await vitalRes.json())
    expect(vitalBody.data.latestVitalSigns?.revision).toBe(5)
    expect(vitalBody.data.latestVitalSigns?.consciousness).toBe('alert')
    expect(vitalBody.data.latestVitalSigns?.painNrs).toBe(0)

    // 修订号冲突返回 409 INPATIENT_VITAL_SIGNS_CONFLICT
    const staleVitalRes = await runtime.app.request(`/api/his/v1/inpatient/admissions/${zhou.id}/vital-signs`, {
      body: JSON.stringify(vitalPayload),
      headers: {
        'content-type': 'application/json',
        cookie: nurseCookie,
        'idempotency-key': randomUUID(),
        origin: 'http://localhost',
      },
      method: 'POST',
    })
    expect(staleVitalRes.status).toBe(409)
    expect(apiErrorSchema.parse(await staleVitalRes.json()).error.code).toBe('INPATIENT_VITAL_SIGNS_CONFLICT')

    // 3. 病区护士录入 24h 出入量（含错误分类校验、幂等重放与 FHIR Observation 校验）
    const badFluidRes = await runtime.app.request(`/api/his/v1/inpatient/admissions/${zhou.id}/monitoring/fluid-io`, {
      body: JSON.stringify({
        input: {
          category: 'urine',
          direction: 'intake',
          encounterVersion: initial.encounterVersion,
          volumeMl: 300,
        },
      }),
      headers: {
        'content-type': 'application/json',
        cookie: nurseCookie,
        'idempotency-key': randomUUID(),
        origin: 'http://localhost',
      },
      method: 'POST',
    })
    expect(badFluidRes.status).toBe(400)

    const fluidKey = randomUUID()
    const fluidBodyPayload = {
      input: {
        category: 'oral',
        direction: 'intake',
        encounterVersion: initial.encounterVersion,
        note: '午后饮水 350 mL',
        shiftCode: 'day',
        volumeMl: 350,
      },
    }
    const fluidRes = await runtime.app.request(`/api/his/v1/inpatient/admissions/${zhou.id}/monitoring/fluid-io`, {
      body: JSON.stringify(fluidBodyPayload),
      headers: {
        'content-type': 'application/json',
        cookie: nurseCookie,
        'idempotency-key': fluidKey,
        origin: 'http://localhost',
      },
      method: 'POST',
    })
    expect(fluidRes.status).toBe(200)
    const fluidData = inpatientMonitoringCommandResponseSchema.parse(await fluidRes.json()).data
    expect(fluidData.fluidEntries).toHaveLength(6)
    const latestFluid = fluidData.fluidEntries.at(-1)!
    expect(latestFluid.volumeMl).toBe(350)

    // 幂等重放不重复插入
    const fluidReplayRes = await runtime.app.request(`/api/his/v1/inpatient/admissions/${zhou.id}/monitoring/fluid-io`, {
      body: JSON.stringify(fluidBodyPayload),
      headers: {
        'content-type': 'application/json',
        cookie: nurseCookie,
        'idempotency-key': fluidKey,
        origin: 'http://localhost',
      },
      method: 'POST',
    })
    expect(fluidReplayRes.status).toBe(200)
    expect(inpatientMonitoringCommandResponseSchema.parse(await fluidReplayRes.json()).data.fluidEntries).toHaveLength(6)

    // FHIR R5 Observation 可直接读取且含标准 LOINC 9104-1
    const fluidObsRes = await runtime.app.request(`/fhir/R5/Observation/${latestFluid.observationId}`, {
      headers: { cookie: linhaiCookie },
    })
    expect(fluidObsRes.status).toBe(200)
    const fluidObs = await fluidObsRes.json() as { code?: { coding?: Array<{ code?: string }> }; valueQuantity?: { value?: number } }
    expect(fluidObs.code?.coding?.[0]?.code).toBe('9104-1')
    expect(fluidObs.valueQuantity?.value).toBe(350)

    // 4. 病区护士录入床旁血糖（高血糖 12.6 mmol/L），校验 flag 与 FHIR Observation LOINC 14743-9
    const gluRes = await runtime.app.request(`/api/his/v1/inpatient/admissions/${zhou.id}/monitoring/glucose`, {
      body: JSON.stringify({
        input: {
          encounterVersion: initial.encounterVersion,
          note: '午餐后 2h 偏高，提醒控制主食',
          slot: 'post-lunch',
          valueMmolL: 12.6,
        },
      }),
      headers: {
        'content-type': 'application/json',
        cookie: nurseCookie,
        'idempotency-key': randomUUID(),
        origin: 'http://localhost',
      },
      method: 'POST',
    })
    expect(gluRes.status).toBe(200)
    const gluData = inpatientMonitoringCommandResponseSchema.parse(await gluRes.json()).data
    const latestGlu = gluData.glucoseReadings.at(-1)!
    expect(latestGlu.flag).toBe('high')
    expect(latestGlu.valueMmolL).toBe(12.6)

    const gluObsRes = await runtime.app.request(`/fhir/R5/Observation/${latestGlu.observationId}`, {
      headers: { cookie: linhaiCookie },
    })
    expect(gluObsRes.status).toBe(200)
    const gluObs = await gluObsRes.json() as { code?: { coding?: Array<{ code?: string }> } }
    expect(gluObs.code?.coding?.[0]?.code).toBe('14743-9')

    // 5. 住院医生林海记录查房观察（doctor-round）-> 自动消解待关注护理提醒
    const roundRes = await runtime.app.request(`/api/his/v1/inpatient/admissions/${zhou.id}/monitoring/daily-care`, {
      body: JSON.stringify({
        input: {
          encounterVersion: initial.encounterVersion,
          entryKind: 'doctor-round',
          sbarSummary: '床旁查房：右桡动脉穿刺处无渗血血肿，窦性心率 52 次/分无黑矇头晕，暂缓 β 受体阻滞剂并继续水化。',
          shiftCode: 'day',
        },
      }),
      headers: {
        'content-type': 'application/json',
        cookie: linhaiCookie,
        'idempotency-key': randomUUID(),
        origin: 'http://localhost',
      },
      method: 'POST',
    })
    expect(roundRes.status).toBe(200)
    const afterRound = inpatientMonitoringCommandResponseSchema.parse(await roundRes.json()).data
    expect(afterRound.summary.unacknowledgedEscalationCount).toBe(0)
    expect(afterRound.dailyCareEntries.at(-1)?.recordedByRole).toBe('inpatient-doctor')

    // 6. 权限隔离：收费员禁读禁写，病案人员只读禁写
    const cashierWardRead = await runtime.app.request('/api/his/v1/inpatient/ward-monitoring', {
      headers: { cookie: cashierCookie },
    })
    expect(cashierWardRead.status).toBe(403)

    const recordsWardRead = await runtime.app.request('/api/his/v1/inpatient/ward-monitoring', {
      headers: { cookie: recordsCookie },
    })
    expect(recordsWardRead.status).toBe(200)

    const cashierRead = await runtime.app.request(`/api/his/v1/inpatient/admissions/${zhou.id}/monitoring`, {
      headers: { cookie: cashierCookie },
    })
    expect(cashierRead.status).toBe(403)

    const recordsRead = await runtime.app.request(`/api/his/v1/inpatient/admissions/${zhou.id}/monitoring`, {
      headers: { cookie: recordsCookie },
    })
    expect(recordsRead.status).toBe(200)

    const recordsWrite = await runtime.app.request(`/api/his/v1/inpatient/admissions/${zhou.id}/monitoring/daily-care`, {
      body: JSON.stringify({
        input: {
          encounterVersion: initial.encounterVersion,
          sbarSummary: '病案岗位尝试写入应被拒绝',
        },
      }),
      headers: {
        'content-type': 'application/json',
        cookie: recordsCookie,
        'idempotency-key': randomUUID(),
        origin: 'http://localhost',
      },
      method: 'POST',
    })
    expect(recordsWrite.status).toBe(403)
  }, 45_000)
})
