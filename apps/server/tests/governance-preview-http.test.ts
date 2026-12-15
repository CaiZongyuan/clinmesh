import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { diseasePackCatalogListSchema } from '@clinmesh/contracts/disease-pack'
import {
  governanceAuditTrailResponseSchema,
  governanceExamRunResponseSchema,
  governanceGuidelineListResponseSchema,
  governanceOverlayDryRunResponseSchema,
} from '@clinmesh/contracts/disease-pack-exam'
import { guidelineTopicBundleSchema } from '@clinmesh/contracts/guideline-topics'
import { apiErrorSchema, doctorQueueSchema } from '@clinmesh/contracts/his'
import { afterEach, describe, expect, it } from 'vitest'
import { GuidelineCorpus } from '../src/infrastructure/sqlite/guideline-corpus.ts'
import { listGuidelineTopicDefinitions, type GuidelineDocument } from '../src/modules/cds/index.ts'
import { previewChiefPhysicianAccount } from '../src/modules/identity/index.ts'
import type { createClinMeshRuntime } from '../src/runtime.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

function buildTempGuidelineDb(databasePath: string): void {
  const bySource = new Map<string, { sha256: string; sourceId: string; title: string; version: string; pages: Map<number, Set<string>> }>()
  for (const definition of listGuidelineTopicDefinitions()) {
    for (const ref of definition.references) {
      const key = `${ref.sourceId}#${ref.version}#${ref.sha256}`
      let entry = bySource.get(key)
      if (entry === undefined) {
        entry = { pages: new Map(), sha256: ref.sha256, sourceId: ref.sourceId, title: ref.title, version: ref.version }
        bySource.set(key, entry)
      }
      const fragments = entry.pages.get(ref.page) ?? new Set<string>()
      for (const fragment of ref.fragments) fragments.add(fragment)
      entry.pages.set(ref.page, fragments)
    }
  }
  const documents: GuidelineDocument[] = [...bySource.values()].map(entry => ({
    passages: [...entry.pages.entries()].sort(([a], [b]) => a - b).map(([page, fragments]) => ({
      locator: `PDF 物理第 ${page} 页`,
      text: [`Synthetic verified guideline passage for ${entry.sourceId} page ${page}.`, ...fragments].join('\n'),
    })),
    source: {
      distribution: {
        packageId: 'preview-governance-test-guidelines',
        releaseId: 'preview-governance-test-v1',
        textStatus: 'verified',
        verificationRecord: `verification/${entry.sourceId}.json`,
      },
      documentType: 'guideline',
      format: 'pdf',
      id: entry.sourceId,
      license: { id: 'CC0-1.0', url: 'https://creativecommons.org/publicdomain/zero/1.0/', usage: 'open' },
      publisher: 'ClinMesh 合成测试指南库',
      scope: '仅用于治理页面可逆撤回联调测试。',
      sha256: entry.sha256,
      status: 'active',
      title: entry.title,
      topics: [{ diagnosisQueries: ['2型糖尿病'], terms: ['糖尿病', '冠心病', '胸痛'] }],
      url: `https://example.test/guidelines/${entry.sourceId}`,
      version: entry.version,
    },
  }))
  const corpus = new GuidelineCorpus({ databasePath })
  try {
    corpus.importDocuments(documents)
  } finally {
    corpus.close()
  }
}

describe('Slice 4 (#674): 专病管理与上线准入后台 HTTP 与可逆撤回闭环', () => {
  const runtimes: Array<Awaited<ReturnType<typeof createClinMeshRuntime>>> = []
  const tempDirs: string[] = []

  afterEach(async () => {
    while (runtimes.length > 0) {
      await runtimes.pop()!.close()
    }
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  const createRuntime = async (previewMode: boolean) => {
    const dir = await mkdtemp(join(tmpdir(), `clinmesh-preview-s4-${previewMode ? 'on' : 'off'}-`))
    tempDirs.push(dir)
    const guidelineDbPath = join(dir, 'guidelines.sqlite')
    buildTempGuidelineDb(guidelineDbPath)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createTestClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(dir, 'clinmesh.sqlite'),
      demoPassword: password,
      guidelineDatabasePath: guidelineDbPath,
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
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost' },
      body: JSON.stringify({ email, password }),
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
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, origin: 'http://localhost' },
      body: JSON.stringify({ practitionerRoleId }),
    })
    expect(res.status).toBe(200)
  }

  it('无专病治理权限的临床账号一律 403；主任医师保持临床身份即可完成安全底线预检、准入考试、可逆撤回指南与脱敏留痕闭环', async () => {
    const { password, runtime } = await createRuntime(true)
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)
    const linhaiCookie = await signIn(runtime, previewChiefPhysicianAccount.email, password)

    // 1. 不具备治理权限的普通临床医生访问所有治理接口均被 403 ROLE_NOT_ALLOWED 拦截
    for (const req of [
      () => runtime.app.request('/api/sim/v1/admin/governance/guidelines', { headers: { cookie: doctorCookie } }),
      () => runtime.app.request('/api/sim/v1/admin/governance/audit-trail', { headers: { cookie: doctorCookie } }),
      () => runtime.app.request('/api/sim/v1/admin/governance/overlay-dry-run', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: doctorCookie, origin: 'http://localhost' },
        body: JSON.stringify({ mode: 'tighten', packId: 'test-pack' }),
      }),
      () => runtime.app.request('/api/sim/v1/admin/governance/exam/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: doctorCookie, origin: 'http://localhost' },
        body: JSON.stringify({ simulateFaultyGuideline: false }),
      }),
      () => runtime.app.request('/api/sim/v1/admin/governance/guidelines/simulate-retract', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: doctorCookie, origin: 'http://localhost' },
        body: JSON.stringify({ retracted: true, sourceId: 'any-source' }),
      }),
    ]) {
      const res = await req()
      expect(res.status).toBe(403)
      expect(apiErrorSchema.parse(await res.json()).error.code).toBe('ROLE_NOT_ALLOWED')
    }

    // 2. 林海主任医师停留在内分泌门诊临床身份（无需切到 administrator），记录王淑芬的 caseId
    await selectRole(runtime, linhaiCookie, 'practitioner-role-preview-endo-opd')
    const endoQueue = doctorQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/doctor/queue', { headers: { cookie: linhaiCookie } })).json(),
    )
    const wangCaseId = endoQueue.items.find(item => item.patient.name === '王淑芬')!.caseId
    const topicsBefore = guidelineTopicBundleSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${wangCaseId}/guideline-topics`, {
        headers: { cookie: linhaiCookie },
      })).json(),
    )
    expect(topicsBefore.items.some(item => item.status === 'available')).toBe(true)
    const availableTopicBefore = topicsBefore.items.find(item => item.status === 'available')!
    const targetSourceId = availableTopicBefore.guidelines[0]!.id

    // 3. 保持内分泌门诊临床身份直接验证专病包目录与三层合并安全底线（收紧通过 vs 放松拦截）
    const catalog = diseasePackCatalogListSchema.parse(
      await (await runtime.app.request('/api/his/v1/catalogs/disease-packs', { headers: { cookie: linhaiCookie } })).json(),
    )
    expect(catalog.items.length).toBeGreaterThan(0)
    const fullPack = catalog.items.find(item => item.packType === 'full') ?? catalog.items[0]!

    const tightenRes = await runtime.app.request('/api/sim/v1/admin/governance/overlay-dry-run', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: linhaiCookie, origin: 'http://localhost' },
      body: JSON.stringify({ mode: 'tighten', packId: fullPack.id }),
    })
    expect(tightenRes.status).toBe(200)
    const tightenBody = governanceOverlayDryRunResponseSchema.parse(await tightenRes.json())
    expect(tightenBody.allowed).toBe(true)
    expect(tightenBody.code).toBe('HOSPITAL_OVERLAY_VALID')

    const relaxRes = await runtime.app.request('/api/sim/v1/admin/governance/overlay-dry-run', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: linhaiCookie, origin: 'http://localhost' },
      body: JSON.stringify({ mode: 'relax', packId: fullPack.id }),
    })
    expect(relaxRes.status).toBe(200)
    const relaxBody = governanceOverlayDryRunResponseSchema.parse(await relaxRes.json())
    expect(relaxBody.allowed).toBe(false)
    expect(relaxBody.code).toBe('HOSPITAL_OVERLAY_SAFETY_RELAXATION_FORBIDDEN')

    // 4. 上线准入考试：正常通过 vs 模拟注入一条失效指南触发阻断
    const examNormalRes = await runtime.app.request('/api/sim/v1/admin/governance/exam/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: linhaiCookie, origin: 'http://localhost' },
      body: JSON.stringify({ packId: fullPack.id, simulateFaultyGuideline: false }),
    })
    expect(examNormalRes.status).toBe(200)
    const examNormal = governanceExamRunResponseSchema.parse(await examNormalRes.json())
    expect(examNormal.llmInvocationCount).toBe(0)
    expect(examNormal.blocksActivation).toBe(false)
    expect(examNormal.passedCount).toBeGreaterThan(0)

    const examFaultRes = await runtime.app.request('/api/sim/v1/admin/governance/exam/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: linhaiCookie, origin: 'http://localhost' },
      body: JSON.stringify({ packId: fullPack.id, simulateFaultyGuideline: true }),
    })
    expect(examFaultRes.status).toBe(200)
    const examFault = governanceExamRunResponseSchema.parse(await examFaultRes.json())
    expect(examFault.blocksActivation).toBe(true)
    expect(examFault.simulatedFaultInjected).toBe(true)
    expect(examFault.failedCount).toBeGreaterThanOrEqual(1)
    expect(examFault.rows.some(row => !row.passed && row.detailZh.includes('知识主张校验状态不符'))).toBe(true)

    // 5. 锁定指南库可逆模拟撤回 -> 临床端立即降级为 unavailable -> 恢复后立即还原 available（全程未切换临床身份）
    const guideList = governanceGuidelineListResponseSchema.parse(
      await (await runtime.app.request('/api/sim/v1/admin/governance/guidelines', {
        headers: { cookie: linhaiCookie },
      })).json(),
    )
    expect(guideList.previewRetractionSupported).toBe(true)
    const matchedGuide = guideList.items.find(item => (
      item.sourceId === targetSourceId
      || availableTopicBefore.guidelines.some(g => g.title === item.title)
    )) ?? guideList.items[0]!

    const retractRes = await runtime.app.request('/api/sim/v1/admin/governance/guidelines/simulate-retract', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: linhaiCookie, origin: 'http://localhost' },
      body: JSON.stringify({ retracted: true, sourceId: matchedGuide.sourceId }),
    })
    expect(retractRes.status).toBe(200)
    const afterRetractList = governanceGuidelineListResponseSchema.parse(await retractRes.json())
    expect(afterRetractList.items.find(item => item.sourceId === matchedGuide.sourceId)?.status).toBe('retracted-preview')

    // 同一临床会话立即读王淑芬专题，已进入 unavailable 原文保护态
    const topicsRetracted = guidelineTopicBundleSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${wangCaseId}/guideline-topics?topicId=${availableTopicBefore.topic.id}`, {
        headers: { cookie: linhaiCookie },
      })).json(),
    )
    expect(topicsRetracted.items[0]?.status).toBe('unavailable')
    expect(topicsRetracted.items[0]?.degradedReason).toContain('不可用')

    // 恢复指南 -> 同一临床会话立即恢复 available
    const restoreRes = await runtime.app.request('/api/sim/v1/admin/governance/guidelines/simulate-retract', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: linhaiCookie, origin: 'http://localhost' },
      body: JSON.stringify({ retracted: false, sourceId: matchedGuide.sourceId }),
    })
    expect(restoreRes.status).toBe(200)

    const topicsRestored = guidelineTopicBundleSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${wangCaseId}/guideline-topics?topicId=${availableTopicBefore.topic.id}`, {
        headers: { cookie: linhaiCookie },
      })).json(),
    )
    expect(topicsRestored.items[0]?.status).toBe('available')

    // 6. 操作留痕分页只读查询（仅返回脱敏元数据，且保留主任医师身份归属）
    const auditRes = await runtime.app.request('/api/sim/v1/admin/governance/audit-trail?page=1&pageSize=20', {
      headers: { cookie: linhaiCookie },
    })
    expect(auditRes.status).toBe(200)
    const auditBody = governanceAuditTrailResponseSchema.parse(await auditRes.json())
    expect(auditBody.total).toBeGreaterThan(0)
    expect(auditBody.items[0]?.timestamp).toBeTruthy()
    expect(auditBody.items.some(item => item.operation === 'admin.governance.overlay-dry-run' && item.actorLabelZh === previewChiefPhysicianAccount.name)).toBe(true)
    expect(auditBody.items.some(item => item.operation === 'admin.governance.guideline.simulate-retract' && item.actorLabelZh === previewChiefPhysicianAccount.name)).toBe(true)
  }, 45_000)

  it('非 Preview 模式下拒绝模拟撤回指南接口（403 PREVIEW_MODE_DISABLED）', async () => {
    const { password, runtime } = await createRuntime(false)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const res = await runtime.app.request('/api/sim/v1/admin/governance/guidelines/simulate-retract', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({ retracted: true, sourceId: 'any-source' }),
    })
    expect(res.status).toBe(403)
    expect(apiErrorSchema.parse(await res.json()).error.code).toBe('PREVIEW_MODE_DISABLED')
  })
})
