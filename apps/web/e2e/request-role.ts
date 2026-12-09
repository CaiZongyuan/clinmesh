import { PRACTITIONER_ROLE_HEADER, sessionContextSchema } from '@clinmesh/contracts/his'
import type { Page } from '@playwright/test'

/** 读取当前 Playwright 页面会话对应的默认 PractitionerRole ID 并返回请求头。 */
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
