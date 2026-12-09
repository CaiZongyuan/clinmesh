import { PRACTITIONER_ROLE_HEADER, sessionContextSchema } from '@clinmesh/contracts/his'
import type { Page } from '@playwright/test'
import { PAGE_PRACTITIONER_ROLE_WINDOW_NAME_PREFIX } from '../src/shell/page-practitioner-role.ts'

/** 读取当前 Playwright 页面级（优先 window.name）或会话默认的 PractitionerRole ID 并返回请求头。 */
export async function currentRoleHeader(
  page: Pick<Page, 'request'> & Partial<Pick<Page, 'evaluate'>>,
  origin: string,
  explicitRoleId?: string,
): Promise<Record<string, string>> {
  if (explicitRoleId !== undefined && explicitRoleId.length > 0) {
    return { [PRACTITIONER_ROLE_HEADER]: explicitRoleId }
  }
  if (typeof page.evaluate === 'function') {
    try {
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
    } catch {
      // about:blank 或无文档上下文时回退到服务端会话默认岗位
    }
  }
  const response = await page.request.get(`${origin}/api/auth/context`)
  if (!response.ok()) return {}
  const parsed = sessionContextSchema.safeParse(await response.json())
  const roleId = parsed.success ? parsed.data.actor.practitionerRoleId : undefined
  return roleId !== undefined && roleId.length > 0
    ? { [PRACTITIONER_ROLE_HEADER]: roleId }
    : {}
}
