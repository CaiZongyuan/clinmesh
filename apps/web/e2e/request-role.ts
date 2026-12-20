import { PRACTITIONER_ROLE_HEADER, sessionContextSchema } from '@clinmesh/contracts/his'
import type { Page } from '@playwright/test'
import { PAGE_PRACTITIONER_ROLE_WINDOW_NAME_PREFIX } from '../src/shell/page-practitioner-role.ts'

/** 读取当前 Playwright 会话默认的 PractitionerRole ID 并返回请求头（不受残留 window.name 影响）。 */
export async function currentRoleHeader(
  page: Pick<Page, 'request'>,
  origin: string,
  explicitRoleId?: string,
): Promise<Record<string, string>> {
  if (explicitRoleId !== undefined && explicitRoleId.length > 0) {
    return { [PRACTITIONER_ROLE_HEADER]: explicitRoleId }
  }
  const response = await page.request.get(`${origin}/api/auth/context`)
  if (!response.ok()) return {}
  const parsed = sessionContextSchema.safeParse(await response.json())
  const roleId = parsed.success ? parsed.data.actor.practitionerRoleId : undefined
  return roleId !== undefined && roleId.length > 0
    ? { [PRACTITIONER_ROLE_HEADER]: roleId }
    : {}
}

/** 读取当前 Playwright 页面通过 UI 切岗写入 `window.name` 的页面级 PractitionerRole 请求头。 */
export async function pageRoleHeader(
  page: Pick<Page, 'evaluate' | 'request'>,
  origin: string,
): Promise<Record<string, string>> {
  const windowName = await page.evaluate(() => window.name)
  if (
    typeof windowName === 'string'
    && windowName.startsWith(PAGE_PRACTITIONER_ROLE_WINDOW_NAME_PREFIX)
  ) {
    const pageRoleId = windowName.slice(PAGE_PRACTITIONER_ROLE_WINDOW_NAME_PREFIX.length).trim()
    if (pageRoleId.length > 0) {
      return { [PRACTITIONER_ROLE_HEADER]: pageRoleId }
    }
  }
  return currentRoleHeader(page, origin)
}
