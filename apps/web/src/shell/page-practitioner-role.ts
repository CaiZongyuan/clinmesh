import { PRACTITIONER_ROLE_HEADER } from '@clinmesh/contracts/his'
import type { RouterHistory } from '@tanstack/react-router'
import { registerSignOutCleanup } from './sign-out-cleanup.ts'

/** 当前浏览器标签页的岗位持久化前缀；使用 window.name 保证跨标签页隔离、刷新保留且不占用 sessionStorage。 */
export const PAGE_PRACTITIONER_ROLE_WINDOW_NAME_PREFIX = 'clinmesh.page-practitioner-role:v1:'

const CLIENT_PRACTITIONER_ROLE_OMIT_PATHS = new Set<string>([
  '/api/auth/sign-in/email',
  '/api/auth/sign-up/email',
  '/api/auth/sign-out',
  '/api/auth/staff-activation/complete',
  '/api/health',
])

let memoryPractitionerRoleId: string | null = null
let persistedToWindowName = false

function normalizeRoleId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/** 读取当前页面级生效的 PractitionerRole ID（不跨标签页共享）。 */
export function getPagePractitionerRole(): string | null {
  if (typeof window !== 'undefined') {
    try {
      const name = window.name
      if (typeof name === 'string' && name.startsWith(PAGE_PRACTITIONER_ROLE_WINDOW_NAME_PREFIX)) {
        const stored = normalizeRoleId(name.slice(PAGE_PRACTITIONER_ROLE_WINDOW_NAME_PREFIX.length))
        memoryPractitionerRoleId = stored
        persistedToWindowName = stored !== null
        return stored
      }
      if (name === '' && persistedToWindowName) {
        memoryPractitionerRoleId = null
        persistedToWindowName = false
        return null
      }
      if (name === '' && memoryPractitionerRoleId === null) {
        return null
      }
    } catch {
      return memoryPractitionerRoleId
    }
  }
  return memoryPractitionerRoleId
}

/** 写入当前页面级生效的 PractitionerRole ID，仅影响本标签页。 */
export function setPagePractitionerRole(practitionerRoleId: string | null | undefined): void {
  const normalized = normalizeRoleId(practitionerRoleId)
  memoryPractitionerRoleId = normalized
  if (typeof window === 'undefined') {
    persistedToWindowName = false
    return
  }
  try {
    const currentName = window.name
    const ownsWindowName = currentName === '' || currentName.startsWith(PAGE_PRACTITIONER_ROLE_WINDOW_NAME_PREFIX)
    if (!ownsWindowName) {
      // 外部宿主预置了具名 iframe/window.name 时不覆盖宿主属性，保留当前文档内存降级状态。
      persistedToWindowName = false
      return
    }
    window.name = normalized === null
      ? ''
      : `${PAGE_PRACTITIONER_ROLE_WINDOW_NAME_PREFIX}${normalized}`
    persistedToWindowName = normalized !== null
  } catch {
    // 浏览器窗口属性受限时保留内存降级状态
    persistedToWindowName = false
  }
}

/** 清空当前标签页的页面级岗位状态（登录切换账号与退出登录时调用）。 */
export function clearPagePractitionerRole(): void {
  setPagePractitionerRole(null)
}

/** 判断该请求路径是否需要附带 X-ClinMesh-Practitioner-Role 请求头。 */
export function shouldAttachPractitionerRoleHeader(path: string): boolean {
  const pathname = path.split('?', 1)[0] ?? path
  if (CLIENT_PRACTITIONER_ROLE_OMIT_PATHS.has(pathname)) return false
  if (pathname.startsWith('/api/his/v1/launch/')) return false
  return true
}

/** 生成请求级岗位头；显式覆盖值优先于当前页面级岗位。 */
export function buildPractitionerRoleHeader(
  practitionerRoleId?: string | null,
): Record<string, string> {
  const resolved = normalizeRoleId(practitionerRoleId) ?? getPagePractitionerRole()
  return resolved === null ? {} : { [PRACTITIONER_ROLE_HEADER]: resolved }
}

/**
 * 消费临床 SSO 拉起落地页 URL 中的 `practitionerRoleId` 参数：
 * 初始化本页岗位状态并立即从地址栏剥离 `practitionerRoleId`，保留其余业务参数（如 caseId / encounterId / patientId）。
 */
export function consumeLaunchPractitionerRole(history?: RouterHistory): string | null {
  const source = history !== undefined
    ? {
        pathname: history.location.pathname,
        search: history.location.search,
        hash: history.location.hash,
      }
    : typeof window !== 'undefined'
      ? {
          pathname: window.location.pathname,
          search: window.location.search,
          hash: window.location.hash,
        }
      : null
  if (source === null || source.search.length === 0) return null

  const params = new URLSearchParams(source.search)
  if (!params.has('practitionerRoleId')) return null

  const practitionerRoleId = normalizeRoleId(params.get('practitionerRoleId'))
  if (practitionerRoleId !== null) {
    setPagePractitionerRole(practitionerRoleId)
  }

  params.delete('practitionerRoleId')
  const nextQuery = params.toString()
  const nextUrl = `${source.pathname}${nextQuery.length > 0 ? `?${nextQuery}` : ''}${source.hash}`
  if (history !== undefined) {
    history.replace(nextUrl)
  } else if (typeof window !== 'undefined') {
    try {
      window.history.replaceState(window.history.state, '', nextUrl)
    } catch {
      // 受限沙箱内嵌帧禁止修改历史记录时保留已初始化的本页岗位状态
    }
  }
  return practitionerRoleId
}

registerSignOutCleanup(clearPagePractitionerRole, { priority: 'before' })
