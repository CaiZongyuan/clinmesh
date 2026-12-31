import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  containsLocalFilesystemPath,
  medicalSpatialSessionResponseSchema,
} from '@clinmesh/contracts/medical-spatial'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { installSyntheticImagingAssets } from '../../server/tests/fixtures/imaging-catalog.ts'
import { lungCancer, snomed } from '../../server/tests/fixtures/imaging-scenario.ts'
import { expect, test } from './fixtures.ts'

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)))
const DEFAULT_LOCAL_IMAGING_ASSETS = join(REPO_ROOT, '.data', 'imaging-assets')
const DEFAULT_LOCAL_IMAGING_CATALOG = join(REPO_ROOT, 'data', 'imaging')

function resolveRealMedicalSpatialRoot(): string | undefined {
  const fromEnv = process.env.CLINMESH_MEDICAL_SPATIAL_ROOT?.trim()
  if (fromEnv && existsSync(fromEnv)) return resolve(fromEnv)
  const envFile = join(REPO_ROOT, '.env')
  if (!existsSync(envFile)) return undefined
  const line = readFileSync(envFile, 'utf8')
    .split(/\r?\n/)
    .find(item => item.trim().startsWith('CLINMESH_MEDICAL_SPATIAL_ROOT='))
  if (!line) return undefined
  const value = line.slice(line.indexOf('=') + 1).trim().replace(/^["']|["']$/g, '')
  return value && existsSync(value) ? resolve(value) : undefined
}

test('门诊医生一键点击周明远黄金病例，自动直达「检验」页签展示已出片的胸部 CT 与三维 MPR 影像', async ({ page, webRoot }) => {
  test.setTimeout(180_000)

  const pageErrors: string[] = []
  page.on('pageerror', error => pageErrors.push(error.message))

  const hasLocalLidc0094 = existsSync(join(DEFAULT_LOCAL_IMAGING_ASSETS, 'installed', 'lidc-idri-0094-chest-ct'))
    && existsSync(join(DEFAULT_LOCAL_IMAGING_ASSETS, 'sources', 'lidc-idri-0094-chest-ct', '0'))
    && existsSync(join(DEFAULT_LOCAL_IMAGING_CATALOG, 'manifest.json'))

  let tempImagingDir: string | undefined
  let imagingAssetDirectory = DEFAULT_LOCAL_IMAGING_ASSETS
  let imagingCatalogDirectory = DEFAULT_LOCAL_IMAGING_CATALOG

  if (!hasLocalLidc0094) {
    tempImagingDir = await mkdtemp(join(tmpdir(), 'clinmesh-zhou-ct-3d-e2e-'))
    imagingAssetDirectory = join(tempImagingDir, 'imaging-assets')
    imagingCatalogDirectory = join(tempImagingDir, 'imaging-catalog')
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

  const medicalSpatialRoot = resolveRealMedicalSpatialRoot()
  const server = await startBrowserServer(webRoot, {
    extraEnabledModules: medicalSpatialRoot
      ? ['medical-spatial', 'clinical-proposal']
      : ['clinical-proposal'],
    imagingAssetDirectory,
    imagingCatalogDirectory,
    ...(medicalSpatialRoot
      ? { medicalSpatial: { config: { root: medicalSpatialRoot } } }
      : {}),
  })

  try {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${server.origin}/consultation`)
    await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
    await page.getByLabel('账户密码').fill(server.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()

    const chooseBtn = page.getByRole('button', { name: '选择黄金案例', exact: true })
    await expect(chooseBtn).toBeVisible({ timeout: 20_000 })
    await chooseBtn.click()

    const zhouCard = page.getByRole('button', { name: /周明远 · 持续刺激性干咳三周/ })
    await expect(zhouCard).toBeVisible()
    await zhouCard.click()

    // 冠心病三项开关自动收起，仅保留一键三维影像展示说明与启动按钮
    await expect(page.getByTestId('golden-case-instant-ct-summary')).toBeVisible()
    await expect(page.getByRole('group', { name: '预问诊方式' })).toHaveCount(0)

    const popupEvents: unknown[] = []
    page.on('popup', popup => popupEvents.push(popup))

    const preparePromise = page.waitForResponse(
      resp => resp.url().includes('/api/sim/v1/synthetic-cases/golden-pack/prepare')
        && resp.request().method() === 'POST',
      { timeout: 60_000 },
    )
    await page.getByRole('button', { name: '一键开始展示', exact: true }).click()
    const prepareResp = await preparePromise
    expect(prepareResp.status(), await prepareResp.text()).toBe(200)
    expect(popupEvents).toHaveLength(0)

    // 无需手动切换，直接进入周明远病例的「检验」页签并看到已签发的胸部 CT 平扫报告
    await expect(page.getByRole('heading', { name: '周明远', exact: true })).toBeVisible({ timeout: 20_000 })
    const reportRegion = page.getByRole('region', { name: /^报告/ })
    const readCtBtn = reportRegion.getByRole('button', { name: /阅读：.*胸部 CT 平扫/ })
    await expect(readCtBtn).toBeVisible({ timeout: 20_000 })
    await readCtBtn.click()

    if (medicalSpatialRoot) {
      const modeSwitch = page.getByRole('radiogroup', { name: '影像阅片模式切换' })
      await expect(modeSwitch).toBeVisible({ timeout: 25_000 })

      const sessionPromise = page.waitForResponse(
        resp => /\/api\/medical-spatial\/v1\/studies\/[^/]+\/sessions$/.test(new URL(resp.url()).pathname)
          && resp.request().method() === 'POST',
        { timeout: 90_000 },
      )
      await modeSwitch.getByRole('radio', { name: '三维 MPR（只读）' }).click()
      const sessionResp = await sessionPromise
      const sessionRaw = await sessionResp.text()
      expect(sessionResp.status(), sessionRaw).toBe(201)
      expect(containsLocalFilesystemPath(sessionRaw)).toBe(false)
      expect(sessionRaw).not.toContain('lidc-idri')
      expect(sessionRaw).not.toContain('sessionToken')
      const sessionData = medicalSpatialSessionResponseSchema.parse(JSON.parse(sessionRaw))
      expect(sessionData.readOnly).toBe(true)
      expect(sessionData.assistantEnabled).toBe(false)

      const axialCanvas = page.getByTestId('mpr-canvas-axial')
      await expect(axialCanvas).toBeVisible({ timeout: 60_000 })
      await expect(page.getByTestId('mpr-viewport-coronal')).toBeVisible()
      await expect(page.getByTestId('mpr-viewport-sagittal')).toBeVisible()
      await expect(page.getByTestId('medical-spatial-status-ready')).toBeAttached({ timeout: 90_000 })
      const axialBox = await axialCanvas.boundingBox()
      expect(axialBox).not.toBeNull()
      expect(axialBox!.height).toBeGreaterThan(200)
      const renderedSliceAttr = await page.getByTestId('mpr-viewport-axial').getAttribute('data-rendered-slice')
      expect(Number(renderedSliceAttr)).toBeGreaterThanOrEqual(0)

      // 确认首帧显示后正常放行同诊已阅记录（待查看 -> 已查看待复核）
      await expect(reportRegion).toContainText('已查看待复核', { timeout: 20_000 })

      // 点击阅片栏「AI / 3D 重建」一键桥接至 /imaging 三维影像工作台并直达「AI 自动分割」面板
      const handoffBtn = page.getByTestId('imaging-viewer-open-workbench-btn')
      await expect(handoffBtn).toBeVisible({ timeout: 10_000 })
      const handoffPromise = page.waitForResponse(
        resp => /\/api\/medical-spatial\/v1\/studies\/[^/]+\/research-handoff$/.test(new URL(resp.url()).pathname)
          && resp.request().method() === 'POST',
        { timeout: 90_000 },
      )
      await handoffBtn.click()
      const handoffResp = await handoffPromise
      const handoffRaw = await handoffResp.text()
      expect(handoffResp.status(), handoffRaw).toBe(200)
      expect(containsLocalFilesystemPath(handoffRaw)).toBe(false)
      expect(handoffRaw).not.toContain('lidc-idri')

      await expect(page).toHaveURL(/\/imaging/, { timeout: 20_000 })
      await expect(page.getByTestId('medical-spatial-native-workbench')).toBeVisible({ timeout: 30_000 })
      await expect(page.getByTestId('ms-open-ai-seg-btn')).toBeVisible({ timeout: 30_000 })
    } else {
      // 确认首帧显示后正常放行同诊已阅记录（待查看 -> 已查看待复核）
      await expect(reportRegion).toContainText('已查看待复核', { timeout: 20_000 })
    }

    expect(pageErrors).toEqual([])
  } finally {
    await server.close()
    if (tempImagingDir !== undefined) {
      await rm(tempImagingDir, { recursive: true, force: true })
    }
  }
})
