import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getHisOperation } from '@clinmesh/contracts/his-operations'
import { isBuiltinAssistantAllowedOperation } from '@clinmesh/contracts/agent-capabilities'
import { sessionContextSchema } from '@clinmesh/contracts/his'
import { inpatientMonitoringDemoPrepareResponseSchema } from '@clinmesh/contracts/inpatient-pci-data'
import {
  inpatientMonitoringBundleSchema,
  inpatientWardMonitoringOverviewSchema,
} from '@clinmesh/contracts/inpatient-monitoring'
import { calculateInpatientMews } from '@clinmesh/core/inpatient-monitoring'
import { afterEach, describe, expect, it } from 'vitest'
import { compactHisOperationOutput } from '../src/modules/agent-runtime/application/agent-his-tools.ts'
import {
  createAgentScopeResolverFromPorts,
  createProductionHisToolsBundle,
} from '../src/modules/agent-runtime/index.ts'
import { IDENTITY_PORT } from '../src/modules/identity/index.ts'
import type { createClinMeshRuntime } from '../src/runtime.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

const ORIGIN = 'http://localhost'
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

async function signInCookie(
  runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
  email: string,
  password: string,
): Promise<string> {
  const res = await runtime.app.request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN },
    body: JSON.stringify({ email, password }),
  })
  expect(res.status, await res.clone().text()).toBe(200)
  return res.headers.get('set-cookie')!.split(';')[0]!
}

describe('Issue #1163: 住院监测只读压缩投影与高危写入门禁契约', () => {
  it('inpatient.ward-monitoring.read 压缩投影保留空床标识与在床风险/MEWS/出入量摘要', () => {
    const mews = calculateInpatientMews({
      consciousness: 'alert',
      pulseBpm: 114,
      respirationBpm: 24,
      systolicMmHg: 146,
      temperatureC: 37.1,
    })
    const overview = inpatientWardMonitoringOverviewSchema.parse({
      beds: [
        {
          admissionId: 'adm-2',
          admissionStatus: 'admitted',
          admittedAt: '2026-08-24T09:00:00+08:00',
          bedId: 'bed-general-2',
          bedName: '2床',
          currentNursingLevel: 'special',
          diagnosisCount: 2,
          firstVital: null,
          hasStandbyPciDecision: false,
          inpatientNumber: 'ZY-2',
          latestCareEntry: null,
          latestGlucose: null,
          latestMews: mews,
          latestVital: null,
          occupied: true,
          patientBirthDate: '1958-05-10',
          patientGender: 'male',
          patientId: 'pat-2',
          patientName: '赵德明',
          pendingInvestigationCount: 0,
          pendingSurgeryCount: 0,
          primaryDiagnosisDisplay: '冠心病合并 CKD 3b 期',
          recentVitals: [
            { mewsTotal: 4, oxygenSaturationPct: 91, pulseBpm: 114, recordedAt: '2026-08-25T12:00:00+08:00', systolicMmHg: 146, temperatureC: 37.1 },
          ],
          riskTier: 'high',
          roomId: 'room-1',
          stayDay: 2,
          todayFluidBalance: {
            balanceAlert: 'positive-overload',
            businessDay: '2026-08-25',
            drainageMl: 0,
            entryCount: 3,
            ivInfusionMl: 1100,
            netBalanceMl: 1570,
            oliguriaAlert: true,
            oralMl: 850,
            totalIntakeMl: 1950,
            totalOutputMl: 380,
            urineMl: 380,
          },
          unacknowledgedEscalationCount: 1,
          unacknowledgedReportCount: 0,
          wardId: 'ward-general',
          wardName: '心内一病区',
          watchFlags: [],
        },
        {
          admissionId: null,
          admissionStatus: null,
          admittedAt: null,
          bedId: 'bed-general-3',
          bedName: '3床',
          currentNursingLevel: null,
          diagnosisCount: 0,
          firstVital: null,
          hasStandbyPciDecision: false,
          inpatientNumber: null,
          latestCareEntry: null,
          latestGlucose: null,
          latestMews: null,
          latestVital: null,
          occupied: false,
          patientBirthDate: null,
          patientGender: null,
          patientId: null,
          patientName: null,
          pendingInvestigationCount: 0,
          pendingSurgeryCount: 0,
          primaryDiagnosisDisplay: null,
          recentVitals: [],
          riskTier: 'empty',
          roomId: 'room-1',
          stayDay: null,
          todayFluidBalance: null,
          unacknowledgedEscalationCount: 0,
          unacknowledgedReportCount: 0,
          wardId: 'ward-general',
          wardName: '心内一病区',
          watchFlags: [],
        },
      ],
      generatedAt: '2026-08-25T12:00:00+08:00',
      summary: {
        emptyBeds: 1,
        escalationCount: 1,
        highRiskCount: 1,
        occupiedBeds: 1,
        pendingDecisionCount: 1,
        totalBeds: 2,
        watchCount: 0,
      },
      wards: [{ id: 'ward-general', name: '心内一病区', organizationId: 'org-1' }],
    })

    const compacted = compactHisOperationOutput('inpatient.ward-monitoring.read', overview) as {
      beds: Array<Record<string, unknown>>
      summary: Record<string, unknown>
    }
    expect(compacted.summary).toEqual(overview.summary)
    expect(compacted.beds).toHaveLength(2)
    expect(compacted.beds[0]).toMatchObject({
      admissionId: 'adm-2',
      bedName: '2床',
      occupied: true,
      patientName: '赵德明',
      riskTier: 'high',
      unacknowledgedEscalationCount: 1,
    })
    expect(compacted.beds[0]).not.toHaveProperty('recentVitals')
    expect(compacted.beds[1]).toEqual({
      bedId: 'bed-general-3',
      bedName: '3床',
      occupied: false,
      riskTier: 'empty',
      wardId: 'ward-general',
    })
  })

  it('inpatient.monitoring.read 压缩投影按上限截断历史序列并保留汇总计数', () => {
    const vitals = Array.from({ length: 12 }, (_, idx) => ({
      bloodPressure: { diastolicMmHg: 80, systolicMmHg: 130 + idx },
      businessDay: '2026-08-25',
      consciousness: 'alert' as const,
      mews: calculateInpatientMews({ consciousness: 'alert', pulseBpm: 76 + idx, respirationBpm: 16, systolicMmHg: 130 + idx, temperatureC: 36.6 }),
      observationId: `obs-${idx}`,
      observationVersion: '1',
      oxygenSaturationPct: 97,
      oxygenSupport: 'room-air' as const,
      provenanceId: `prov-${idx}`,
      pulseBpm: 76 + idx,
      recordedAt: `2026-08-25T${String(idx).padStart(2, '0')}:00:00+08:00`,
      recordedBy: 'nurse-1',
      respirationBpm: 16,
      revision: idx + 1,
      temperatureC: 36.6,
    }))
    const bundle = inpatientMonitoringBundleSchema.parse({
      admissionId: 'adm-2',
      businessDays: ['2026-08-25'],
      clinicalEvents: [],
      dailyCareEntries: [],
      dailyFluidBalances: [],
      encounterId: 'adm-2',
      encounterVersion: '2',
      fluidEntries: [],
      glucoseReadings: [],
      readOnly: false,
      summary: {
        currentActivityLevel: null,
        currentDietStatus: null,
        currentNursingLevel: null,
        currentPunctureSite: null,
        currentSkinStatus: null,
        latestCareEntry: null,
        latestGlucose: null,
        latestMews: vitals.at(-1)!.mews,
        latestVital: vitals.at(-1)!,
        todayBusinessDay: '2026-08-25',
        todayFluidBalance: null,
        todayGlucoseAbnormalCount: 0,
        todayGlucoseMaxMmolL: null,
        todayGlucoseMinMmolL: null,
        unacknowledgedEscalationCount: 0,
        watchFlags: [],
      },
      vitalSignsHistory: vitals,
      vitalSignsRevision: 12,
    })

    const compacted = compactHisOperationOutput('inpatient.monitoring.read', bundle) as {
      vitalSignsCount: number
      vitalSignsHistory: unknown[]
    }
    expect(compacted.vitalSignsCount).toBe(12)
    expect(compacted.vitalSignsHistory).toHaveLength(8)
  })

  it('3 项新增住院监护写入操作均标记 high-risk-write，禁止内置助手直接无确认直写，而 2 项只读查询对住院医生开放', () => {
    for (const readOpId of ['inpatient.ward-monitoring.read', 'inpatient.monitoring.read'] as const) {
      const op = getHisOperation(readOpId)
      expect(op.risk).toBe('read')
      expect(isBuiltinAssistantAllowedOperation(op)).toBe(true)
    }
    for (const writeOpId of ['inpatient.fluid-io.record', 'inpatient.glucose.record', 'inpatient.daily-care.record'] as const) {
      const op = getHisOperation(writeOpId)
      expect(op.risk).toBe('high-risk-write')
    }
  })

  it('内置助手委托会话可只读获取病区/单床监护紧凑摘要（零 Case Truth 泄漏），严格执行范围绑定、跨患者冲突、非住院岗位拒权与高危写入拦截', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-agent-inpatient-mon-'))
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

    const adminCookie = await signInCookie(runtime, 'admin@demo.clinmesh.local', password)
    const adminCtx = sessionContextSchema.parse(
      await (await runtime.app.request('/api/auth/context', { headers: { cookie: adminCookie } })).json(),
    )
    const prepRes = await runtime.app.request('/api/sim/v1/synthetic-cases/inpatient-monitoring-demo/prepare', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        'idempotency-key': randomUUID(),
        origin: ORIGIN,
      },
      body: JSON.stringify({ input: { expectedEpoch: adminCtx.actor.epoch } }),
    })
    expect(prepRes.status, await prepRes.clone().text()).toBe(200)
    const prepared = inpatientMonitoringDemoPrepareResponseSchema.parse(await prepRes.json())
    const zhaoBed = prepared.data.beds.find(bed => bed.patientName === '赵德明')!
    const zhouBed = prepared.data.beds.find(bed => bed.patientName === '周秀兰')!
    expect(zhaoBed).toBeDefined()
    expect(zhouBed).toBeDefined()

    const doctorCookie = await signInCookie(runtime, 'inpatient-doctor@demo.clinmesh.local', password)
    const doctorSession = sessionContextSchema.parse(
      await (await runtime.app.request('/api/auth/context', { headers: { cookie: doctorCookie } })).json(),
    )
    const identity = runtime.moduleHost.ports.resolve(IDENTITY_PORT)
    const doctorDelegated = await identity.resolveDelegatedSessionBinding!(new Headers({ cookie: doctorCookie }))

    // 绑定至 2床 赵德明 患者与住院单
    let boundPatientId: string | null = zhaoBed.patientId
    let boundEncounterId: string | null = zhaoBed.admissionId

    const doctorTools = createProductionHisToolsBundle({
      getDelegatedSessionContext: () => ({
        ...doctorSession.actor,
        actorId: 'actor-clinician-assistant',
        caseId: null,
        delegatedSessionId: doctorDelegated.authSessionId,
        delegatingActorId: doctorSession.actor.actorId,
        encounterId: boundEncounterId,
        locationId: doctorSession.actor.locationId!,
        organizationId: doctorSession.actor.organizationId!,
        origin: ORIGIN,
        patientId: boundPatientId,
        practitionerId: doctorSession.actor.practitionerId!,
        practitionerRoleId: doctorSession.actor.practitionerRoleId!,
      }),
      getDispatcher: () => ({ dispatch: async request => runtime.app.fetch(request) }),
      getSessionScope: () => undefined,
      onMutationCommitted: async () => undefined,
      scopeResolver: createAgentScopeResolverFromPorts({ commands: runtime.commands, fhir: runtime.fhir }),
    })

    // 1. 正常读取全病区监护摘要与绑定床位单床监护摘要，且经压缩投影后零 Case Truth 泄漏
    const wardRaw = await doctorTools.executeHisOperation(1, 'inpatient.ward-monitoring.read', {})
    const wardCompact = compactHisOperationOutput('inpatient.ward-monitoring.read', wardRaw) as Record<string, unknown>
    expect(JSON.stringify(wardCompact)).toContain('赵德明')
    expect(JSON.stringify(wardCompact)).not.toMatch(/caseTruth|referenceTruth|groundTruth|expectedDiagnosis|answerKey/i)

    const monRaw = await doctorTools.executeHisOperation(1, 'inpatient.monitoring.read', {
      admissionId: zhaoBed.admissionId,
    })
    const monCompact = compactHisOperationOutput('inpatient.monitoring.read', monRaw) as {
      admissionId: string
      vitalSignsCount: number
      vitalSignsHistory: unknown[]
    }
    expect(monCompact.admissionId).toBe(zhaoBed.admissionId)
    expect(monCompact.vitalSignsCount).toBeGreaterThanOrEqual(12)
    expect(monCompact.vitalSignsHistory.length).toBeLessThanOrEqual(8)
    expect(JSON.stringify(monCompact)).not.toMatch(/caseTruth|referenceTruth|groundTruth|expectedDiagnosis|answerKey/i)

    // 2. 跨患者越权：会话绑定在 2床 赵德明 时请求读取 1床 周秀兰 的单床监护 -> AGENT_SCOPE_CONFLICT
    await expect(
      doctorTools.executeHisOperation(1, 'inpatient.monitoring.read', { admissionId: zhouBed.admissionId }),
    ).rejects.toThrow('AGENT_SCOPE_CONFLICT')

    // 3. 绑定到不存在的住院单/他院患者 -> AGENT_SCOPE_CONFLICT 或 404
    boundPatientId = randomUUID()
    boundEncounterId = randomUUID()
    await expect(
      doctorTools.executeHisOperation(1, 'inpatient.monitoring.read', { admissionId: zhaoBed.admissionId }),
    ).rejects.toThrow('AGENT_SCOPE_CONFLICT')

    // 4. 高危写入操作严禁内置助手绕过确认直接执行
    boundPatientId = zhaoBed.patientId
    boundEncounterId = zhaoBed.admissionId
    for (const writeOpId of ['inpatient.fluid-io.record', 'inpatient.glucose.record', 'inpatient.daily-care.record'] as const) {
      await expect(
        doctorTools.executeHisOperation(1, writeOpId, { admissionId: zhaoBed.admissionId }),
      ).rejects.toThrow('OPERATION_IDENTITY_NOT_ALLOWED')
    }

    // 5. 跨岗位越权：门诊医生委托会话调用住院监护只读接口被网关拒绝（403）
    const outpatientCookie = await signInCookie(runtime, 'doctor@demo.clinmesh.local', password)
    const outpatientSession = sessionContextSchema.parse(
      await (await runtime.app.request('/api/auth/context', { headers: { cookie: outpatientCookie } })).json(),
    )
    const outpatientDelegated = await identity.resolveDelegatedSessionBinding!(new Headers({ cookie: outpatientCookie }))
    const outpatientTools = createProductionHisToolsBundle({
      getDelegatedSessionContext: () => ({
        ...outpatientSession.actor,
        actorId: 'actor-clinician-assistant',
        caseId: null,
        delegatedSessionId: outpatientDelegated.authSessionId,
        delegatingActorId: outpatientSession.actor.actorId,
        encounterId: null,
        locationId: outpatientSession.actor.locationId!,
        organizationId: outpatientSession.actor.organizationId!,
        origin: ORIGIN,
        patientId: null,
        practitionerId: outpatientSession.actor.practitionerId!,
        practitionerRoleId: outpatientSession.actor.practitionerRoleId!,
      }),
      getDispatcher: () => ({ dispatch: async request => runtime.app.fetch(request) }),
      getSessionScope: () => undefined,
      onMutationCommitted: async () => undefined,
      scopeResolver: createAgentScopeResolverFromPorts({ commands: runtime.commands, fhir: runtime.fhir }),
    })

    await expect(
      outpatientTools.executeHisOperation(2, 'inpatient.ward-monitoring.read', {}),
    ).rejects.toThrow(/403|FORBIDDEN|ROLE_FORBIDDEN|INPATIENT_FORBIDDEN|无权|OPERATION/i)
    await expect(
      outpatientTools.executeHisOperation(2, 'inpatient.monitoring.read', { admissionId: zhaoBed.admissionId }),
    ).rejects.toThrow(/403|FORBIDDEN|ROLE_FORBIDDEN|INPATIENT_FORBIDDEN|无权|OPERATION/i)
  }, 60_000)
})
