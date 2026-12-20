// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { reportSectionError } from './section-error.ts'

it('普通异常只保留构建指纹与同源代码位置，不回显消息、患者路由和组件名', async () => {
  const fetch = vi.fn().mockResolvedValue(new Response())
  const origin = window.location.origin
  const entry = document.createElement('script')
  entry.type = 'module'
  entry.src = '/assets/main-BXOigbis.js'
  document.head.append(entry)
  vi.stubGlobal('fetch', fetch)
  vi.stubGlobal('location', { origin, pathname: '/patients/secret', search: '?patient=secret' })
  const error = new Error('患者信息 secret')
  error.name = 'secret'
  error.stack = 'secret\n    at secret (' + origin + '/assets/main-BXOigbis.js:3:19)'
  try {
    await reportSectionError(error, [
      '    at secret (' + origin + '/assets/settings-workspace-CGDojjOI.js:42:8)',
      '    at secret (https://example.org/assets/main-BXOigbis.js:2:8)',
      '    at secret (' + origin + '/patients/secret:3:8)',
    ].join('\n'))
    expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual({
      type: 'UnknownError', message: 'Render error', route: 'unknown', build: 'BXOigbis',
      componentStack: [{ chunk: 'CGDojjOI', line: 42, column: 8 }],
      stack: [{ chunk: 'BXOigbis', line: 3, column: 19 }],
    })
  } finally {
    entry.remove()
    vi.unstubAllGlobals()
  }
})

it('开发者页面只按未知路由上报', async () => {
  const fetch = vi.fn().mockResolvedValue(new Response())
  vi.stubGlobal('fetch', fetch)
  try {
    for (const page of ['components', 'reflections', 'canvas', 'open-artifact']) {
      vi.stubGlobal('location', { origin: window.location.origin, pathname: '/settings/developer/' + page })
      await reportSectionError(new Error())
      expect(JSON.parse(fetch.mock.lastCall![1].body).route).toBe('unknown')
    }
  } finally {
    vi.unstubAllGlobals()
  }
})
