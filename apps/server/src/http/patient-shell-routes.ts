import { extname } from 'node:path'
import { serveStatic } from '@hono/node-server/serve-static'
import type { Context, Hono } from 'hono'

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
