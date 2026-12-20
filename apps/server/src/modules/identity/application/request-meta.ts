export interface BoundHttpRequestMeta {
  readonly method: string
  readonly pathname: string
}

const requestMetaByHeaders = new WeakMap<Headers, BoundHttpRequestMeta>()

/**
 * 在 HTTP 入口中间件把当前请求的方法与路径绑定到 `Request.headers` 实例，
 * 使任何仅调用 `identity.resolveSessionContext(headers)` 的业务写路由都能强制执行
 * `X-ClinMesh-Practitioner-Role` 必填与封闭豁免清单守卫。
 */
export function bindHttpRequestMeta(headers: Headers, meta: BoundHttpRequestMeta): void {
  requestMetaByHeaders.set(headers, meta)
}

export function getBoundHttpRequestMeta(headers: Headers): BoundHttpRequestMeta | undefined {
  return requestMetaByHeaders.get(headers)
}
