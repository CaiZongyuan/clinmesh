import { expect, type Locator, type Page } from '@playwright/test'

export async function openWorkspaceTab(page: Page, name: string) {
  const tablist = page.getByRole('tablist', { name: /^(工作分区|Work sections)$/ })
  const tab = tablist.getByRole('tab', { name, exact: true, includeHidden: true })
  await expect(tab).toHaveCount(1)
  // 待办数加载后页签变宽，可见的页签可能随后才收进「更多」，包括刚确认可见之后；连同点击一起重试。
  await expect(async () => {
    const more = page.getByRole('button', { name: /^(更多|More)$/, exact: true })
    if (await tab.isVisible()) await tab.click({ timeout: 1000 })
    else if (await more.isVisible()) {
      await more.click({ timeout: 1000 })
      await page.getByRole('menuitem').filter({ has: page.getByText(name, { exact: true }) }).click({ timeout: 1000 })
    }
    await expect(tab).toHaveAttribute('aria-selected', 'true', { timeout: 1000 })
  }).toPass()
}

export function investigationCategoryTab(page: Page, name: string | RegExp = /^检验(?:\s+\d+)?$/, options?: { exact?: boolean }): Locator {
  return page.getByRole('tablist', { name: '检查分类' }).getByRole('tab', { name, ...options })
}

export function investigationLaboratoryPanel(page: Page): Locator {
  return page.getByRole('tabpanel', { name: '检验', exact: true }).first().getByRole('tabpanel', { name: /^检验(?:\s+\d+)?$/ })
}

export async function openFloatingConsultation(page: Page): Promise<Locator> {
  const region = page.getByRole('region', { name: '问诊记录', exact: true })
  if (!(await region.isVisible())) {
    const expandButton = page.getByRole('button', { name: '展开问诊记录', exact: true })
    await expect(expandButton).toBeVisible()
    await expandButton.click()
  }
  await expect(region).toBeVisible()
  return region
}

export async function collapseFloatingConsultation(page: Page): Promise<void> {
  const collapseButton = page.getByRole('button', { name: '收起问诊悬浮窗', exact: true })
  if (await collapseButton.isVisible()) {
    await collapseButton.click()
  }
  await expect(page.getByRole('button', { name: '展开问诊记录', exact: true })).toBeVisible()
}
