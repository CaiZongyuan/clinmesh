import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { diseasePackTrustedPublishersResponseSchema } from '@clinmesh/contracts/disease-pack'
import { apiErrorSchema } from '@clinmesh/contracts/his'
import { getHisOperation, listHisOperations } from '@clinmesh/contracts/his-operations'
import { readServerConfig } from '../src/config.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'

const path = '/api/his/v1/admin/disease-packs/trusted-publishers'

describe('受信发布者只读查询', () => {
  it('部署配置进入真实管理员 HTTP 查询，拒绝普通岗位与未登录，发现面只读且输出最小', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'clinmesh-trusted-http-'))
    const configFile = join(directory, 'deployment-keys.json')
    const keys = generateKeyPairSync('ed25519')
    writeFileSync(configFile, JSON.stringify([{ publisher: 'synthetic', keyId: 'rotation-1', algorithm: 'Ed25519', publicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString() }]))
    const environment = {
      CLINMESH_DATABASE_PATH: join(directory, 'main.sqlite'), CLINMESH_AUTH_SECRET: randomUUID(), CLINMESH_CURSOR_SECRET: randomUUID(),
      CLINMESH_DISEASE_PACK_TRUSTED_PUBLISHERS_FILE: configFile, CLINMESH_DEMO_PASSWORD: 'Synthetic-Password-Aa1!',
    }
    const config = readServerConfig(environment, directory)
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost', authSecret: config.authSecret, cursorSecret: config.cursorSecret, databasePath: config.databasePath,
      diseasePackTrustStore: config.diseasePackTrustStore, demoPassword: 'Synthetic-Password-Aa1!', migrationMode: 'apply', trustedOrigins: ['http://localhost'],
      skipStartupExamVerification: true, chatCompletionsProvider: { completeJson: async () => { throw new Error('禁止模型调用') } },
    })
    try {
      const login = async (email: string) => {
        const response = await runtime.app.request('/api/auth/sign-in/email', {
          method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost' },
          body: JSON.stringify({ email, password: 'Synthetic-Password-Aa1!' }),
        })
        expect(response.status).toBe(200)
        return response.headers.get('set-cookie')!.split(';')[0]!
      }
      const admin = await login('admin@demo.clinmesh.local')
      const doctor = await login('doctor@demo.clinmesh.local')
      const response = await runtime.app.request(path, { headers: { cookie: admin } })
      expect(response.status).toBe(200)
      const body = diseasePackTrustedPublishersResponseSchema.parse(await response.json())
      expect(body.publishers).toEqual([{ algorithm: 'Ed25519', publisher: 'synthetic', keyId: 'rotation-1', publicKeyFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) }])
      expect(JSON.stringify(body)).not.toContain(configFile)
      expect(JSON.stringify(body)).not.toContain('BEGIN')
      const forbidden = await runtime.app.request(path, { headers: { cookie: doctor } })
      expect(forbidden.status).toBe(403)
      expect(apiErrorSchema.parse(await forbidden.json()).error.code).toBe('ROLE_NOT_ALLOWED')
      expect((await runtime.app.request(path)).status).toBe(401)
      const op = getHisOperation('admin.disease-packs.trusted-publishers.list')
      expect(op).toMatchObject({ mode: 'query', risk: 'read', roles: ['administrator'], ownerModule: 'clinical-evidence', skill: 'clinmesh-administrator', http: { method: 'GET', path } })
      expect(op.input.parse({})).toEqual({})
      expect(listHisOperations().filter(op => op.id.includes('trusted-publishers')).map(op => op.mode)).toEqual(['query'])
      expect((await runtime.app.request(path, { method: 'POST', headers: { cookie: admin, origin: 'http://localhost' }, body: '{}' })).status).toBe(404)
    } finally {
      await runtime.close()
      rmSync(directory, { recursive: true, force: true })
    }
  }, 60_000)
})
