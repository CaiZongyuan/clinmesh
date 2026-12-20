import { PRACTITIONER_ROLE_HEADER } from '@clinmesh/contracts/his'

export { PRACTITIONER_ROLE_HEADER }

export type PractitionerRoleExemptCategory =
  | 'health-check'
  | 'launch-exchange'
  | 'login'
  | 'logout'
  | 'session-read'
  | 'staff-activation'
  | 'static-assets'

export interface PractitionerRoleExemptEndpoint {
  readonly category: PractitionerRoleExemptCategory
  readonly description: string
  readonly id: string
  readonly matchKind: 'exact' | 'static-non-service-path'
  readonly methods: readonly string[]
  readonly path?: string | undefined
}

const WRITE_HTTP_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/**
 * 无需 `X-ClinMesh-Practitioner-Role` 请求头的端点封闭清单（唯一真相源）。
 * 除本清单内端点外，所有已登录人类 Cookie 写请求均必须携带有效执业岗位请求头，
 * 否则返回 400 `PRACTITIONER_ROLE_REQUIRED`。
 */
export const REQUEST_PRACTITIONER_ROLE_EXEMPT_ENDPOINTS: readonly PractitionerRoleExemptEndpoint[] = [
  {
    category: 'login',
    description: 'Better Auth 邮箱密码登录',
    id: 'auth.sign-in.email',
    matchKind: 'exact',
    methods: ['POST'],
    path: '/api/auth/sign-in/email',
  },
  {
    category: 'login',
    description: '公开注册禁用守卫（固定返回 403 PUBLIC_SIGN_UP_DISABLED）',
    id: 'auth.sign-up.email',
    matchKind: 'exact',
    methods: ['POST'],
    path: '/api/auth/sign-up/email',
  },
  {
    category: 'logout',
    description: 'Better Auth 会话登出',
    id: 'auth.sign-out',
    matchKind: 'exact',
    methods: ['POST'],
    path: '/api/auth/sign-out',
  },
  {
    category: 'session-read',
    description: '读取当前会话默认岗位与可用岗位清单',
    id: 'auth.context.read',
    matchKind: 'exact',
    methods: ['GET', 'HEAD'],
    path: '/api/auth/context',
  },
  {
    category: 'session-read',
    description: 'Better Auth 会话状态读取',
    id: 'auth.get-session',
    matchKind: 'exact',
    methods: ['GET', 'HEAD'],
    path: '/api/auth/get-session',
  },
  {
    category: 'health-check',
    description: '服务健康检查',
    id: 'system.health',
    matchKind: 'exact',
    methods: ['GET', 'HEAD'],
    path: '/api/health',
  },
  {
    category: 'launch-exchange',
    description: '诊间拉起上下文兑换',
    id: 'launch.context-exchange',
    matchKind: 'exact',
    methods: ['POST'],
    path: '/api/his/v1/launch/context-exchange',
  },
  {
    category: 'staff-activation',
    description: '职工一次性激活码核销与口令设置',
    id: 'auth.staff-activation.complete',
    matchKind: 'exact',
    methods: ['POST'],
    path: '/api/auth/staff-activation/complete',
  },
  {
    category: 'static-assets',
    description: '前端静态资源与页面入口（非 /api、/fhir、/metrics 路径）',
    id: 'web.static-assets',
    matchKind: 'static-non-service-path',
    methods: ['GET', 'HEAD'],
  },
] as const

function isServicePath(pathname: string): boolean {
  return (
    pathname === '/api'
    || pathname.startsWith('/api/')
    || pathname === '/fhir'
    || pathname.startsWith('/fhir/')
    || pathname === '/metrics'
    || pathname.startsWith('/metrics/')
  )
}

export function isWriteHttpMethod(method: string): boolean {
  return WRITE_HTTP_METHODS.has(method.toUpperCase())
}

export function isPractitionerRoleExemptEndpoint(method: string, pathname: string): boolean {
  const upperMethod = method.toUpperCase()
  for (const entry of REQUEST_PRACTITIONER_ROLE_EXEMPT_ENDPOINTS) {
    if (!entry.methods.includes(upperMethod)) continue
    if (entry.matchKind === 'exact' && entry.path === pathname) return true
    if (entry.matchKind === 'static-non-service-path' && !isServicePath(pathname)) return true
  }
  return false
}

export function requiresPractitionerRoleHeader(method: string, pathname: string): boolean {
  return isWriteHttpMethod(method) && !isPractitionerRoleExemptEndpoint(method, pathname)
}

export function extractRequestPractitionerRoleId(headers: Headers): string | undefined {
  const raw = headers.get(PRACTITIONER_ROLE_HEADER)
  if (raw === null) return undefined
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : undefined
}
