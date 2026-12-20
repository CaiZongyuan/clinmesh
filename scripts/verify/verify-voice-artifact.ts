import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { startOnPremVoiceProtocols, StaffVoiceSocket } from '../../apps/server/tests/fixtures/on-prem-voice.ts'
import { sessionContextSchema } from '../../packages/contracts/src/his.ts'
import { voiceConfigResponseSchema, voiceSttServerMessageSchema } from '../../packages/contracts/src/voice.ts'
import { createDefaultRuntimeAssemblyProfile } from '../../apps/server/src/kernel/runtime-assembly.ts'
import { getPresetDefaultEnabledModuleIds } from '../../apps/server/src/kernel/module-catalog.ts'
import { initializeLiveWorld } from '../../apps/server/src/live-init.ts'

export async function verifyBuiltVoice(rootDir: string): Promise<void> {
  const isolated = await mkdtemp(join(tmpdir(), 'clinmesh-artifact-voice-'))
  const protocols = await startOnPremVoiceProtocols({ tail: false })
  let child: ReturnType<typeof spawn> | undefined
  let socket: StaffVoiceSocket | undefined
  let exited: Promise<unknown> | undefined
  try {
    const dist = join(isolated, 'dist')
    await cp(resolve(rootDir, 'apps/server/dist'), dist, { recursive: true })
    await writeFile(join(isolated, 'package.json'), '{"type":"module"}\n')
    await symlink(resolve(rootDir, 'apps/server/node_modules'), join(isolated, 'node_modules'), 'dir')
    const databasePath = join(isolated, 'live.sqlite')
    const password = 'Synthetic-Voice-Artifact-831!'
    await initializeLiveWorld({ databasePath, adminEmail: 'admin@voice-artifact.example', adminDisplayName: '合成制品管理员', adminPassword: password,
      hospitalOrganizationId: 'org-artifact-831', hospitalName: '合成制品医院' })
    const assemblyPath = join(isolated, 'runtime-assembly.json')
    await writeFile(assemblyPath, JSON.stringify(createDefaultRuntimeAssemblyProfile({ worldMode: 'live', capabilityScope: 'specialist-lite',
      enabledModules: [...getPresetDefaultEnabledModuleIds({ preset: 'p-01' }), 'voice'] })))
    const origin = 'http://localhost'
    const preload = join(isolated, 'forbid-source.mjs')
    await writeFile(preload, `import {registerHooks} from 'node:module'; registerHooks({resolve(specifier,context,next){const result=next(specifier,context); if(result.url.startsWith(${JSON.stringify('file://' + rootDir + '/')}) && /\\/(?:apps|packages)\\/[^/]+\\/src\\//.test(result.url)) throw new Error('ARTIFACT_SOURCE_IMPORT_FORBIDDEN'); return result;}});`)
    const listener = createServer()
    listener.listen(0, '127.0.0.1')
    await once(listener, 'listening')
    const port = (listener.address() as AddressInfo).port
    await new Promise<void>(resolveClose => listener.close(() => resolveClose()))
    child = spawn(process.execPath, ['--import', preload, join(dist, 'index.js')], {
      cwd: isolated, stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH, NODE_ENV: 'production', NODE_PATH: '',
        // This isolated voice test must coexist with a running demo server.
        CLINMESH_METRICS_ENABLED: 'false',
        CLINMESH_DATABASE_PATH: databasePath, CLINMESH_RUNTIME_ASSEMBLY_PATH: assemblyPath,
        CLINMESH_AUTH_SECRET: 'synthetic-artifact-831-auth-secret-at-least-32-characters',
        CLINMESH_CURSOR_SECRET: 'synthetic-artifact-831-cursor-secret-at-least-32-characters',
        CLINMESH_HOST: '127.0.0.1', CLINMESH_PORT: String(port), CLINMESH_PUBLIC_ORIGIN: origin, CLINMESH_TRUSTED_ORIGINS: origin,
        CLINMESH_LOCAL_CLI_PROVIDERS: 'false', CLINMESH_VOICE_STT_PROVIDER: 'funasr', CLINMESH_VOICE_TTS_PROVIDER: 'cosyvoice',
        CLINMESH_VOICE_STT_ENDPOINT_ID: 'asr', CLINMESH_VOICE_TTS_ENDPOINT_ID: 'tts',
        CLINMESH_ON_PREM_SPEECH_ENDPOINTS: protocols.endpoints.join(','),
      },
    })
    exited = once(child, 'exit')
    let output = ''
    let errors = ''
    child.stderr?.on('data', data => { errors += String(data) })
    const baseUrl = await new Promise<string>((resolveUrl, reject) => {
      const timer = setTimeout(() => reject(new Error('Production voice server startup timed out')), 30_000)
      child!.stdout?.on('data', data => {
        output += String(data)
        const match = /ClinMesh listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(output)
        if (match) { clearTimeout(timer); resolveUrl(match[1]!) }
      })
      child!.once('error', error => { clearTimeout(timer); reject(error) })
      child!.once('exit', () => { clearTimeout(timer); reject(new Error(`Production voice server exited before startup: ${errors}`)) })
    })
    const login = await fetch(`${baseUrl}/api/auth/sign-in/email`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'admin@voice-artifact.example', password }) })
    assert.equal(login.status, 200)
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!
    const headers = { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' }
    const configResponse = await fetch(`${baseUrl}/api/voice/config`, { headers })
    assert.equal(configResponse.status, 200)
    const config = voiceConfigResponseSchema.parse(await configResponse.json())
    assert.equal(config.sttAvailable, true); assert.equal(config.ttsAvailable, true); assert.equal(config.browserFallbackAllowed, false)
    const sessionContext = await fetch(`${baseUrl}/api/auth/context`, { headers })
    assert.equal(sessionContext.status, 200)
    const context = sessionContextSchema.parse(await sessionContext.json())
    const roleId = context.actor.practitionerRoleId
    assert.ok(roleId, 'Missing synthetic staff role')
    const synthesized = await fetch(`${baseUrl}/api/voice/tts`, { method: 'POST', headers: { ...headers, 'X-ClinMesh-Practitioner-Role': roleId }, body: JSON.stringify({ text: '合成院内朗读' }) })
    assert.equal(synthesized.status, 200)
    const wav = Buffer.from(await synthesized.arrayBuffer())
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF'); assert.equal(wav.readUInt32LE(24), 22_050)
    socket = new StaffVoiceSocket(baseUrl.replace('http:', 'ws:') + '/api/voice/stt', { headers })
    const eventTypes: string[] = []
    const recognized = new Promise<void>((resolveRecognition, reject) => {
      const timer = setTimeout(() => reject(new Error(`Production voice recognition timed out (events=${eventTypes.join(',')}; starts=${protocols.starts}; frames=${protocols.audioFrames})`)), 10_000)
      socket!.on('error', error => { clearTimeout(timer); reject(error) })
      socket!.on('message', data => {
        const event = voiceSttServerMessageSchema.parse(JSON.parse(String(data)))
        eventTypes.push(event.type)
        if (event.type === 'error') { clearTimeout(timer); reject(new Error(`Production voice rejected recognition: ${event.code} (${event.message}; events=${eventTypes.join(',')}; starts=${protocols.starts}; frames=${protocols.audioFrames})`)); return }
        if (event.type === 'ready') socket!.send(Buffer.alloc(19_200))
        if (event.type === 'interim') socket!.send(JSON.stringify({ type: 'commit' }))
        if (event.type === 'final') {
          try {
            assert.equal(event.text, '院内口述。')
            assert.deepEqual(event.segments[0]?.timing, { status: 'known', startMs: 0, endMs: 600 })
            clearTimeout(timer); resolveRecognition()
          } catch (error) { clearTimeout(timer); reject(error) }
        }
      })
    })
    await once(socket, 'open')
    socket.send(JSON.stringify({ type: 'start', mode: 'hold' }))
    await recognized
    assert.equal(protocols.starts, 1); assert.equal(protocols.audioFrames, 1); assert.equal(protocols.synthesis, 1)
    assert.deepEqual(protocols.requests, [{ text: '合成院内朗读', speaker: '中文女' }])
  } finally {
    socket?.terminate()
    child?.kill('SIGTERM')
    if (child && exited) {
      const killTimer = setTimeout(() => child?.kill('SIGKILL'), 5_000)
      await exited
      clearTimeout(killTimer)
    }
    await protocols.close()
    await rm(isolated, { recursive: true, force: true })
  }
}
