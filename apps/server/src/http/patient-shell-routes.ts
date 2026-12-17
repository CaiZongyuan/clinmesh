import { extname } from 'node:path'
import { serveStatic } from '@hono/node-server/serve-static'
import type { Context, Hono } from 'hono'
import { applyWidgetRuntimeSecurityHeaders } from './http-helpers.ts'

export const PATIENT_H5_CSP = [
  "default-src 'self'",
  "img-src 'self' data: blob:",
  "style-src 'self'",
  "script-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "form-action 'none'",
].join('; ')

export function mountPatientAssets(app: Hono, root?: string): void {
  const assets = root === undefined ? undefined : serveStatic({ root, rewriteRequestPath: path => path.slice(2) })
  const entryPage = root === undefined ? undefined : serveStatic({ root, path: 'index.html' })
  const handler = async (context: Context) => {
    context.header('Cache-Control', 'no-store')
    context.header('Referrer-Policy', 'no-referrer')
    context.header('X-Content-Type-Options', 'nosniff')
    context.header('Content-Security-Policy', PATIENT_H5_CSP)
    if (assets === undefined || entryPage === undefined || !['GET', 'HEAD'].includes(context.req.method)) {
      return context.notFound()
    }
    const path = context.req.path
    const serve = path.startsWith('/p/assets/') || extname(path) !== '' ? assets : entryPage
    return (await serve(context, async () => {})) ?? context.notFound()
  }
  app.all('/p', handler)
  app.all('/p/*', handler)
}

function isServicePath(path: string): boolean {
  return /^\/(?:api|fhir|p)(?:\/|$)/.test(path)
}

export function mountWebAssets(app: Hono, root?: string): void {
  if (root === undefined) return
  app.use('/assets/*', async (context, next) => {
    await next()
    if (context.req.method === 'GET' || context.req.method === 'HEAD') {
      context.header('Access-Control-Allow-Origin', '*')
    }
  })
  app.use('/widget-runtime/*', async (context, next) => {
    await next()
    if (context.req.method === 'GET' || context.req.method === 'HEAD') {
      applyWidgetRuntimeSecurityHeaders(context)
    }
  })
  app.use('*', async (context, next) => {
    await next()
    const path = context.req.path
    if (
      (context.req.method === 'GET' || context.req.method === 'HEAD')
      && !isServicePath(path)
      && (path === '/' || path === '/index.html' || extname(path) === '')
      && context.res.headers.get('content-type')?.includes('text/html')
      && !context.res.headers.has('Cache-Control')
    ) {
      context.header('Cache-Control', 'no-cache')
    }
  })
  app.use('*', serveStatic({ root, precompressed: true }))
  const serveEntryPoint = serveStatic({ root, path: 'index.html' })
  app.get('*', async (context, next) => {
    if (isServicePath(context.req.path) || extname(context.req.path) !== '') return context.notFound()
    return (await serveEntryPoint(context, next)) ?? context.notFound()
  })
}
