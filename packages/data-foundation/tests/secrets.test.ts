import { mkdtempSync, rmSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspect } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { RemoteCredentialStore, redactCredential } from '../src/secrets.ts'

const tempDirs: string[] = []

function makeTempCredFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'clinmesh-secrets-test-'))
  tempDirs.push(dir)
  return join(dir, 'remote-credentials.json')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('RemoteCredentialStore', () => {
  it('applies precedence: per-remote env > global env > local credential file', async () => {
    const filePath = makeTempCredFile()

    // 1. Seed local file credentials
    const writer = new RemoteCredentialStore({ filePath, env: {} })
    await writer.set('team-r2', {
      kind: 's3',
      accessKeyId: 'FILE_AK_1234',
      secretAccessKey: 'FILE_SK_SECRET_9999',
    })
    await writer.set('org-hf', {
      kind: 'huggingface',
      token: 'hf_file_token_1111',
    })

    // Reopen fresh instance without env -> reads persisted local file
    const fileReader = new RemoteCredentialStore({ filePath, env: {} })
    expect(await fileReader.getS3('team-r2')).toEqual({
      kind: 's3',
      accessKeyId: 'FILE_AK_1234',
      secretAccessKey: 'FILE_SK_SECRET_9999',
    })
    expect(await fileReader.getHuggingFace('org-hf')).toEqual({
      kind: 'huggingface',
      token: 'hf_file_token_1111',
    })
    expect(await fileReader.listStoredRemoteIds()).toEqual(['org-hf', 'team-r2'])

    // 2. Global env overrides local file
    const globalEnvStore = new RemoteCredentialStore({
      filePath,
      env: {
        CLINMESH_S3_ACCESS_KEY_ID: 'GLOBAL_AK_5678',
        CLINMESH_S3_SECRET_ACCESS_KEY: 'GLOBAL_SK_5678',
        HF_TOKEN: 'hf_global_token_2222',
      },
    })
    expect((await globalEnvStore.getS3('team-r2'))?.accessKeyId).toBe('GLOBAL_AK_5678')
    expect((await globalEnvStore.get('team-r2'))?.kind).toBe('s3')
    expect((await globalEnvStore.getHuggingFace('org-hf'))?.token).toBe('hf_global_token_2222')
    expect((await globalEnvStore.get('org-hf'))?.kind).toBe('huggingface')

    // 3. Per-remote env overrides BOTH global env and local file
    const perRemoteStore = new RemoteCredentialStore({
      filePath,
      env: {
        CLINMESH_S3_ACCESS_KEY_ID: 'GLOBAL_AK_5678',
        CLINMESH_S3_SECRET_ACCESS_KEY: 'GLOBAL_SK_5678',
        CLINMESH_REMOTE_TEAM_R2_ACCESS_KEY_ID: 'PER_REMOTE_AK_9999',
        CLINMESH_REMOTE_TEAM_R2_SECRET_ACCESS_KEY: 'PER_REMOTE_SK_9999',
        CLINMESH_REMOTE_TEAM_R2_SESSION_TOKEN: 'PER_REMOTE_STOKEN',
        HF_TOKEN: 'hf_global_token_2222',
        CLINMESH_REMOTE_ORG_HF_TOKEN: 'hf_per_remote_token_3333',
      },
    })
    expect(await perRemoteStore.getS3('team-r2')).toEqual({
      kind: 's3',
      accessKeyId: 'PER_REMOTE_AK_9999',
      secretAccessKey: 'PER_REMOTE_SK_9999',
      sessionToken: 'PER_REMOTE_STOKEN',
    })
    expect(await perRemoteStore.getHuggingFace('org-hf')).toEqual({
      kind: 'huggingface',
      token: 'hf_per_remote_token_3333',
    })

    // Delete works cleanly
    expect(await fileReader.delete('team-r2')).toBe(true)
    expect(await fileReader.delete('team-r2')).toBe(false)
    expect(await fileReader.has('team-r2', 's3')).toBe(false)
  })

  it('never leaks raw secrets in toJSON, util.inspect, redactCredential, or error messages', async () => {
    const filePath = makeTempCredFile()
    const rawSecret = 'SUPER_SECRET_KEY_VALUE_DO_NOT_LEAK_8888'
    const rawToken = 'hf_ULTRA_SECRET_TOKEN_DO_NOT_LEAK_7777'

    const store = new RemoteCredentialStore({
      filePath,
      env: {
        HF_TOKEN: rawToken,
        CLINMESH_S3_ACCESS_KEY_ID: 'AKIA_VISIBLE_9012',
        CLINMESH_S3_SECRET_ACCESS_KEY: rawSecret,
      },
    })

    await store.set('s3-prod', {
      kind: 's3',
      accessKeyId: 'AKIA_VISIBLE_9012',
      secretAccessKey: rawSecret,
    })

    const jsonOutput = JSON.stringify(store)
    expect(jsonOutput).not.toContain(rawSecret)
    expect(jsonOutput).not.toContain(rawToken)
    expect(jsonOutput).toContain('"redacted":true')

    const inspectOutput = inspect(store)
    expect(inspectOutput).not.toContain(rawSecret)
    expect(inspectOutput).not.toContain(rawToken)
    expect(inspectOutput).toContain('[REDACTED]')

    const redactedS3 = redactCredential({
      kind: 's3',
      accessKeyId: 'AKIA_VISIBLE_9012',
      secretAccessKey: rawSecret,
    })
    expect(JSON.stringify(redactedS3)).not.toContain(rawSecret)
    expect(redactedS3).toEqual({
      kind: 's3',
      accessKeyPreview: '****9012',
      hasSecretAccessKey: true,
      hasSessionToken: false,
    })

    const redactedHf = redactCredential({ kind: 'huggingface', token: rawToken })
    expect(JSON.stringify(redactedHf)).not.toContain(rawToken)
    expect(redactedHf).toEqual({
      kind: 'huggingface',
      tokenPreview: '****7777',
    })

    // Validation errors never echo secret strings
    let validationErr: unknown
    try {
      await store.set('bad-remote', {
        kind: 's3',
        accessKeyId: '',
        secretAccessKey: rawSecret,
      })
    } catch (err: unknown) {
      validationErr = err
    }
    expect(validationErr).toBeInstanceOf(Error)
    expect((validationErr as Error).message).toContain('INVALID_REMOTE_CREDENTIAL')
    expect((validationErr as Error).message).not.toContain(rawSecret)

    // Corrupt JSON file error does not dump raw file contents
    await writeFile(filePath, `{corrupt ${rawSecret}`, 'utf8')
    let corruptErr: unknown
    try {
      await store.listStoredRemoteIds()
    } catch (err: unknown) {
      corruptErr = err
    }
    expect(corruptErr).toBeInstanceOf(Error)
    expect((corruptErr as Error).message).toContain('REMOTE_CREDENTIALS_CORRUPT')
    expect((corruptErr as Error).message).not.toContain(rawSecret)

    // Prototype property names do not match Object.prototype entries, and invalid env secrets never leak in errors
    const cleanFilePath = makeTempCredFile()
    const protoStore = new RemoteCredentialStore({ filePath: cleanFilePath, env: {} })
    expect(await protoStore.get('toString')).toBeUndefined()
    expect(await protoStore.get('constructor')).toBeUndefined()

    const oversizedSecret = `hf_OVERSIZED_SECRET_${'x'.repeat(2_100)}`
    const invalidEnvStore = new RemoteCredentialStore({
      filePath: cleanFilePath,
      env: { HF_TOKEN: oversizedSecret },
    })
    let envErr: unknown
    try {
      await invalidEnvStore.getHuggingFace('org-hf')
    } catch (err: unknown) {
      envErr = err
    }
    expect(envErr).toBeInstanceOf(Error)
    expect((envErr as Error).message).toContain('INVALID_REMOTE_CREDENTIAL')
    expect((envErr as Error).message).not.toContain('hf_OVERSIZED_SECRET_')
  })
})
