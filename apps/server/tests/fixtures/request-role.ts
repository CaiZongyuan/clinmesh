import { PRACTITIONER_ROLE_HEADER, sessionContextSchema } from '@clinmesh/contracts/his'
import {
  isPractitionerRoleExemptEndpoint,
  isWriteHttpMethod,
} from '../../src/modules/identity/index.ts'
import {
  createClinMeshRuntime,
  type ClinMeshFullRuntime,
  type ClinMeshSliceRuntime,
  type CreateClinMeshRuntimeOptions,
  type CreateClinMeshSliceRuntimeOptions,
} from '../../src/runtime.ts'

export interface RequestCapableApp {
  request(
    input: RequestInfo | URL,
    requestInit?: RequestInit,
    Env?: unknown,
    executionCtx?: unknown,
  ): Response | Promise<Response>
}

const cookieRoleIds = new Map<string, string>()

/** 记录测试会话 Cookie 当前使用的 PractitionerRole ID。 */
export function setCookiePractitionerRole(cookie: string, practitionerRoleId: string): void {
  const normalizedCookie = cookie.trim()
  const normalizedRole = practitionerRoleId.trim()
  if (normalizedCookie.length > 0 && normalizedRole.length > 0) {
    cookieRoleIds.set(normalizedCookie, normalizedRole)
  }
}

/** 读取测试会话 Cookie 对应的 PractitionerRole ID。 */
export function getCookiePractitionerRole(cookie: string): string | undefined {
  return cookieRoleIds.get(cookie.trim())
}

/** 生成测试写请求所需的 X-ClinMesh-Practitioner-Role 请求头。 */
export function practitionerRoleHeader(
  cookie: string | undefined,
  explicitRoleId?: string | undefined,
): Record<string, string> {
  const roleId = explicitRoleId ?? (cookie === undefined ? undefined : cookieRoleIds.get(cookie.trim()))
  return roleId === undefined || roleId.length === 0
    ? {}
    : { [PRACTITIONER_ROLE_HEADER]: roleId }
}

/**
 * 通过真实 GET /api/auth/context 读取已登录会话的默认 PractitionerRole ID 并缓存，
 * 供测试夹具在写请求上显式携带 X-ClinMesh-Practitioner-Role。
 */
export async function rememberCookiePractitionerRole(
  runtime: { readonly app: Pick<RequestCapableApp, 'request'> },
  cookie: string,
): Promise<string | undefined> {
  const normalizedCookie = cookie.trim()
  if (normalizedCookie.length === 0) return undefined
  const response = await runtime.app.request('/api/auth/context', {
    headers: { cookie: normalizedCookie },
  })
  if (!response.ok) return undefined
  const parsed = sessionContextSchema.safeParse(await response.json())
  const roleId = parsed.success ? parsed.data.actor.practitionerRoleId : undefined
  if (roleId !== undefined && roleId.length > 0) {
    cookieRoleIds.set(normalizedCookie, roleId)
    return roleId
  }
  return undefined
}

function extractRequestMethodAndPathname(
  input: RequestInfo | URL,
  requestInit?: RequestInit,
): { readonly method: string; readonly pathname: string } {
  const method = (requestInit?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
  const rawUrl = input instanceof Request
    ? input.url
    : input instanceof URL
      ? input.toString()
      : input
  const pathname = new URL(rawUrl, 'http://localhost').pathname
  return { method, pathname }
}

function mergeInputHeaders(
  input: RequestInfo | URL,
  requestInit?: RequestInit,
): Headers {
  const headers = new Headers(input instanceof Request ? input.headers : undefined)
  if (requestInit?.headers !== undefined) {
    const overrides = new Headers(requestInit.headers)
    overrides.forEach((value, key) => {
      headers.set(key, value)
    })
  }
  return headers
}

/**
 * 包装测试用 Hono `app.request`（不修改 `app.fetch`，也不放宽服务端校验）：
 * 模拟浏览器客户端在收到登录 Cookie 后通过真实 `GET /api/auth/context` 获取岗位，
 * 并在未显式设置 `X-ClinMesh-Practitioner-Role` 的非豁免 Cookie 写请求上附带真实请求头。
 *
 * 身份、角色、CSRF、Origin 与请求级岗位契约测试必须直接调用原始 `createClinMeshRuntime`，
 * 不使用本包装。
 */
export function withTestPractitionerRoleClient<T extends { readonly app: RequestCapableApp }>(
  runtime: T,
): T {
  const originalRequest = runtime.app.request.bind(runtime.app)
  const rawApp: Pick<RequestCapableApp, 'request'> = { request: originalRequest }
  const wrappedRequest: RequestCapableApp['request'] = async (
    input,
    requestInit,
    Env,
    executionCtx,
  ) => {
    const { method, pathname } = extractRequestMethodAndPathname(input, requestInit)
    const headers = mergeInputHeaders(input, requestInit)
    const cookie = headers.get('cookie')?.trim() ?? ''

    if (method === 'POST' && pathname === '/api/auth/sign-in/email') {
      const response = await originalRequest(input, requestInit, Env, executionCtx)
      if (response.status === 200) {
        const signedInCookie = response.headers.get('set-cookie')?.split(';', 1)[0]?.trim() ?? ''
        if (signedInCookie.length > 0) {
          await rememberCookiePractitionerRole({ app: rawApp }, signedInCookie)
        }
      }
      return response
    }

    if (method === 'POST' && pathname === '/api/auth/sign-out') {
      const response = await originalRequest(input, requestInit, Env, executionCtx)
      if (response.status === 200 && cookie.length > 0) {
        cookieRoleIds.delete(cookie)
      }
      return response
    }

    let nextInput = input
    let nextInit = requestInit
    if (
      isWriteHttpMethod(method)
      && !isPractitionerRoleExemptEndpoint(method, pathname)
      && cookie.length > 0
      && !headers.has('authorization')
      && !headers.has(PRACTITIONER_ROLE_HEADER)
    ) {
      let roleId = cookieRoleIds.get(cookie)
      if (roleId === undefined) {
        roleId = await rememberCookiePractitionerRole({ app: rawApp }, cookie)
      }
      if (roleId !== undefined) {
        headers.set(PRACTITIONER_ROLE_HEADER, roleId)
        if (input instanceof Request) {
          nextInput = new Request(input, { ...requestInit, headers })
          nextInit = undefined
        } else {
          nextInit = { ...requestInit, headers }
        }
      }
    }

    const response = await originalRequest(nextInput, nextInit, Env, executionCtx)
    if (method === 'POST' && pathname === '/api/auth/role' && response.status === 200 && cookie.length > 0) {
      try {
        const parsed = sessionContextSchema.safeParse(await response.clone().json())
        if (parsed.success && parsed.data.actor.practitionerRoleId !== undefined) {
          setCookiePractitionerRole(cookie, parsed.data.actor.practitionerRoleId)
        }
      } catch {
        // 响应非 JSON 时保持现有缓存
      }
    }
    return response
  }

  Object.defineProperty(runtime.app, 'request', {
    configurable: true,
    value: wrappedRequest,
    writable: true,
  })
  return runtime
}

/** 创建带测试端角色请求头包装的完整或切面运行时，保持与 createClinMeshRuntime 相同的重载类型。 */
export function createClinMeshRuntimeWithTestRoleClient(
  options: CreateClinMeshSliceRuntimeOptions,
): Promise<ClinMeshSliceRuntime>
export function createClinMeshRuntimeWithTestRoleClient(
  options: CreateClinMeshRuntimeOptions,
): Promise<ClinMeshFullRuntime>
export async function createClinMeshRuntimeWithTestRoleClient(
  options: CreateClinMeshRuntimeOptions | CreateClinMeshSliceRuntimeOptions,
): Promise<ClinMeshFullRuntime | ClinMeshSliceRuntime> {
  if ('sliceAssembly' in options && options.sliceAssembly !== undefined) {
    return withTestPractitionerRoleClient(await createClinMeshRuntime(options))
  }
  return withTestPractitionerRoleClient(await createClinMeshRuntime(options))
}
