import { describe, expect, it } from 'vitest'
import {
  PATIENT_DEV_PROXY_PATH_PATTERN,
  createWebDevProxy,
  resolveDevProxyTarget,
} from '../../vite.config.ts'

describe('web dev server proxy config', () => {
  it('unifies /api, /fhir and patient /p proxy target from one resolver', () => {
    expect(resolveDevProxyTarget({})).toBe('http://127.0.0.1:51868')
    expect(resolveDevProxyTarget({ CLINMESH_PORT: '52000' })).toBe('http://127.0.0.1:52000')
    expect(resolveDevProxyTarget({ CLINMESH_DEV_API_ORIGIN: 'http://127.0.0.1:53000/' })).toBe('http://127.0.0.1:53000')

    const proxy = createWebDevProxy('http://127.0.0.1:52000')
    expect(proxy).toEqual({
      '/api': {
        target: 'http://127.0.0.1:52000',
        ws: true,
      },
      '/fhir': 'http://127.0.0.1:52000',
      [PATIENT_DEV_PROXY_PATH_PATTERN]: 'http://127.0.0.1:52000',
    })
  })

  it('restricts /p proxy matching strictly to patient paths without hijacking /patients or /pharmacy', () => {
    const proxy = createWebDevProxy()
    expect(Object.keys(proxy)).not.toContain('/p')
    const matcher = new RegExp(PATIENT_DEV_PROXY_PATH_PATTERN)

    for (const patientPath of ['/p', '/p/', '/p/previsit', '/p/assets/index.js', '/p?token=abc']) {
      expect(matcher.test(patientPath), `should match ${patientPath}`).toBe(true)
    }
    for (const nonPatientPath of ['/patients', '/pharmacy', '/pathology', '/profile', '/plan', '/api/p']) {
      expect(matcher.test(nonPatientPath), `should NOT match ${nonPatientPath}`).toBe(false)
    }
  })
})
