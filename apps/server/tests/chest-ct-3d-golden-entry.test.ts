import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  doctorCaseDetailSchema,
  doctorQueueSchema,
  scenarioStateSchema,
} from '@clinmesh/contracts/his'
import {
  administratorImagingPreparationSchema,
  imagingStudyViewSchema,
} from '@clinmesh/contracts/imaging'
import {
  authoredCasePackPrepareResponseSchema,
  coronaryActiveRunSchema,
  coronaryVersion,
} from '@clinmesh/contracts/inpatient-pci-data'
import { createStaffAccountResponseSchema } from '@clinmesh/contracts/staff-accounts'
import { describe, expect, it, vi } from 'vitest'
import { installSyntheticImagingAssets } from './fixtures/imaging-catalog.ts'
import { lungCancer, signIn, snomed } from './fixtures/imaging-scenario.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

async function createChestCt3dTestRuntime(
  root: string,
  options: { readonly installAssets: boolean },
) {
  const imagingAssetDirectory = join(root, 'imaging-assets')
  const imagingCatalogDirectory = join(root, 'imaging-catalog')

  if (options.installAssets) {
    await installSyntheticImagingAssets({
      assetDirectory: imagingAssetDirectory,
      assets: [
        { assetId: 'synthetic-lidc-0094-ct', examCode: 'chest-ct-plain' },
        { assetId: 'synthetic-lidc-0094-dx', examCode: 'chest-radiograph' },
      ],
      catalogDirectory: imagingCatalogDirectory,
      matching: {
        codeSystem: snomed,
        profiles: [{
          ageRange: [40, 79],
          assets: {
            'chest-ct-plain': 'synthetic-lidc-0094-ct',
            'chest-radiograph': 'synthetic-lidc-0094-dx',
          },
          conditionCodes: [lungCancer.code],
          finding: 'positive',
          id: 'solitary-lung-mass-male',
          label: '右肺单发肿块（成年男性，疑似或确诊肺癌）',
          sex: 'male',
        }],
        ruleVersion: 2,
        schemaVersion: 1,
        sourceExamCodes: {},
        uncoveredConditions: [],
      },
    })
  }

  return createTestClinMeshRuntime({
    authBaseUrl: 'http://localhost',
    authSecret: 'synthetic-auth-key-at-least-32-characters',
    cursorSecret: 'synthetic-cursor-key-at-least-32-characters',
    databasePath: join(root, 'test.sqlite'),
    demoPassword: 'Synthetic-Demo-Password-2026!',
    imagingAssetDirectory,
    imagingCatalogDirectory,
    migrationMode: 'apply',
    outboxRetryDelayMs: 0,
    trustedOrigins: ['http://localhost'],
  })
}

function makeChestCt3dSelection() {
  return {
    draftId: 'chest-ct-3d' as const,
    handoff: 'automatic' as const,
    participation: 'human' as const,
    previsitMode: 'human' as const,
    runId: randomUUID(),
    version: coronaryVersion,
  }
}

describe('周明远一键三维胸部 CT 黄金病例（chest-ct-3d）', () => {
  it('门诊医生一键启动后自动完成影像绑定、接诊、中性病历与胸部 CT 平扫出片，零隐藏真值泄漏并支持重放/重开/多医生隔离', async (context) => {
    const root = await mkdtemp(join(tmpdir(), 'clinmesh-chest-ct-3d-'))
    const runtime = await createChestCt3dTestRuntime(root, { installAssets: true })
    context.onTestFinished(async () => {
      await runtime.close()
      await rm(root, { recursive: true, force: true })
    })

    const admin = await signIn(runtime)
    const doctorA = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const get = async (path: string, cookie: string) =>
      (await runtime.app.request(path, { headers: { cookie } })).json()
    const post = (path: string, cookie: string, body: unknown, key = randomUUID()) =>
      runtime.app.request(path, {
        body: JSON.stringify(body),
        headers: {
          'content-type': 'application/json',
          cookie,
          'idempotency-key': key,
          origin: 'http://localhost',
        },
        method: 'POST',
      })

    // 创建第二名独立门诊医生验证多医生隔离
    const createdDoc = await post('/api/his/v1/identity/staff-accounts', admin, {
      input: {
        displayName: '合成门诊医生乙',
        email: 'doctor-b-ct@demo.clinmesh.local',
        roleAssignments: [{ departmentId: 'organization-clinmesh', roleCode: 'outpatient-doctor' }],
      },
    })
    expect(createdDoc.status, await createdDoc.clone().text()).toBe(200)
    const { activationCode } = createStaffAccountResponseSchema.parse(await createdDoc.json()).data
    expect((await post('/api/auth/staff-activation/complete', '', {
      activationCode,
      password: 'Synthetic-Demo-Password-2026!',
    })).status).toBe(200)
    const doctorB = await signIn(runtime, 'doctor-b-ct@demo.clinmesh.local')

    const scenario = scenarioStateSchema.parse(await get('/api/sim/v1/scenario-runs/current', admin))
    const selectionA = makeChestCt3dSelection()

    // 1. 医生甲一键启动周明远
    const prepareResp = await post('/api/sim/v1/synthetic-cases/golden-pack/prepare', doctorA, {
      input: {
        expectedEpoch: scenario.epoch,
        journey: 'coronary-outpatient',
        selection: selectionA,
      },
    }, selectionA.runId)
    expect(prepareResp.status, await prepareResp.clone().text()).toBe(200)
    expect(prepareResp.headers.get('cache-control')).toContain('no-store')
    const prepared = authoredCasePackPrepareResponseSchema.parse(await prepareResp.json()).data
    expect(prepared.cases).toHaveLength(1)
    expect(prepared.cases[0]!.draftId).toBe('chest-ct-3d')
    expect(prepared.handoff?.stage).toBe('doctor')
    expect(prepared.handoff?.patientEntryPath).toBeUndefined()
    const outpatientCaseId = prepared.handoff!.outpatientCaseId!
    expect(outpatientCaseId).toBeTruthy()

    // 2. 医生甲在诊队列与病例详情已直接具备已签发胸部 CT 平扫报告（含有效 studyId），且零隐藏诊断泄漏
    const queueA = doctorQueueSchema.parse(await get('/api/his/v1/doctor/queue?view=active', doctorA))
    expect(queueA.items.some(
      item => item.caseId === outpatientCaseId
        && item.patient.name === '周明远'
        && item.investigationProgress === 'reports-ready',
    )).toBe(true)

    const detailA = doctorCaseDetailSchema.parse(await get(`/api/his/v1/doctor/cases/${outpatientCaseId}`, doctorA))
    expect(detailA.patient.name).toBe('周明远')
    expect(detailA.patient.gender).toBe('male')
    expect(detailA.clinicalDocument?.signed.length).toBeGreaterThanOrEqual(1)
    expect(detailA.diagnosis?.confirmation?.entries.some(entry => entry.role === 'primary' && entry.code === 'R05')).toBe(true)
    // 仅自动开立「胸部 CT 平扫」，不默认开立胸片，同时管理员侧已绑定 CT + 胸片两项素材供需要时现场加开
    expect(detailA.imagingRequests?.requests).toHaveLength(1)
    const ctRequest = detailA.imagingRequests?.requests.find(item => item.service.examCode === 'chest-ct-plain')
    expect(ctRequest?.status).toBe('reported')
    expect(ctRequest?.report?.studyId).toBeTruthy()
    const syntheticCaseId = prepared.cases[0]!.case!.caseId
    const adminPrep = administratorImagingPreparationSchema.parse(
      await get(`/api/sim/v1/admin/synthetic-cases/${syntheticCaseId}/imaging-preparation`, admin),
    )
    expect(adminPrep.bindings.map(item => item.examCode).sort()).toEqual(['chest-ct-plain', 'chest-radiograph'])

    // 严禁泄露隐藏 Case Truth（非小细胞肺癌 / 254637007）到病历或初诊
    const clinicalSurfaceText = JSON.stringify({
      clinicalDocument: detailA.clinicalDocument,
      diagnosis: detailA.diagnosis,
      triage: detailA.triage,
    })
    expect(clinicalSurfaceText).not.toMatch(/非小细胞肺癌|肺癌|254637007|caseTruth|hiddenResources/i)

    // 可直接读取 CT 影像 Study 描述（用于 2D 翻片与三维 MPR 桥接）
    const studyResp = await runtime.app.request(`/api/his/v1/imaging-studies/${ctRequest!.report!.studyId}`, {
      headers: { cookie: doctorA },
    })
    expect(studyResp.status, await studyResp.clone().text()).toBe(200)
    const studyView = imagingStudyViewSchema.parse(await studyResp.json())
    expect(studyView.available).toBe(true)
    expect(studyView.examCode).toBe('chest-ct-plain')

    // 3. 活动演练列表回报 1 份已出报告且无阻断未完成项
    const activeRunsA = coronaryActiveRunSchema.array().parse(
      await get('/api/sim/v1/synthetic-cases/golden-pack/active', doctorA),
    )
    expect(activeRunsA).toHaveLength(1)
    expect(activeRunsA[0]).toMatchObject({
      draftId: 'chest-ct-3d',
      encounterStatus: 'in-progress',
      outpatientCaseId,
      patientName: '周明远',
      pendingItems: [],
      reportedCount: 1,
      stage: 'doctor',
    })

    // 4. 幂等重放返回原病例，不重复挂号或开单
    const replayResp = await post('/api/sim/v1/synthetic-cases/golden-pack/prepare', doctorA, {
      input: {
        expectedEpoch: scenario.epoch,
        journey: 'coronary-outpatient',
        selection: selectionA,
      },
    }, selectionA.runId)
    expect(replayResp.status).toBe(200)
    const replayed = authoredCasePackPrepareResponseSchema.parse(await replayResp.json()).data
    expect(replayed.handoff?.outpatientCaseId).toBe(outpatientCaseId)

    // 5. 同人未传 restart 再次启动返回 409 GOLDEN_CASE_ALREADY_ACTIVE
    const dupSelection = makeChestCt3dSelection()
    const conflictResp = await post('/api/sim/v1/synthetic-cases/golden-pack/prepare', doctorA, {
      input: {
        expectedEpoch: scenario.epoch,
        journey: 'coronary-outpatient',
        selection: dupSelection,
      },
    }, dupSelection.runId)
    expect(conflictResp.status).toBe(409)
    expect((await conflictResp.json()).error.code).toBe('GOLDEN_CASE_ALREADY_ACTIVE')

    // 6. 多医生隔离：医生乙看不到医生甲的周明远，且可独立启动自己的周明远
    const queueBBefore = doctorQueueSchema.parse(await get('/api/his/v1/doctor/queue', doctorB))
    expect(queueBBefore.items.some(item => item.caseId === outpatientCaseId)).toBe(false)

    const selectionB = makeChestCt3dSelection()
    const prepareBResp = await post('/api/sim/v1/synthetic-cases/golden-pack/prepare', doctorB, {
      input: {
        expectedEpoch: scenario.epoch,
        journey: 'coronary-outpatient',
        selection: selectionB,
      },
    }, selectionB.runId)
    expect(prepareBResp.status, await prepareBResp.clone().text()).toBe(200)
    const preparedB = authoredCasePackPrepareResponseSchema.parse(await prepareBResp.json()).data
    expect(preparedB.handoff?.outpatientCaseId).not.toBe(outpatientCaseId)

    // 7. 医生甲重新开始归档旧体验并生成新 CT 报告
    const restartSelection = makeChestCt3dSelection()
    const restartResp = await post('/api/sim/v1/synthetic-cases/golden-pack/prepare', doctorA, {
      input: {
        expectedEpoch: scenario.epoch,
        journey: 'coronary-outpatient',
        restart: true,
        selection: restartSelection,
      },
    }, restartSelection.runId)
    expect(restartResp.status, await restartResp.clone().text()).toBe(200)
    const restarted = authoredCasePackPrepareResponseSchema.parse(await restartResp.json()).data
    expect(restarted.handoff?.outpatientCaseId).not.toBe(outpatientCaseId)
    const restartedDetail = doctorCaseDetailSchema.parse(
      await get(`/api/his/v1/doctor/cases/${restarted.handoff!.outpatientCaseId!}`, doctorA),
    )
    expect(restartedDetail.imagingRequests?.requests.find(item => item.service.examCode === 'chest-ct-plain')?.status).toBe('reported')

    // 8. 结束演练后归档并从在诊队列移出；结束后原键重放仍原样返回既有回执，不重新开单或报错
    const endResp = await post('/api/sim/v1/synthetic-cases/golden-pack/end', doctorA, {
      input: {
        expectedEpoch: scenario.epoch,
        selection: restartSelection,
      },
    })
    expect(endResp.status, await endResp.clone().text()).toBe(200)
    const activeAfterEnd = coronaryActiveRunSchema.array().parse(
      await get('/api/sim/v1/synthetic-cases/golden-pack/active', doctorA),
    )
    expect(activeAfterEnd).toHaveLength(0)

    const replayEndedResp = await post('/api/sim/v1/synthetic-cases/golden-pack/prepare', doctorA, {
      input: {
        expectedEpoch: scenario.epoch,
        journey: 'coronary-outpatient',
        restart: true,
        selection: restartSelection,
      },
    }, restartSelection.runId)
    expect(replayEndedResp.status, await replayEndedResp.clone().text()).toBe(200)
    const replayedEnded = authoredCasePackPrepareResponseSchema.parse(await replayEndedResp.json()).data
    expect(replayedEnded.handoff?.stage).toBe('ended')
    const detailAfterReplay = doctorCaseDetailSchema.parse(
      await get(`/api/his/v1/doctor/cases/${restarted.handoff!.outpatientCaseId!}`, doctorA),
    )
    expect(detailAfterReplay.imagingRequests?.requests).toHaveLength(1)

    // 9. 直接 API 调用省略 handoff 时同样执行完整一键三维 CT 编排并出片
    const minimalSelection = {
      draftId: 'chest-ct-3d' as const,
      participation: 'human' as const,
      runId: randomUUID(),
      version: coronaryVersion,
    }
    const minimalResp = await post('/api/sim/v1/synthetic-cases/golden-pack/prepare', doctorA, {
      input: {
        expectedEpoch: scenario.epoch,
        journey: 'coronary-outpatient',
        selection: minimalSelection,
      },
    }, minimalSelection.runId)
    expect(minimalResp.status, await minimalResp.clone().text()).toBe(200)
    const minimalPrepared = authoredCasePackPrepareResponseSchema.parse(await minimalResp.json()).data
    expect(minimalPrepared.handoff?.outpatientCaseId).toBeTruthy()
    const minimalDetail = doctorCaseDetailSchema.parse(
      await get(`/api/his/v1/doctor/cases/${minimalPrepared.handoff!.outpatientCaseId!}`, doctorA),
    )
    expect(minimalDetail.imagingRequests?.requests).toHaveLength(1)
    expect(minimalDetail.imagingRequests?.requests[0]?.status).toBe('reported')
  })

  it('管理员在演示准备一键启动周明远后，切换演示门诊医生即可在「在诊」队列直接打开周明远并查看胸部 CT 报告', async (context) => {
    const root = await mkdtemp(join(tmpdir(), 'clinmesh-chest-ct-3d-admin-'))
    const runtime = await createChestCt3dTestRuntime(root, { installAssets: true })
    context.onTestFinished(async () => {
      await runtime.close()
      await rm(root, { recursive: true, force: true })
    })

    const admin = await signIn(runtime)
    const doctor = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const get = async (path: string, cookie: string) =>
      (await runtime.app.request(path, { headers: { cookie } })).json()
    const post = (path: string, cookie: string, body: unknown, key = randomUUID()) =>
      runtime.app.request(path, {
        body: JSON.stringify(body),
        headers: {
          'content-type': 'application/json',
          cookie,
          'idempotency-key': key,
          origin: 'http://localhost',
        },
        method: 'POST',
      })

    const scenario = scenarioStateSchema.parse(await get('/api/sim/v1/scenario-runs/current', admin))
    const selection = makeChestCt3dSelection()

    const prepareResp = await post('/api/sim/v1/synthetic-cases/golden-pack/prepare', admin, {
      input: {
        expectedEpoch: scenario.epoch,
        journey: 'coronary-outpatient',
        selection,
      },
    }, selection.runId)
    expect(prepareResp.status, await prepareResp.clone().text()).toBe(200)
    const prepared = authoredCasePackPrepareResponseSchema.parse(await prepareResp.json()).data
    const outpatientCaseId = prepared.handoff!.outpatientCaseId!

    // 切换演示门诊医生后立即可见于在诊队列且 CT 报告已签发
    const queue = doctorQueueSchema.parse(await get('/api/his/v1/doctor/queue?view=active', doctor))
    expect(queue.items.some(
      item => item.caseId === outpatientCaseId
        && item.patient.name === '周明远'
        && item.investigationProgress === 'reports-ready',
    )).toBe(true)

    const detail = doctorCaseDetailSchema.parse(await get(`/api/his/v1/doctor/cases/${outpatientCaseId}`, doctor))
    const ctRequest = detail.imagingRequests?.requests.find(item => item.service.examCode === 'chest-ct-plain')
    expect(ctRequest?.status).toBe('reported')
    expect(ctRequest?.report?.studyId).toBeTruthy()

    // 管理员结束演练后，演示门诊医生队列同步隐藏该病例
    const endResp = await post('/api/sim/v1/synthetic-cases/golden-pack/end', admin, {
      input: { expectedEpoch: scenario.epoch, selection },
    })
    expect(endResp.status).toBe(200)
    const queueAfterEnd = doctorQueueSchema.parse(await get('/api/his/v1/doctor/queue?view=active', doctor))
    expect(queueAfterEnd.items.some(item => item.caseId === outpatientCaseId)).toBe(false)
  })

  it('本地未安装胸部 CT 影像素材时 fail-closed 返回 409 GOLDEN_CASE_IMAGING_ASSET_NOT_INSTALLED 且不残留半成品病例', async (context) => {
    const root = await mkdtemp(join(tmpdir(), 'clinmesh-chest-ct-3d-missing-'))
    const runtime = await createChestCt3dTestRuntime(root, { installAssets: false })
    context.onTestFinished(async () => {
      await runtime.close()
      await rm(root, { recursive: true, force: true })
    })

    const admin = await signIn(runtime)
    const doctor = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const get = async (path: string, cookie: string) =>
      (await runtime.app.request(path, { headers: { cookie } })).json()

    const scenario = scenarioStateSchema.parse(await get('/api/sim/v1/scenario-runs/current', admin))
    const selection = makeChestCt3dSelection()

    const resp = await runtime.app.request('/api/sim/v1/synthetic-cases/golden-pack/prepare', {
      body: JSON.stringify({
        input: {
          expectedEpoch: scenario.epoch,
          journey: 'coronary-outpatient',
          selection,
        },
      }),
      headers: {
        'content-type': 'application/json',
        cookie: doctor,
        'idempotency-key': selection.runId,
        origin: 'http://localhost',
      },
      method: 'POST',
    })
    expect(resp.status).toBe(409)
    const body = await resp.json() as { error: { code: string; message: string } }
    expect(body.error.code).toBe('GOLDEN_CASE_IMAGING_ASSET_NOT_INSTALLED')
    expect(body.error.message).toContain('pnpm imaging:sync')

    // 未残留任何挂号、在诊或活动演练记录
    const queue = doctorQueueSchema.parse(await get('/api/his/v1/doctor/queue', doctor))
    expect(queue.items).toHaveLength(0)
    const activeRuns = coronaryActiveRunSchema.array().parse(
      await get('/api/sim/v1/synthetic-cases/golden-pack/active', doctor),
    )
    expect(activeRuns).toHaveLength(0)
  })

  it('演示准备中途失败后，同幂等键重放与新幂等键重试均能原地补齐胸部 CT 报告而非卡在半初始化状态', async (context) => {
    for (const reuseIdempotencyKey of [true, false]) {
      const root = await mkdtemp(join(tmpdir(), `clinmesh-chest-ct-3d-recover-${reuseIdempotencyKey ? 'same' : 'new'}-`))
      const runtime = await createChestCt3dTestRuntime(root, { installAssets: true })
      context.onTestFinished(async () => {
        await runtime.close()
        await rm(root, { recursive: true, force: true })
      })

      const admin = await signIn(runtime)
      const doctor = await signIn(runtime, 'doctor@demo.clinmesh.local')
      const get = async (path: string, cookie: string) =>
        (await runtime.app.request(path, { headers: { cookie } })).json()
      const post = (path: string, cookie: string, body: unknown, key: string) =>
        runtime.app.request(path, {
          body: JSON.stringify(body),
          headers: {
            'content-type': 'application/json',
            cookie,
            'idempotency-key': key,
            origin: 'http://localhost',
          },
          method: 'POST',
        })

      const scenario = scenarioStateSchema.parse(await get('/api/sim/v1/scenario-runs/current', admin))
      const selection = makeChestCt3dSelection()
      const originalIssueImaging = runtime.diagnostics.issueImagingRequest.bind(runtime.diagnostics)
      let failedOnce = false
      vi.spyOn(runtime.diagnostics, 'issueImagingRequest').mockImplementation(async (args) => {
        if (!failedOnce) {
          failedOnce = true
          throw new Error('simulated transient CT report generation failure')
        }
        return originalIssueImaging(args)
      })

      // 首次调用已物化病例并落盘 prepare 回执，但 setup 中途失败
      const firstResp = await post('/api/sim/v1/synthetic-cases/golden-pack/prepare', doctor, {
        input: {
          expectedEpoch: scenario.epoch,
          journey: 'coronary-outpatient',
          selection,
        },
      }, selection.runId)
      expect(firstResp.status).toBe(500)

      // 同幂等键重放或新幂等键重试均恢复并完整签发胸部 CT 报告
      const retryKey = reuseIdempotencyKey ? selection.runId : randomUUID()
      const retryResp = await post('/api/sim/v1/synthetic-cases/golden-pack/prepare', doctor, {
        input: {
          expectedEpoch: scenario.epoch,
          journey: 'coronary-outpatient',
          selection: reuseIdempotencyKey ? selection : { ...selection, runId: retryKey },
        },
      }, retryKey)
      expect(retryResp.status, await retryResp.clone().text()).toBe(200)
      const prepared = authoredCasePackPrepareResponseSchema.parse(await retryResp.json()).data
      const outpatientCaseId = prepared.handoff!.outpatientCaseId!

      const detail = doctorCaseDetailSchema.parse(await get(`/api/his/v1/doctor/cases/${outpatientCaseId}`, doctor))
      const ctRequest = detail.imagingRequests?.requests.find(item => item.service.examCode === 'chest-ct-plain')
      expect(ctRequest?.status).toBe('reported')
      expect(ctRequest?.report?.studyId).toBeTruthy()
    }
  })

  it('当胸部 CT 报告生成已持久化为 generation-failed 时，同幂等键重放与新幂等键重试均能通过 retryImagingRequest 原地恢复出片', async (context) => {
    for (const reuseIdempotencyKey of [true, false]) {
      const root = await mkdtemp(join(tmpdir(), `clinmesh-chest-ct-3d-genfail-${reuseIdempotencyKey ? 'same' : 'new'}-`))
      const runtime = await createChestCt3dTestRuntime(root, { installAssets: true })
      context.onTestFinished(async () => {
        await runtime.close()
        await rm(root, { recursive: true, force: true })
      })

      const admin = await signIn(runtime)
      const doctor = await signIn(runtime, 'doctor@demo.clinmesh.local')
      const get = async (path: string, cookie: string) =>
        (await runtime.app.request(path, { headers: { cookie } })).json()
      const post = (path: string, cookie: string, body: unknown, key: string) =>
        runtime.app.request(path, {
          body: JSON.stringify(body),
          headers: {
            'content-type': 'application/json',
            cookie,
            'idempotency-key': key,
            origin: 'http://localhost',
          },
          method: 'POST',
        })

      const scenario = scenarioStateSchema.parse(await get('/api/sim/v1/scenario-runs/current', admin))
      const selection = makeChestCt3dSelection()
      const originalReportImaging = runtime.diagnostics.reportImagingRequest.bind(runtime.diagnostics)
      let failAttempts = 0
      vi.spyOn(runtime.diagnostics, 'reportImagingRequest').mockImplementation((args) => {
        if (failAttempts < 3) {
          failAttempts += 1
          throw new Error('simulated persistent report generation failure')
        }
        return originalReportImaging(args)
      })
      const retrySpy = vi.spyOn(runtime.diagnostics, 'retryImagingRequest')

      // 首次请求耗尽 3 次 outbox 尝试，将 CT 申请持久化置为 generation-failed 并返回 409 GOLDEN_CASE_IMAGING_REPORT_FAILED
      const firstResp = await post('/api/sim/v1/synthetic-cases/golden-pack/prepare', doctor, {
        input: {
          expectedEpoch: scenario.epoch,
          journey: 'coronary-outpatient',
          selection,
        },
      }, selection.runId)
      expect(firstResp.status).toBe(409)
      const firstBody = await firstResp.json() as { error: { code: string } }
      expect(firstBody.error.code).toBe('GOLDEN_CASE_IMAGING_REPORT_FAILED')

      // 确认数据库内 CT 申请确实已处于 generation-failed 状态
      const activeRuns = coronaryActiveRunSchema.array().parse(
        await get('/api/sim/v1/synthetic-cases/golden-pack/active', doctor),
      )
      expect(activeRuns).toHaveLength(1)
      const failedDetail = doctorCaseDetailSchema.parse(
        await get(`/api/his/v1/doctor/cases/${activeRuns[0]!.outpatientCaseId!}`, doctor),
      )
      expect(failedDetail.imagingRequests?.requests.find(r => r.service.examCode === 'chest-ct-plain')?.status).toBe('generation-failed')

      // 故障恢复后，同幂等键重放或新幂等键重试均经 retryImagingRequest 重新入队并完成出片
      const retryKey = reuseIdempotencyKey ? selection.runId : randomUUID()
      const retryResp = await post('/api/sim/v1/synthetic-cases/golden-pack/prepare', doctor, {
        input: {
          expectedEpoch: scenario.epoch,
          journey: 'coronary-outpatient',
          selection: reuseIdempotencyKey ? selection : { ...selection, runId: retryKey },
        },
      }, retryKey)
      expect(retryResp.status, await retryResp.clone().text()).toBe(200)
      expect(retrySpy).toHaveBeenCalledTimes(1)

      const prepared = authoredCasePackPrepareResponseSchema.parse(await retryResp.json()).data
      const recoveredDetail = doctorCaseDetailSchema.parse(
        await get(`/api/his/v1/doctor/cases/${prepared.handoff!.outpatientCaseId!}`, doctor),
      )
      const ctRequest = recoveredDetail.imagingRequests?.requests.find(item => item.service.examCode === 'chest-ct-plain')
      expect(ctRequest?.status).toBe('reported')
      expect(ctRequest?.report?.studyId).toBeTruthy()
    }
  })
})
