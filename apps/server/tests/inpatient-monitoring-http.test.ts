import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apiErrorSchema, createPatientResponseSchema } from '@clinmesh/contracts/his'
import {
  inpatientCatalogSchema,
  inpatientCommandResponseSchema,
} from '@clinmesh/contracts/inpatient'
import { inpatientFullClinicalResponseSchema } from '@clinmesh/contracts/inpatient-clinical'
import {
  inpatientMonitoringBundleSchema,
  inpatientMonitoringCommandResponseSchema,
  inpatientWardMonitoringOverviewSchema,
} from '@clinmesh/contracts/inpatient-monitoring'
import { afterEach, describe, expect, it } from 'vitest'
import type { createClinMeshRuntime } from '../src/runtime.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

const ORIGIN = 'http://localhost'

describe('Issue #1161: 住院每日照料与健康监测（MEWS / 24h出入量 / POCT血糖 / 护理交班 / 病区全景）', () => {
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

  const createRuntime = async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-inpatient-monitoring-'))
    tempDirs.push(dir)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createTestClinMeshRuntime({
      authBaseUrl: ORIGIN,
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(dir, 'clinmesh.sqlite'),
      demoPassword: password,
      demoProfile: 'full-hospital',
      migrationMode: 'apply',
      skipStartupExamVerification: true,
      trustedOrigins: [ORIGIN],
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
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      method: 'POST',
    })
    expect(res.status, await res.clone().text()).toBe(200)
    return res.headers.get('set-cookie')?.split(';', 1)[0] ?? ''
  }

  const admitAndAssignBed = async (
    runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
    registrarCookie: string,
    wardNurseCookie: string,
    patientName: string,
  ) => {
    const patientRes = await runtime.app.request('/api/his/v1/patients', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: registrarCookie,
        'idempotency-key': randomUUID(),
        origin: ORIGIN,
      },
      body: JSON.stringify({
        expectedVersions: {},
        input: {
          birthDate: '1965-04-12',
          gender: 'male',
          identifier: `SYN-MON-${randomUUID().slice(0, 8)}`,
          name: patientName,
        },
      }),
    })
    expect(patientRes.status, await patientRes.clone().text()).toBe(200)
    const patient = createPatientResponseSchema.parse(await patientRes.json()).data.patient

    const catalogRes = await runtime.app.request('/api/his/v1/inpatient/catalog', {
      headers: { cookie: wardNurseCookie },
    })
    expect(catalogRes.status).toBe(200)
    const catalog = inpatientCatalogSchema.parse(await catalogRes.json())
    const ward = catalog.wards[0]!
    const freeBed = catalog.beds.find(b => b.wardId === ward.id && b.admissionId === undefined)!
    expect(freeBed).toBeDefined()

    const sessionRes = await runtime.app.request('/api/auth/context', {
      headers: { cookie: registrarCookie },
    })
    const session = (await sessionRes.json()) as { actor: { epoch: string } }

    const regRes = await runtime.app.request('/api/his/v1/inpatient/admissions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: registrarCookie,
        'idempotency-key': randomUUID(),
        origin: ORIGIN,
      },
      body: JSON.stringify({
        input: {
          admissionRoute: 'direct',
          depositFen: 0,
          expectedEpoch: session.actor.epoch,
          patientId: patient.id,
          patientVersion: patient.versionId,
          wardId: ward.id,
        },
      }),
    })
    expect(regRes.status, await regRes.clone().text()).toBe(200)
    const registered = inpatientCommandResponseSchema.parse(await regRes.json()).data.admission

    const receiveRes = await runtime.app.request(`/api/his/v1/inpatient/admissions/${registered.id}/receive`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: wardNurseCookie,
        'idempotency-key': randomUUID(),
        origin: ORIGIN,
      },
      body: JSON.stringify({
        input: {
          bedId: freeBed.id,
          encounterVersion: registered.versionId,
        },
      }),
    })
    expect(receiveRes.status, await receiveRes.clone().text()).toBe(200)
    const received = inpatientCommandResponseSchema.parse(await receiveRes.json()).data.admission
    return { admission: received, bed: freeBed, patient, ward }
  }

  it('支持在床患者多班次生命体征（含扩展字段与30天补录）、出入量、床旁血糖、每日照料与SBAR交班读写、FHIR投影、幂等重放与权限隔离', async () => {
    const { password, runtime } = await createRuntime()
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    const nurseCookie = await signIn(runtime, 'ward-nurse@demo.clinmesh.local', password)
    const doctorCookie = await signIn(runtime, 'inpatient-doctor@demo.clinmesh.local', password)
    const recordsCookie = await signIn(runtime, 'medical-records@demo.clinmesh.local', password)
    const cashierCookie = await signIn(runtime, 'cashier@demo.clinmesh.local', password)

    const { admission, ward } = await admitAndAssignBed(runtime, registrarCookie, nurseCookie, '赵合成监测甲')

    // 1. 初始监测总览为空，非只读
    const emptyRes = await runtime.app.request(`/api/his/v1/inpatient/admissions/${admission.id}/monitoring`, {
      headers: { cookie: doctorCookie },
    })
    expect(emptyRes.status).toBe(200)
    const empty = inpatientMonitoringBundleSchema.parse(await emptyRes.json())
    expect(empty.readOnly).toBe(false)
    expect(empty.vitalSignsHistory).toEqual([])
    expect(empty.fluidEntries).toEqual([])
    expect(empty.glucoseReadings).toEqual([])
    expect(empty.dailyCareEntries).toEqual([])

    // 2. 护士录入带扩展字段（意识/吸氧/疼痛NRS/班次/备注）的生命体征，自动计算 MEWS
    const vitalRes = await runtime.app.request(`/api/his/v1/inpatient/admissions/${admission.id}/vital-signs`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: nurseCookie,
        'idempotency-key': randomUUID(),
        origin: ORIGIN,
      },
      body: JSON.stringify({
        input: {
          bloodPressure: { diastolicMmHg: 74, systolicMmHg: 118 },
          consciousness: 'alert',
          encounterVersion: empty.encounterVersion,
          expectedRevision: 0,
          note: '合成夜班复测，诉偶有轻微胸闷',
          oxygenSaturationPct: 92,
          oxygenSupport: 'nasal-cannula',
          painNrs: 3,
          pulseBpm: 114,
          respirationBpm: 24,
          shiftCode: 'night',
          temperatureC: 37.8,
          weightKg: 74.5,
        },
      }),
    })
    expect(vitalRes.status, await vitalRes.clone().text()).toBe(200)
    inpatientFullClinicalResponseSchema.parse(await vitalRes.json())

    // 超出 30 天窗口或未来时间的补录被 409 拒绝
    const futureRes = await runtime.app.request(`/api/his/v1/inpatient/admissions/${admission.id}/vital-signs`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: nurseCookie,
        'idempotency-key': randomUUID(),
        origin: ORIGIN,
      },
      body: JSON.stringify({
        input: {
          bloodPressure: { diastolicMmHg: 70, systolicMmHg: 120 },
          encounterVersion: empty.encounterVersion,
          expectedRevision: 1,
          measuredAt: '2099-01-01T08:00:00+08:00',
          oxygenSaturationPct: 98,
          pulseBpm: 76,
          respirationBpm: 18,
          temperatureC: 36.6,
        },
      }),
    })
    expect(futureRes.status).toBe(409)
    expect(apiErrorSchema.parse(await futureRes.json()).error.code).toBe('INPATIENT_STATE_CONFLICT')

    // 3. 护士录入入量与少尿出量（触发容量正平衡 + 少尿预警）并验证幂等重放
    const fluidKey = randomUUID()
    const intakePayload = {
      input: {
        category: 'iv-infusion',
        direction: 'intake',
        encounterVersion: empty.encounterVersion,
        note: '合成围术期静脉补液',
        shiftCode: 'day',
        volumeMl: 1950,
      },
    }
    const intakeRes = await runtime.app.request(`/api/his/v1/inpatient/admissions/${admission.id}/monitoring/fluid-io`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: nurseCookie,
        'idempotency-key': fluidKey,
        origin: ORIGIN,
      },
      body: JSON.stringify(intakePayload),
    })
    expect(intakeRes.status, await intakeRes.clone().text()).toBe(200)
    const intakeCmd = inpatientMonitoringCommandResponseSchema.parse(await intakeRes.json())
    expect(intakeCmd.data.fluidEntries).toHaveLength(1)
    expect(intakeCmd.data.fluidEntries[0]!.recordedByDisplay.length).toBeGreaterThan(0)

    const replayRes = await runtime.app.request(`/api/his/v1/inpatient/admissions/${admission.id}/monitoring/fluid-io`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: nurseCookie,
        'idempotency-key': fluidKey,
        origin: ORIGIN,
      },
      body: JSON.stringify(intakePayload),
    })
    expect(replayRes.status).toBe(200)
    const replayCmd = inpatientMonitoringCommandResponseSchema.parse(await replayRes.json())
    expect(replayCmd.data.fluidEntries).toHaveLength(1)
    expect(replayCmd.data.fluidEntries[0]!.id).toBe(intakeCmd.data.fluidEntries[0]!.id)

    const outputRes = await runtime.app.request(`/api/his/v1/inpatient/admissions/${admission.id}/monitoring/fluid-io`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: nurseCookie,
        'idempotency-key': randomUUID(),
        origin: ORIGIN,
      },
      body: JSON.stringify({
        input: {
          category: 'urine',
          direction: 'output',
          encounterVersion: empty.encounterVersion,
          note: '合成 24h 尿量偏少',
          shiftCode: 'evening',
          volumeMl: 350,
        },
      }),
    })
    expect(outputRes.status, await outputRes.clone().text()).toBe(200)
    const afterFluid = inpatientMonitoringCommandResponseSchema.parse(await outputRes.json()).data
    expect(afterFluid.summary.todayFluidBalance).toMatchObject({
      balanceAlert: 'positive-overload',
      netBalanceMl: 1600,
      oliguriaAlert: true,
      totalIntakeMl: 1950,
      totalOutputMl: 350,
      urineMl: 350,
    })

    // 4. 护士录入床旁指尖血糖（危急高值）与 SBAR 升级交班，医生随后录入查房回应
    const glucoseRes = await runtime.app.request(`/api/his/v1/inpatient/admissions/${admission.id}/monitoring/glucose`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: nurseCookie,
        'idempotency-key': randomUUID(),
        origin: ORIGIN,
      },
      body: JSON.stringify({
        input: {
          encounterVersion: empty.encounterVersion,
          note: '合成餐后床旁血糖明显升高',
          slot: 'post-breakfast',
          valueMmolL: 17.2,
        },
      }),
    })
    expect(glucoseRes.status, await glucoseRes.clone().text()).toBe(200)
    const afterGlucose = inpatientMonitoringCommandResponseSchema.parse(await glucoseRes.json()).data
    expect(afterGlucose.glucoseReadings[0]!.flag).toBe('critical-high')
    expect(afterGlucose.summary.todayGlucoseAbnormalCount).toBe(1)

    const escalationRes = await runtime.app.request(`/api/his/v1/inpatient/admissions/${admission.id}/monitoring/daily-care`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: nurseCookie,
        'idempotency-key': randomUUID(),
        origin: ORIGIN,
      },
      body: JSON.stringify({
        input: {
          activityLevel: 'strict-bed-rest',
          cathetersAndLines: ['右前臂留置针', '鼻导管吸氧'],
          dietStatus: 'low-salt-low-fat',
          encounterVersion: empty.encounterVersion,
          entryKind: 'escalation',
          escalateToDoctor: true,
          nursingLevel: 'level-1',
          sbarSummary: 'S：心率114、SpO2 92%、少尿。B：住院观察中。A：MEWS 4分且容量正平衡。R：请医生立即评估。',
          shiftCode: 'night',
          skinStatus: 'pressure-risk',
        },
      }),
    })
    expect(escalationRes.status, await escalationRes.clone().text()).toBe(200)
    const afterEscalation = inpatientMonitoringCommandResponseSchema.parse(await escalationRes.json()).data
    expect(afterEscalation.summary.unacknowledgedEscalationCount).toBe(1)
    expect(afterEscalation.summary.latestMews?.total).toBe(4)
    expect(afterEscalation.summary.latestMews?.riskLevel).toBe('medium')
    expect(afterEscalation.summary.watchFlags.map(f => f.code)).toEqual(
      expect.arrayContaining(['spo2-low', 'oliguria', 'fluid-positive-overload', 'glucose-critical-high', 'nurse-escalation']),
    )

    // 5. 病区全景总览正确聚合高危床位与空床，且 FHIR Observation 已落库
    const wardRes = await runtime.app.request(`/api/his/v1/inpatient/ward-monitoring?wardId=${ward.id}`, {
      headers: { cookie: doctorCookie },
    })
    expect(wardRes.status, await wardRes.clone().text()).toBe(200)
    const wardOverview = inpatientWardMonitoringOverviewSchema.parse(await wardRes.json())
    expect(wardOverview.summary).toMatchObject({
      emptyBeds: 2,
      escalationCount: 1,
      highRiskCount: 1,
      occupiedBeds: 1,
      totalBeds: 3,
    })
    const bedItem = wardOverview.beds.find(b => b.admissionId === admission.id)!
    expect(bedItem.riskTier).toBe('high')
    expect(bedItem.recentVitals).toHaveLength(1)

    const obsRes = await runtime.app.request(`/fhir/R5/Observation/${intakeCmd.data.fluidEntries[0]!.observationId}`, {
      headers: { cookie: doctorCookie },
    })
    expect(obsRes.status).toBe(200)

    // 6. 医生提交查房回应后，待回应升级计数清零
    const roundRes = await runtime.app.request(`/api/his/v1/inpatient/admissions/${admission.id}/monitoring/daily-care`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        'idempotency-key': randomUUID(),
        origin: ORIGIN,
      },
      body: JSON.stringify({
        input: {
          encounterVersion: empty.encounterVersion,
          entryKind: 'doctor-round',
          sbarSummary: '已床旁查房评估，予限液利尿并监测氧合与复查电解质。',
        },
      }),
    })
    expect(roundRes.status, await roundRes.clone().text()).toBe(200)
    const afterRound = inpatientMonitoringCommandResponseSchema.parse(await roundRes.json()).data
    expect(afterRound.summary.unacknowledgedEscalationCount).toBe(0)

    // 7. 并发版本冲突返回 409，跨岗位读写权限严格拦截
    const staleVersionRes = await runtime.app.request(`/api/his/v1/inpatient/admissions/${admission.id}/monitoring/glucose`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: nurseCookie,
        'idempotency-key': randomUUID(),
        origin: ORIGIN,
      },
      body: JSON.stringify({
        input: {
          encounterVersion: '999',
          slot: 'random',
          valueMmolL: 7.5,
        },
      }),
    })
    expect(staleVersionRes.status).toBe(409)

    // 收费员禁止读写
    expect((await runtime.app.request(`/api/his/v1/inpatient/admissions/${admission.id}/monitoring`, {
      headers: { cookie: cashierCookie },
    })).status).toBe(403)
    expect((await runtime.app.request('/api/his/v1/inpatient/ward-monitoring', {
      headers: { cookie: cashierCookie },
    })).status).toBe(403)

    // 病案人员可读不可写
    expect((await runtime.app.request(`/api/his/v1/inpatient/admissions/${admission.id}/monitoring`, {
      headers: { cookie: recordsCookie },
    })).status).toBe(200)
    expect((await runtime.app.request(`/api/his/v1/inpatient/admissions/${admission.id}/monitoring/daily-care`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: recordsCookie,
        'idempotency-key': randomUUID(),
        origin: ORIGIN,
      },
      body: JSON.stringify({
        input: {
          encounterVersion: empty.encounterVersion,
          sbarSummary: '越权测试',
        },
      }),
    })).status).toBe(403)

    // 未知病区返回 404
    expect((await runtime.app.request('/api/his/v1/inpatient/ward-monitoring?wardId=ward-nonexistent', {
      headers: { cookie: doctorCookie },
    })).status).toBe(404)
  }, 60_000)
})
