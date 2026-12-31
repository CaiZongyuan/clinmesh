import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  billingCaseSchema,
  commandResponseSchema,
  doctorCaseDetailSchema,
  imagingRequestDraftResponseSchema,
  issueImagingRequestResponseSchema,
  paymentPreviewResponseSchema,
  paymentResponseSchema,
  registrationCatalogSchema,
  startVisitResponseSchema,
  triageResponseSchema,
} from '@clinmesh/contracts/his'
import { imagingPreparationBatchSchema } from '@clinmesh/contracts/imaging'
import {
  containsLocalFilesystemPath,
  medicalSpatialSessionResponseSchema,
} from '@clinmesh/contracts/medical-spatial'
import {
  startSyntheticCaseResultSchema,
  syntheticCaseInstanceSchema,
} from '@clinmesh/contracts/scenario'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { installSyntheticImagingAssets } from '../../server/tests/fixtures/imaging-catalog.ts'
import {
  caseBundle,
  lungCancer,
  persona,
  SequenceSyntheaProvider,
  snomed,
} from '../../server/tests/fixtures/imaging-scenario.ts'
import { satisfyOutpatientOrderPrerequisites } from '../../server/tests/fixtures/outpatient-order-gate.ts'
import { practitionerRoleHeader, rememberCookiePractitionerRole } from '../../server/tests/fixtures/request-role.ts'
import { expect, test } from './fixtures.ts'
import { openWorkspaceTab } from './workspace-tabs.fixture.ts'

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)))
const DEFAULT_LOCAL_IMAGING_ASSETS = join(REPO_ROOT, '.data', 'imaging-assets')
const DEFAULT_LOCAL_IMAGING_CATALOG = join(REPO_ROOT, 'data', 'imaging')

function makeSyntheticNifti1Bytes(nx = 16, ny = 16, nz = 12): Uint8Array {
  const voxOffset = 352
  const out = new Uint8Array(voxOffset + nx * ny * nz * 2)
  const view = new DataView(out.buffer)
  view.setInt32(0, 348, true)
  view.setInt16(40, 3, true)
  view.setInt16(42, nx, true)
  view.setInt16(44, ny, true)
  view.setInt16(46, nz, true)
  view.setInt16(48, 1, true)
  view.setInt16(70, 4, true)
  view.setInt16(72, 16, true)
  view.setFloat32(76, 1, true)
  view.setFloat32(80, 1, true)
  view.setFloat32(84, 1, true)
  view.setFloat32(88, 1.5, true)
  view.setFloat32(108, voxOffset, true)
  view.setFloat32(112, 1, true)
  view.setFloat32(116, 0, true)
  out[123] = 2
  view.setInt16(254, 1, true)
  view.setFloat32(280, -1, true); view.setFloat32(292, nx / 2, true)
  view.setFloat32(300, -1, true); view.setFloat32(308, ny / 2, true)
  view.setFloat32(320, 1.5, true); view.setFloat32(324, -(nz * 1.5) / 2, true)
  out.set([0x6e, 0x2b, 0x31, 0x00], 344)
  let ptr = voxOffset
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        const d = Math.hypot(x - nx / 2, y - ny / 2, (z - nz / 2) * 1.2)
        view.setInt16(ptr, d < 3.5 ? 60 : d < 6.5 ? -550 : -1000, true)
        ptr += 2
      }
    }
  }
  return out
}

type BrowserServer = Awaited<ReturnType<typeof startBrowserServer>>

const ADMIN_CONTEXT = {
  actorId: 'actor-administrator',
  epoch: 'epoch-1',
  locationId: 'location-administrator',
  organizationId: 'organization-clinmesh',
  practitionerId: 'practitioner-administrator',
  practitionerRoleId: 'practitioner-role-administrator',
  roleCode: 'administrator' as const,
  scenarioRunId: 'scenario-run-1',
  workspaceId: 'workspace-demo',
}

function resolveRealMedicalSpatialRoot(): string | undefined {
  const fromEnv = process.env.CLINMESH_MEDICAL_SPATIAL_ROOT?.trim()
  if (fromEnv && existsSync(fromEnv)) {
    return resolve(fromEnv)
  }
  return undefined
}

async function signInServer(server: BrowserServer, email: string): Promise<string> {
  const response = await server.runtime.app.request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: server.origin,
    },
    body: JSON.stringify({ email, password: server.password }),
  })
  expect(response.status).toBe(200)
  const cookie = response.headers.get('set-cookie')?.split(';', 1)[0] ?? ''
  await rememberCookiePractitionerRole(server.runtime, cookie)
  return cookie
}

function mutationInit(
  server: BrowserServer,
  cookie: string,
  body: unknown,
  method: 'POST' | 'PUT' = 'POST',
): RequestInit {
  return {
    method,
    headers: {
      'content-type': 'application/json',
      cookie,
      'idempotency-key': randomUUID(),
      origin: server.origin,
      ...practitionerRoleHeader(cookie),
    },
    body: JSON.stringify(body),
  }
}

async function preparePublishedOutpatientCtCase(server: BrowserServer) {
  const { runtime } = server
  await runtime.scenarioData.enqueueGeneration({
    context: ADMIN_CONTEXT,
    idempotencyKey: randomUUID(),
    request: {
      moduleMode: 'all',
      modules: [],
      name: '三维影像测试患者',
      population: { age: { maximum: 90, minimum: 0 }, count: 1, gender: 'any' },
      providerId: 'synthea',
      seeds: { clinical: 7331, population: 4242 },
      timeRange: { end: '2026-08-01', start: '2020-01-01' },
      timeZone: 'Asia/Shanghai',
    },
  })
  const processed = await runtime.scenarioData.processNextGenerationJob()
  expect(processed?.status).toBe('succeeded')
  const syntheticCaseId = processed!.caseIds[0]!

  const adminCookie = await signInServer(server, 'admin@demo.clinmesh.local')
  const prepResp = await runtime.app.request(
    '/api/sim/v1/admin/imaging-preparations',
    mutationInit(server, adminCookie, { input: { caseIds: [syntheticCaseId] } }),
  )
  expect(prepResp.status).toBe(200)
  commandResponseSchema(imagingPreparationBatchSchema).parse(await prepResp.json())

  await runtime.patientPersona.enqueue({
    caseId: syntheticCaseId,
    context: ADMIN_CONTEXT,
    idempotencyKey: randomUUID(),
  })
  await runtime.patientPersona.processNext()

  const readyCase = syntheticCaseInstanceSchema.parse(await (await runtime.app.request(
    `/api/sim/v1/synthetic-cases/${encodeURIComponent(syntheticCaseId)}`,
    { headers: { cookie: adminCookie } },
  )).json())

  const registrarCookie = await signInServer(server, 'registrar@demo.clinmesh.local')
  const regCatalog = registrationCatalogSchema.parse(await (await runtime.app.request(
    '/api/his/v1/catalogs/registration',
    { headers: { cookie: registrarCookie } },
  )).json())
  const startResp = await runtime.app.request(
    `/api/his/v1/synthetic-cases/${encodeURIComponent(syntheticCaseId)}/actions/start-outpatient-visit`,
    mutationInit(server, registrarCookie, {
      activeBriefRevision: readyCase.activeBriefRevision,
      departmentId: 'department-general-medicine',
      expectedCaseRevision: readyCase.revision,
      locationId: 'location-outpatient',
      visitDate: regCatalog.virtualDate,
      visitTypeId: regCatalog.visitTypes[0]!.id,
    }),
  )
  expect(startResp.status).toBe(200)
  const visit = commandResponseSchema(startSyntheticCaseResultSchema).parse(await startResp.json()).data

  const triageCookie = await signInServer(server, 'triage@demo.clinmesh.local')
  const triageResp = await runtime.app.request(
    `/api/his/v1/encounters/${visit.encounterId}/actions/record-triage`,
    mutationInit(server, triageCookie, {
      expectedVersions: { [`Encounter/${visit.encounterId}`]: '1', [`Task/${visit.queueTaskId}`]: '1' },
      input: {
        acuityCode: 'level-3',
        bloodPressure: { diastolicMmHg: 80, systolicMmHg: 122 },
        chiefComplaint: persona.chiefComplaint,
        oxygenSaturationPct: 98,
        pulseBpm: 84,
        respirationBpm: 18,
        temperatureC: 36.7,
      },
    }),
  )
  expect(triageResp.status).toBe(200)
  const triage = triageResponseSchema.parse(await triageResp.json()).data

  const doctorCookie = await signInServer(server, 'doctor@demo.clinmesh.local')
  const firstVisitResp = await runtime.app.request(
    `/api/his/v1/encounters/${visit.encounterId}/actions/start-first-visit`,
    mutationInit(server, doctorCookie, {
      expectedVersions: { [`Encounter/${visit.encounterId}`]: '2', [`Task/${triage.doctorTaskId}`]: '1' },
      input: {},
    }),
  )
  expect(firstVisitResp.status).toBe(200)
  startVisitResponseSchema.parse(await firstVisitResp.json())

  const prereq = await satisfyOutpatientOrderPrerequisites(runtime, doctorCookie, visit.outpatientCaseId, {
    origin: server.origin,
  })
  const expectedVersions = { [`Encounter/${visit.encounterId}`]: prereq.encounterVersion }
  const draftResp = await runtime.app.request(
    `/api/his/v1/encounters/${visit.encounterId}/imaging-request/draft`,
    mutationInit(server, doctorCookie, {
      expectedVersions,
      input: { expectedDraftVersion: 0, indication: '咳嗽两周伴肺结节评估', serviceId: 'imaging-chest-ct-plain' },
    }, 'PUT'),
  )
  expect(draftResp.status).toBe(200)
  const { draftVersion } = imagingRequestDraftResponseSchema.parse(await draftResp.json()).data
  const issuedResp = await runtime.app.request(
    `/api/his/v1/encounters/${visit.encounterId}/imaging-request/actions/issue`,
    mutationInit(server, doctorCookie, { expectedVersions, input: { expectedDraftVersion: draftVersion } }),
  )
  expect(issuedResp.status).toBe(200)
  const imagingRequest = issueImagingRequestResponseSchema.parse(await issuedResp.json()).data.request

  const cashierCookie = await signInServer(server, 'cashier@demo.clinmesh.local')
  const billingResp = await runtime.app.request(`/api/his/v1/billing/cases/${visit.outpatientCaseId}`, {
    headers: { cookie: cashierCookie },
  })
  expect(billingResp.status).toBe(200)
  const charge = billingCaseSchema.parse(await billingResp.json()).charges.find(
    item => item.chargeItemId === imagingRequest.billing!.chargeItemId,
  )!
  expect(charge).toBeDefined()
  const payExpected = { [`ChargeItem/${charge.chargeItemId}`]: String(charge.chargeVersion) }
  const previewResp = await runtime.app.request(
    '/api/his/v1/payments/actions/preview',
    mutationInit(server, cashierCookie, {
      expectedVersions: payExpected,
      input: {
        caseId: visit.outpatientCaseId,
        category: 'imaging',
        chargeItemId: charge.chargeItemId,
        simulatorRule: 'success',
      },
    }),
  )
  expect(previewResp.status).toBe(200)
  const preview = paymentPreviewResponseSchema.parse(await previewResp.json()).data
  const confirmResp = await runtime.app.request(
    `/api/his/v1/payments/${preview.previewId}/actions/confirm`,
    mutationInit(server, cashierCookie, {
      expectedVersions: payExpected,
      input: { commitToken: preview.commitToken },
    }),
  )
  expect(confirmResp.status).toBe(200)
  expect(paymentResponseSchema.parse(await confirmResp.json()).data.outcome).toBe('success')

  while (await runtime.dispatcher.dispatchOnce() !== undefined) { /* publish CT report */ }

  const caseDetail = doctorCaseDetailSchema.parse(await (await runtime.app.request(
    `/api/his/v1/doctor/cases/${visit.outpatientCaseId}`,
    { headers: { cookie: doctorCookie } },
  )).json())
  const ctStudyId = caseDetail.imagingRequests!.requests[0]!.report!.studyId
  expect(ctStudyId).toBeTruthy()
  return { caseDetail, ctStudyId }
}

test('Medical Spatial plugin exposes module toggle in settings and degrades cleanly in /imaging without an external sidecar', async ({ page, webRoot }) => {
  const pageErrors: string[] = []
  page.on('pageerror', error => pageErrors.push(error.message))

  const server = await startBrowserServer(webRoot, {
    extraEnabledModules: ['medical-spatial'],
    medicalSpatial: { env: { PATH: '' } },
  })

  try {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${server.origin}/settings/modules`)
    await page.getByLabel('账户邮箱').fill('admin@demo.clinmesh.local')
    await page.getByLabel('账户密码').fill(server.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()

    await expect(page.getByRole('heading', { level: 1, name: '模块与数据包' })).toBeVisible()
    const msSwitch = page.getByTestId('module-switch-medical-spatial')
    await expect(msSwitch).toBeVisible()
    await expect(msSwitch).toHaveAttribute('aria-checked', 'true')
    await expect(page.getByTestId('ms-settings-load-ai-btn')).toBeVisible()

    // M5: Settings -> Appearance (/settings) renders lazy-loaded 3D imaging viewer preferences
    await page.goto(`${server.origin}/settings`)
    await expect(page.getByTestId('ms-pref-layout-toggle')).toBeVisible({ timeout: 15_000 })

    const statusPromise = page.waitForResponse(response => response.url().includes('/api/medical-spatial/v1/status'))
    await page.goto(`${server.origin}/imaging`)
    const statusResp = await statusPromise
    expect(statusResp.status()).toBe(200)
    const statusRaw = await statusResp.text()
    expect(containsLocalFilesystemPath(statusRaw)).toBe(false)

    // Left rail exposes dedicated 3D imaging space without leaking Clinical Research when lakehouse is off
    const rail = page.locator('[data-cm="app-rail"]')
    await expect(rail.locator('[data-space="imaging"]')).toBeVisible()
    await expect(rail.locator('[data-space="imaging"]')).toContainText('医疗影像')
    await expect(rail.locator('[data-space="research"]')).toHaveCount(0)
    await expect(page.locator('[data-cm="header"]').getByRole('heading', { level: 1, name: '医疗三维影像工作台' })).toBeVisible()

    await expect(page.getByTestId('medical-spatial-workbench')).toBeVisible()
    await expect(page.getByTestId('medical-spatial-workbench-degraded-alert')).toBeVisible()
    await expect(page.getByTestId('medical-spatial-launch-btn')).toBeDisabled()
    expect(pageErrors).toEqual([])
  } finally {
    await server.close()
  }
})

test('Medical Spatial real sidecar E2E: /imaging standalone 3D workbench & single top header + clinical chest CT read-only 3D MPR & Core 403 write refusal', async ({ browser, page, webRoot }) => {
  const medicalSpatialRoot = resolveRealMedicalSpatialRoot()
  test.skip(
    medicalSpatialRoot === undefined,
    'Set CLINMESH_MEDICAL_SPATIAL_ROOT to a built CaiZongyuan/medical-spatial checkout to run the real sidecar E2E.',
  )
  test.setTimeout(180_000)

  const pageErrors: string[] = []
  page.on('pageerror', error => pageErrors.push(error.message))

  const hasLocalLidcCt = existsSync(join(DEFAULT_LOCAL_IMAGING_ASSETS, 'sources', 'lidc-idri-0028-chest-ct', '0'))
    && existsSync(join(DEFAULT_LOCAL_IMAGING_CATALOG, 'manifest.json'))

  let tempImagingDir: string | undefined
  let imagingAssetDirectory = DEFAULT_LOCAL_IMAGING_ASSETS
  let imagingCatalogDirectory = DEFAULT_LOCAL_IMAGING_CATALOG

  if (!hasLocalLidcCt) {
    tempImagingDir = await mkdtemp(join(tmpdir(), 'clinmesh-ms-e2e-imaging-'))
    imagingAssetDirectory = join(tempImagingDir, 'imaging-assets')
    imagingCatalogDirectory = join(tempImagingDir, 'imaging-catalog')
    await installSyntheticImagingAssets({
      assetDirectory: imagingAssetDirectory,
      assets: [{ assetId: 'synthetic-e2e-ct', examCode: 'chest-ct-plain' }],
      catalogDirectory: imagingCatalogDirectory,
      ctAttributes: { FrameOfReferenceUID: '2.25.9.100' },
      matching: {
        codeSystem: snomed,
        profiles: [{
          ageRange: [40, 79],
          assets: { 'chest-ct-plain': 'synthetic-e2e-ct' },
          conditionCodes: [lungCancer.code],
          finding: 'positive',
          id: 'lung-mass-male-e2e',
          label: '肺部单发肿块（成年男性）',
          sex: 'male',
        }],
        ruleVersion: 1,
        schemaVersion: 1,
        sourceExamCodes: {},
        uncoveredConditions: [],
      },
    })
  }

  const syntheaProvider = new SequenceSyntheaProvider([
    caseBundle({
      birthDate: '1965-05-12',
      gender: 'male',
      index: [{ ...lungCancer, resourceType: 'Condition' }],
      name: '三维影像测试患者',
    }),
    caseBundle({
      birthDate: '1972-09-20',
      gender: 'male',
      index: [{ ...lungCancer, resourceType: 'Condition' }],
      name: '切换隔离对照患者',
    }),
  ])

  const server = await startBrowserServer(webRoot, {
    extraEnabledModules: ['medical-spatial', 'clinical-proposal'],
    imagingAssetDirectory,
    imagingCatalogDirectory,
    medicalSpatial: {
      config: {
        root: medicalSpatialRoot!,
      },
    },
    syntheaProvider,
    chatCompletionsProvider: {
      completeJson: async input => ({
        content: JSON.stringify(input.schemaName === 'patient_dialogue_reply' ? { reply: '好的，医生。' } : persona),
        model: 'fake-e2e-model',
      }),
    },
    consultationModel: 'fake-e2e-model',
    patientPersonaModel: 'fake-e2e-model',
  })

  const adminContext = await browser.newContext({ viewport: { width: 1440, height: 900 } })

  try {
    const { caseDetail, ctStudyId } = await preparePublishedOutpatientCtCase(server)
    const secondCase = await preparePublishedOutpatientCtCase(server)
    expect(secondCase.caseDetail.patient.name).not.toBe(caseDetail.patient.name)

    // 0. M5 empty-workspace check: admin verifies AI weights before any project exists (must recover cleanly from Core null projectId receipt)
    const emptyAdminPage = await adminContext.newPage()
    emptyAdminPage.on('pageerror', error => pageErrors.push(error.message))
    await emptyAdminPage.goto(`${server.origin}/settings/modules`)
    await emptyAdminPage.getByLabel('账户邮箱').fill('admin@demo.clinmesh.local')
    await emptyAdminPage.getByLabel('账户密码').fill(server.password)
    await emptyAdminPage.getByRole('button', { name: '登录', exact: true }).click()
    await expect(emptyAdminPage.getByRole('heading', { level: 1, name: '模块与数据包' })).toBeVisible({ timeout: 20_000 })
    await emptyAdminPage.getByTestId('ms-settings-load-ai-btn').click()
    await expect(emptyAdminPage.getByTestId('ms-settings-ai-config-panel')).toBeVisible({ timeout: 25_000 })
    await emptyAdminPage.getByTestId('ms-settings-verify-weights-btn').click()
    await expect(emptyAdminPage.getByRole('status').filter({ hasText: /权重已就绪|尚未检测到完整本地权重/ })).toBeVisible({ timeout: 30_000 })
    await expect(emptyAdminPage.getByText(/expected string, received null/)).toHaveCount(0)
    await emptyAdminPage.close()

    // 1. Doctor signs in via browser UI on standalone /imaging space
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${server.origin}/imaging`)
    await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
    await page.getByLabel('账户密码').fill(server.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()

    // 2. /imaging standalone 3D Spatial Workbench: rail entry, single top header, real handshake, keep-alive, lease release
    const rail = page.locator('[data-cm="app-rail"]')
    const imagingRailBtn = rail.locator('[data-space="imaging"]')
    await expect(imagingRailBtn).toBeVisible({ timeout: 20_000 })
    await expect(imagingRailBtn).toHaveAttribute('aria-current', 'page')
    await expect(rail.locator('[data-space="research"]')).toHaveCount(0)
    const railLabelOverflow = await imagingRailBtn.locator('span').evaluate(el => el.scrollWidth > el.clientWidth + 1)
    expect(railLabelOverflow).toBe(false)

    await expect(page.getByTestId('medical-spatial-workbench')).toBeVisible({ timeout: 20_000 })
    await expect(page.getByTestId('medical-spatial-workbench')).toContainText('服务就绪')
    await expect(page.getByText('Zone 2 隔离')).toHaveCount(0)
    await expect(page.getByText('内置助手关闭')).toHaveCount(0)
    await page.getByTestId('medical-spatial-tech-details-btn').click()
    await expect(page.getByTestId('medical-spatial-tech-details-popover')).toContainText('Python 3.12 就绪')
    await page.keyboard.press('Escape')

    let researchSessionCreateCount = 0
    let researchLeaseReleasedEarly = false
    const onResearchRequest = (req: { url(): string; method(): string }) => {
      if (req.url().endsWith('/api/medical-spatial/v1/sessions') && req.method() === 'POST') {
        researchSessionCreateCount += 1
      }
      if (req.url().includes('/api/medical-spatial/v1/leases/') && req.url().endsWith('/release')) {
        researchLeaseReleasedEarly = true
      }
    }
    page.on('request', onResearchRequest)

    const researchSessionPromise = page.waitForResponse(
      resp => resp.url().endsWith('/api/medical-spatial/v1/sessions') && resp.request().method() === 'POST',
    )
    await page.getByTestId('medical-spatial-launch-btn').click()
    const researchSessionResp = await researchSessionPromise
    expect(researchSessionResp.status()).toBe(201)
    const researchRaw = await researchSessionResp.text()
    expect(containsLocalFilesystemPath(researchRaw)).toBe(false)
    const researchSession = medicalSpatialSessionResponseSchema.parse(JSON.parse(researchRaw))
    expect(researchSession.assistantEnabled).toBe(false)
    expect(researchSession.coreProxyBasePath).toBe(`/api/medical-spatial/v1/leases/${researchSession.leaseId}/core`)
    expect(researchRaw).not.toContain('sessionToken')

    // Zero Studio iframe anywhere in DOM; single unified top header with status & controls (zero stacked second bar)
    await expect(page.locator('iframe')).toHaveCount(0)
    await expect(page.getByTestId('medical-spatial-native-workbench')).toBeVisible()
    await expect(page.getByTestId('medical-spatial-inline-header')).toHaveCount(0)
    const shellHeader = page.locator('[data-cm="header"]')
    await expect(shellHeader.getByRole('heading', { level: 1, name: '医疗三维影像工作台' })).toBeVisible()
    await expect(shellHeader.getByTestId('medical-spatial-status-ready')).toBeVisible({ timeout: 60_000 })
    await expect(shellHeader.getByTestId('medical-spatial-header-meta')).toContainText('科研模式')
    await expect(shellHeader.getByTestId('medical-spatial-stop-btn')).toBeVisible()

    // M2: Create a brand-new research project and upload a synthetic NIfTI-1 volume
    await page.getByTestId('ms-hub-new-project-btn').click()
    await page.getByTestId('ms-new-project-name-input').fill('肺结节全流程研究')
    await page.getByTestId('ms-new-project-id-input').fill('e2e-nodule-study')
    await page.getByTestId('ms-create-project-submit-btn').click()
    await expect(page.getByTestId('ms-project-card-e2e-nodule-study')).toBeVisible({ timeout: 20_000 })

    const synthDir = await mkdtemp(join(tmpdir(), 'clinmesh-ms-nifti-'))
    const synthFilePath = join(synthDir, 'phantom-chest.nii')
    await writeFile(synthFilePath, makeSyntheticNifti1Bytes(16, 16, 12))
    try {
      await page.getByTestId('ms-sidebar-import-btn').click()
      await expect(page.getByTestId('medical-spatial-import-dialog')).toBeVisible()
      await page.getByTestId('medical-spatial-import-dialog').locator('input[type="file"]').setInputFiles(synthFilePath)
      await page.getByTestId('ms-import-submit-btn').click()
      await expect(page.getByTestId('native-mpr-viewer')).toBeVisible({ timeout: 60_000 })
      await expect(page.getByTestId('mpr-canvas-axial')).toBeVisible()
      await expect(page.getByTestId('mpr-edit-tools')).toBeVisible()

      // M3: Create blank segmentation, paint a real brush stroke on axial canvas -> voxel count > 0
      await expect(page.getByTestId('ms-create-blank-seg-btn')).toBeEnabled({ timeout: 20_000 })
      await page.getByTestId('ms-create-blank-seg-btn').click()
      await expect(page.getByTestId('ms-draft-undo-btn')).toBeVisible({ timeout: 45_000 })

      await page.getByTestId('mpr-tool-brush').click()
      const resAxial = page.getByTestId('mpr-canvas-axial')
      const box = await resAxial.boundingBox()
      expect(box).not.toBeNull()
      const cx = box!.x + box!.width / 2
      const cy = box!.y + box!.height / 2
      await page.mouse.move(cx - 12, cy)
      await page.mouse.down()
      await page.mouse.move(cx + 12, cy, { steps: 4 })
      await page.mouse.up()
      // Wait for real Core annotation.applyStroke to commit and update non-zero voxel count
      await expect(page.getByTestId('ms-segmentation-panel')).toContainText('1 次编辑', { timeout: 45_000 })
      await expect(page.getByTestId('ms-segmentation-panel')).toContainText(/[1-9]\d*\s+vox/, { timeout: 10_000 })

      // P1 deterministic operator E2E (#1168): run real Python Worker physical-mm SDF dilate on the painted mask
      await page.getByLabel('形态学操作').click()
      await page.getByRole('option', { name: /膨胀|Dilate/i }).click()
      await page.getByTestId('ms-morph-run-btn').click()
      await expect(page.getByText(/形态学处理（dilate）完成/)).toBeVisible({ timeout: 45_000 })

      // Single-artifact lossless NIfTI volume export E2E (#1167)
      const exportVolPromise = page.waitForResponse(
        resp => resp.url().includes('/v1/operations/export.volumeNifti') && resp.request().method() === 'POST',
        { timeout: 45_000 },
      )
      await page.getByTestId('ms-export-volume-nifti-btn').click()
      expect((await exportVolPromise).status()).toBeLessThan(300)

      // M4: Real Python 3.12 VTK 3D surface reconstruction + authoritative spatial.volume
      await page.getByRole('tab', { name: '3D/几何' }).click()
      await page.getByTestId('ms-reconstruct-all-btn').click()
      await expect(page.getByTestId('ms-geometry-panel')).toContainText('三角面', { timeout: 60_000 })
      await page.getByTestId('ms-compute-volume-btn').click()
      await expect(page.getByTestId('ms-volume-report')).toBeVisible({ timeout: 30_000 })

      // M6: Spatial comment pin + review submit & explicit solo-policy confirmation (#1166)
      await page.getByTestId('mpr-tool-comment').click()
      await page.mouse.click(cx, cy)
      await expect(page.getByTestId('ms-comment-composer')).toBeVisible()
      await page.getByTestId('ms-comment-textarea').fill('结节中心空间锚点批注')
      await page.getByTestId('ms-comment-submit-btn').click()
      await expect(page.getByTestId('ms-comments-review-panel')).toContainText('结节中心空间锚点批注', { timeout: 20_000 })

      await page.getByTestId('ms-review-note-input').fill('E2E 首次分割提交')
      await page.getByTestId('ms-submit-review-btn').click()
      await expect(page.getByTestId('ms-comments-review-panel')).toContainText('待审核', { timeout: 30_000 })
      const approveBtn = page.locator('[data-testid^="ms-review-approve-btn-"]').first()
      await approveBtn.click()
      // Under default dual-reviewer policy, self-approval requires explicit solo-research confirmation
      const soloConfirmBtn = page.locator('[data-testid^="ms-review-solo-confirm-btn-"]').first()
      if (await soloConfirmBtn.isVisible({ timeout: 8_000 }).catch(() => false)) {
        await soloConfirmBtn.click()
      }
      await expect(page.getByTestId('ms-comments-review-panel')).toContainText('已批准', { timeout: 30_000 })

      // M5: Real heuristic-smoke AI auto-segmentation end-to-end (Core -> Python adapter -> candidate masks -> auto 3D -> MPR)
      await page.getByRole('tab', { name: '分割' }).click()
      await page.getByTestId('ms-open-ai-seg-btn').click()
      await expect(page.getByTestId('ms-ai-segmentation-dialog')).toBeVisible({ timeout: 15_000 })
      await page.getByTestId('ms-ai-model-select').click()
      await page.getByRole('option', { name: /肺结节|lung_nodules/i }).click()
      await page.getByTestId('ms-ai-backend-select').click()
      await page.getByRole('option', { name: /快速烟测引擎|Heuristic Smoke|heuristic-smoke/i }).click()
      await page.getByTestId('ms-ai-auto-3d-switch').click()
      await page.getByTestId('ms-ai-run-submit-btn').click()
      await expect(page.getByTestId('ms-ai-segmentation-dialog')).toHaveCount(0, { timeout: 60_000 })
      await expect(page.getByTestId('ms-segmentation-panel')).toContainText('AI Lung', { timeout: 30_000 })
      await expect(page.getByTestId('ms-segmentation-panel')).toContainText(/[1-9]\d*\s+vox/, { timeout: 10_000 })
    } finally {
      await rm(synthDir, { recursive: true, force: true })
    }

    // Option 3 keep-alive: switching to /chat and back to /imaging within the same scope keeps the native workbench & lease alive
    // without leaking /imaging header portals into /chat's top header
    await page.getByRole('button', { name: /聊天/ }).first().click()
    await expect(page.getByTestId('imaging-space-keepalive-host')).toHaveAttribute('data-keepalive-hidden', 'true')
    await expect(shellHeader.getByTestId('medical-spatial-header-meta')).toHaveCount(0)
    await expect(shellHeader.getByTestId('medical-spatial-header-actions')).toHaveCount(0)
    expect(researchLeaseReleasedEarly).toBe(false)
    await imagingRailBtn.click()
    await expect(page.getByTestId('imaging-space-keepalive-host')).not.toHaveAttribute('data-keepalive-hidden', 'true')
    await expect(page.getByTestId('medical-spatial-native-workbench')).toBeVisible()
    await expect(shellHeader.getByTestId('medical-spatial-status-ready')).toBeVisible()
    await expect(shellHeader.getByTestId('medical-spatial-header-actions')).toBeVisible()
    expect(researchSessionCreateCount).toBe(1)
    expect(researchLeaseReleasedEarly).toBe(false)
    page.off('request', onResearchRequest)

    const researchReleasePromise = page.waitForResponse(
      resp => resp.url().includes(`/api/medical-spatial/v1/leases/${researchSession.leaseId}/release`),
    )
    await page.getByTestId('medical-spatial-stop-btn').click()
    expect((await researchReleasePromise).status()).toBe(200)
    await expect(page.getByTestId('medical-spatial-native-workbench')).toHaveCount(0)

    // M5 existing-project check: admin verifies AI weights once a workspace project exists (Core returns full receipt & missing dataset list)
    const projectAdminPage = await adminContext.newPage()
    projectAdminPage.on('pageerror', error => pageErrors.push(error.message))
    await projectAdminPage.goto(`${server.origin}/settings/modules`)
    await projectAdminPage.getByTestId('ms-settings-load-ai-btn').click()
    await expect(projectAdminPage.getByTestId('ms-settings-ai-config-panel')).toBeVisible({ timeout: 25_000 })
    await projectAdminPage.getByTestId('ms-settings-verify-weights-btn').click()
    await expect(projectAdminPage.getByRole('status').filter({ hasText: /权重已就绪|尚未检测到完整本地权重/ })).toBeVisible({ timeout: 30_000 })
    await expect(projectAdminPage.getByText(/expected string, received null/)).toHaveCount(0)
    await projectAdminPage.close()

    // 3. Clinical Outpatient Chest CT Report -> Native 3D MPR (Read-only) -> real canvas first frame -> Core 403 write refusal
    await page.goto(`${server.origin}/consultation`)
    const queueBtn = page.getByRole('button', { name: /^候诊队列 ·/ })
    if (await queueBtn.isVisible()) await queueBtn.click()
    await page.getByRole('tab', { name: '在诊', exact: true }).click()
    await page.getByRole('button', { name: `选择病例 ${caseDetail.patient.name}`, exact: true }).click()
    await openWorkspaceTab(page, '检验')

    const reportRegion = page.getByRole('region', { name: /^报告/ })
    await reportRegion.getByRole('button', { name: /阅读：.*CT/ }).click()

    const modeSwitch = page.getByRole('radiogroup', { name: '影像阅片模式切换' })
    await expect(modeSwitch).toBeVisible({ timeout: 20_000 })
    const clinicalSessionPromise = page.waitForResponse(
      resp => resp.url().includes(`/api/medical-spatial/v1/studies/${ctStudyId}/sessions`)
        && resp.request().method() === 'POST',
      { timeout: 90_000 },
    )
    await modeSwitch.getByRole('radio', { name: '三维 MPR（只读）' }).click()

    const clinicalSessionResp = await clinicalSessionPromise
    const clinicalRaw = await clinicalSessionResp.text()
    expect(clinicalSessionResp.status(), clinicalRaw).toBe(201)
    expect(containsLocalFilesystemPath(clinicalRaw)).toBe(false)
    expect(clinicalRaw).not.toContain('lidc-idri')
    expect(clinicalRaw).not.toContain('synthetic-e2e-ct')
    expect(clinicalRaw).not.toContain('sessionToken')
    const clinicalSession = medicalSpatialSessionResponseSchema.parse(JSON.parse(clinicalRaw))
    expect(clinicalSession.readOnly).toBe(true)
    expect(clinicalSession.assistantEnabled).toBe(false)
    expect(clinicalSession.exportAllowed).toBe(false)
    expect(clinicalSession.volumeRef).toBeTruthy()
    expect(clinicalSession.coreProxyBasePath).toBe(`/api/medical-spatial/v1/leases/${clinicalSession.leaseId}/core`)

    // Zero iframe; native MPR canvases visible with real CT slice rendered via HTTP 206 Range
    await expect(page.locator('iframe')).toHaveCount(0)
    const axialCanvas = page.getByTestId('mpr-canvas-axial')
    await expect(axialCanvas).toBeVisible({ timeout: 60_000 })
    await expect(page.getByTestId('mpr-viewport-coronal')).toBeVisible()
    await expect(page.getByTestId('mpr-viewport-sagittal')).toBeVisible()
    await expect(page.getByTestId('mpr-edit-tools')).toHaveCount(0)
    await expect(page.getByTestId('medical-spatial-status-ready')).toBeAttached({ timeout: 90_000 })
    const axialBox = await axialCanvas.boundingBox()
    expect(axialBox).not.toBeNull()
    expect(axialBox!.height).toBeGreaterThan(200)
    const renderedSliceAttr = await page.getByTestId('mpr-viewport-axial').getAttribute('data-rendered-slice')
    expect(Number(renderedSliceAttr)).toBeGreaterThanOrEqual(0)

    // Core independently refuses any write operation with HTTP 403 via same-origin proxy
    const writeProbe = await page.evaluate(async ({ basePath, workspaceId }) => {
      const prefix = 'clinmesh.page-practitioner-role:v1:'
      const roleId = window.name.startsWith(prefix) ? window.name.slice(prefix.length) : ''
      const headers: Record<string, string> = { 'content-type': 'application/json' }
      if (roleId) headers['X-ClinMesh-Practitioner-Role'] = roleId
      const resp = await fetch(`${basePath}/v1/operations/project.create`, {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify({
          workspaceId,
          input: { projectId: 'forbidden-write-attempt', name: 'Forbidden' },
        }),
      })
      return { status: resp.status, body: await resp.text() }
    }, { basePath: clinicalSession.coreProxyBasePath, workspaceId: clinicalSession.workspaceId })
    expect(writeProbe.status, writeProbe.body).toBe(403)

    // Same-origin proxy strictly blocks non-allowlisted admin/shutdown routes with HTTP 403
    const shutdownProbe = await page.evaluate(async (basePath) => {
      const prefix = 'clinmesh.page-practitioner-role:v1:'
      const roleId = window.name.startsWith(prefix) ? window.name.slice(prefix.length) : ''
      const headers: Record<string, string> = {}
      if (roleId) headers['X-ClinMesh-Practitioner-Role'] = roleId
      const resp = await fetch(`${basePath}/v1/admin/shutdown`, {
        method: 'POST',
        credentials: 'include',
        headers,
      })
      return { status: resp.status, body: await resp.text() }
    }, clinicalSession.coreProxyBasePath)
    expect(shutdownProbe.status, shutdownProbe.body).toBe(403)

    // Confirm onFrameShown unlocked report viewing (same-visit view recorded -> 已查看待复核)
    await expect(reportRegion).toContainText('已查看待复核', { timeout: 15_000 })

    // Switching directly to another patient case tears down Case 1's native 3D MPR & releases its lease automatically
    const clinicalReleasePromise = page.waitForResponse(
      resp => resp.url().includes(`/api/medical-spatial/v1/leases/${clinicalSession.leaseId}/release`),
    )
    await page.getByRole('button', { name: `选择病例 ${secondCase.caseDetail.patient.name}`, exact: true }).click()
    expect((await clinicalReleasePromise).status()).toBe(200)
    await expect(page.getByTestId('medical-spatial-clinical-viewer')).toHaveCount(0)
    expect(pageErrors).toEqual([])
  } finally {
    await adminContext.close()
    await server.close()
    if (tempImagingDir !== undefined) {
      await rm(tempImagingDir, { recursive: true, force: true })
    }
  }
})
