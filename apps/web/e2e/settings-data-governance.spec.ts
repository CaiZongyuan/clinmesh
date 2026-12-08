import { join } from 'node:path'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { expect, test } from './fixtures.ts'

test('M6a: Settings Modules & Data Packs (topology guard, save + restart banner, SHA-256 verify, hot Apply & New Epoch) and Artifact Remotes (Local CRUD, push/discover/pull, Two-Zone public visibility guard)', async ({ page, webRoot }) => {
  const pageErrors: string[] = []
  const consoleErrors: string[] = []
  page.on('pageerror', error => pageErrors.push(error.message))
  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })

  const server = await startBrowserServer(webRoot, {
    extraEnabledModules: ['remote-distribution'],
  })

  try {
    // Register a controlled-deidentified / deidentified-real Case Pack in Data Catalog
    // so the Artifact Remotes Push workspace exercises the real Two-Zone Visibility Guard.
    server.runtime.dataGovernance.catalog.registerAsset({
      schemaVersion: 'clinmesh.asset.v1',
      id: 'restricted-deid-e2e',
      version: '1.0.0',
      category: 'simulation',
      packKind: 'case-pack',
      title: 'E2E 受控去标识化临床病例包',
      classification: 'controlled-deidentified',
      origin: 'deidentified-real',
      source: {
        publisher: 'Hospital IRB Research',
        sourceId: 'irb-e2e-001',
      },
      license: {
        id: 'LicenseRef-Internal-IRB-Only',
        redistribution: false,
      },
      deidentification: {
        attestedBy: 'Hospital Privacy Officer',
        attestedAt: '2026-12-01T00:00:00.000Z',
        method: 'Safe Harbor + date shifting',
        noDirectIdentifiers: true,
      },
      storage: {
        format: 'clinmesh.case-pack.v1',
        uri: 'pack://restricted-deid-e2e@1.0.0',
      },
      createdAt: '2026-12-01T00:00:00.000Z',
    })

    const privateRemoteRoot = join(server.runtime.dataGovernance.runtimeDataDir, 'e2e-local-remote-private')
    const publicRemoteRoot = join(server.runtime.dataGovernance.runtimeDataDir, 'e2e-local-remote-public')

    // 1. Sign in as administrator
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${server.origin}/settings`)
    await page.getByLabel('账户邮箱').fill('admin@demo.clinmesh.local')
    await page.getByLabel('账户密码').fill(server.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()

    await expect(page.getByRole('navigation', { name: '设置导航' })).toBeVisible()
    // Reset console errors collected during expected pre-login 401 check.
    consoleErrors.length = 0

    // 2. Navigate to Settings -> Modules & Data Packs (/settings/modules)
    await page.getByRole('link', { name: '模块与数据包' }).click()
    await expect(page).toHaveURL(`${server.origin}/settings/modules`)
    await expect(page.getByRole('heading', { level: 1, name: '模块与数据包' })).toBeVisible()
    await expect(page.getByTestId('module-switch-identity')).toBeVisible()

    // Core module `identity` is locked ON with "核心必选" badge
    await expect(page.getByTestId('module-switch-identity')).toHaveAttribute('aria-checked', 'true')
    await expect(page.getByTestId('module-switch-identity')).toBeDisabled()
    await expect(page.getByTestId('module-lock-badge-identity')).toContainText('核心必选')

    // Required domain module `billing` is locked ON with "标准运行域" badge while topology chips stay interactive
    await expect(page.getByTestId('module-switch-billing')).toHaveAttribute('aria-checked', 'true')
    await expect(page.getByTestId('module-switch-billing')).toBeDisabled()
    await expect(page.getByTestId('module-lock-badge-billing')).toContainText('标准运行域')
    const billingRow = page.getByTestId('module-row-billing')
    await billingRow.getByRole('button', { name: '高亮下游模块 inpatient' }).click()
    await expect(page.getByRole('button', { name: '清除拓扑高亮：inpatient' })).toBeVisible()

    // Toggle optional modules (`lakehouse` ON and `drg-cn` OFF), save to .data/runtime-assembly.json, and verify Restart Required banner
    const lakehouseSwitch = page.getByTestId('module-switch-lakehouse')
    const drgSwitch = page.getByTestId('module-switch-drg-cn')
    await expect(lakehouseSwitch).toHaveAttribute('aria-checked', 'false')
    await expect(drgSwitch).toHaveAttribute('aria-checked', 'true')
    await lakehouseSwitch.click()
    await drgSwitch.click()
    await expect(lakehouseSwitch).toHaveAttribute('aria-checked', 'true')
    await expect(drgSwitch).toHaveAttribute('aria-checked', 'false')

    await page.getByTestId('save-assembly-profile-btn').click()
    const restartBanner = page.getByTestId('pending-restart-banner')
    await expect(restartBanner).toBeVisible()
    await expect(restartBanner).toContainText('已保存，待重启生效')
    await expect(restartBanner).toContainText('+lakehouse')
    await expect(restartBanner).toContainText('-drg-cn')

    // Click Safe Restart -> manual mode shows `pnpm dev:server`
    const safeRestartBtn = page.getByTestId('safe-restart-server-btn')
    await expect(safeRestartBtn).toHaveAttribute('data-agent-confirm', /.+/)
    await safeRestartBtn.click()
    await expect(page.getByTestId('manual-restart-instructions')).toContainText('pnpm dev:server')

    // Data Packs: verify real hover guide cards open cleanly with data examples & status explanations
    const hospitalPackHelp = page.getByTestId('pack-kind-help-hospital-config-pack')
    await hospitalPackHelp.scrollIntoViewIfNeeded()
    await hospitalPackHelp.hover()
    await expect(page.getByText('医院配置包是什么？')).toBeVisible()
    await expect(page.getByText(/data\/hospital-packs\/cn-renhe-general\/pack\.json/)).toBeVisible()
    await page.mouse.move(0, 0)

    const unboundEnvHelp = page.getByTestId('pack-unbound-help-environment-bundle')
    await unboundEnvHelp.scrollIntoViewIfNeeded()
    await unboundEnvHelp.hover()
    await expect(page.getByText('「工作区未绑定」是什么意思？')).toBeVisible()
    await page.mouse.move(0, 0)

    // Data Packs: verify SHA-256 on cn-renhe-general@2026-12-01.r1
    const hospitalPackRow = page.getByTestId('pack-entry-cn-renhe-general-2026-12-01.r1')
    await hospitalPackRow.scrollIntoViewIfNeeded()
    await hospitalPackRow.getByRole('button', { name: '校验 cn-renhe-general@2026-12-01.r1' }).click()
    await expect(page.getByTestId('verify-result-cn-renhe-general-2026-12-01.r1')).toContainText('SHA-256 校验通过')

    // Apply & Start New Epoch hot without server restart
    await hospitalPackRow.getByRole('button', { name: '应用 cn-renhe-general@2026-12-01.r1 并开启新 Epoch' }).click()
    const epochDialog = page.getByRole('alertdialog')
    await expect(epochDialog).toBeVisible()
    await epochDialog.getByRole('button', { name: '确认应用并开启新 Epoch' }).click()
    await expect(page.getByTestId('pack-action-notice')).toContainText('epoch-2')

    // 3. Navigate to Settings -> Artifact Remotes (/settings/remotes)
    await page.getByRole('link', { name: '远端分发仓库' }).click()
    await expect(page).toHaveURL(`${server.origin}/settings/remotes`)
    await expect(page.getByRole('heading', { level: 1, name: '远端分发仓库' })).toBeVisible()

    // Create Local private remote
    await page.getByTestId('add-remote-btn').click()
    await page.getByLabel('仓库标识 (ID)').fill('local-e2e-private')
    await page.getByLabel('显示名称').fill('E2E 本地私有仓')
    await page.getByLabel('本地 / NAS 根目录 (rootDir)').fill(privateRemoteRoot)
    await page.getByTestId('save-remote-submit-btn').click()

    await expect(page.getByTestId('remote-row-local-e2e-private')).toBeVisible()

    // Test Connection on Local private remote
    await page.getByTestId('test-remote-local-e2e-private').click()
    await expect(page.getByTestId('remote-test-result-local-e2e-private')).toContainText('连接正常')

    // Push cn-renhe-general@2026-12-01.r1 to local-e2e-private
    const pushBtn = page.getByTestId('push-pack-submit-btn')
    await expect(pushBtn).toHaveAttribute('data-agent-confirm', /.+/)
    await expect(pushBtn).toBeEnabled()
    await pushBtn.click()
    await expect(page.getByTestId('remote-push-success-alert')).toContainText('cn-renhe-general@2026-12-01.r1')

    // Discover & Pull from local-e2e-private
    await page.getByTestId('discover-remote-versions-btn').click()
    await expect(page.getByTestId('discovered-pack-cn-renhe-general-2026-12-01.r1')).toBeVisible()
    await page.getByTestId('pull-pack-cn-renhe-general-2026-12-01.r1').click()
    await expect(page.getByTestId('remote-pull-success-alert')).toContainText('cn-renhe-general@2026-12-01.r1')

    // Create a Local public remote and verify Two-Zone Visibility Guard blocks controlled-deidentified pack
    await page.getByTestId('add-remote-btn').click()
    await page.getByLabel('仓库标识 (ID)').fill('local-e2e-public')
    await page.getByLabel('显示名称').fill('E2E 公开镜像仓')
    await page.getByRole('combobox', { name: '可见性策略' }).click()
    await page.getByRole('option', { name: '公开（public · 仅合成/公开资产）' }).click()
    await page.getByLabel('本地 / NAS 根目录 (rootDir)').fill(publicRemoteRoot)
    await page.getByTestId('save-remote-submit-btn').click()
    await expect(page.getByTestId('remote-row-local-e2e-public')).toBeVisible()

    // Select restricted-deid-e2e@1.0.0 + local-e2e-public in Push panel
    await page.getByRole('combobox', { name: '选择本地数据包' }).click()
    await page.getByRole('option', { name: 'restricted-deid-e2e@1.0.0 (case-pack)' }).click()
    await page.getByRole('combobox', { name: '选择目标远端仓库' }).click()
    await page.getByRole('option', { name: 'E2E 公开镜像仓 (local-e2e-public · public)' }).click()

    const guardAlert = page.getByTestId('remote-visibility-guard-alert')
    await expect(guardAlert).toBeVisible()
    await expect(guardAlert).toContainText('REMOTE_VISIBILITY_VIOLATION')
    await expect(guardAlert).toContainText('controlled-deidentified')
    await expect(page.getByTestId('push-pack-submit-btn')).toBeDisabled()

    // Zero horizontal overflow and zero runtime console/page errors
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    expect(overflow).toBeLessThanOrEqual(1)
    expect(pageErrors).toEqual([])
    expect(consoleErrors).toEqual([])
  } finally {
    await server.close()
  }
})
