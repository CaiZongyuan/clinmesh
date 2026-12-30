import { readFile, rm } from 'node:fs/promises'
import { apiErrorSchema, commandResponseSchema, scenarioStateSchema } from '@clinmesh/contracts/his'
import { advanceVirtualTimeResponseSchema } from '@clinmesh/contracts/inpatient'
import { ambientSessionSchema, ambientViewSchema, voiceSttServerMessageSchema } from '@clinmesh/contracts/voice'
import { WorkspaceRepository } from '../src/kernel/index.ts'
import { expect, it, vi } from 'vitest'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import type { VoicePort } from '../src/modules/voice/ports.ts'
import { startServer } from '../src/server.ts'
import { startOnPremVoiceProtocols, StaffVoiceSocket } from './fixtures/on-prem-voice.ts'
import { practitionerRoleHeader } from './fixtures/request-role.ts'
import { acuteBronchitis, caseBundle, createImagingRuntime, generateCase, mutation, signIn, startConsultation } from './fixtures/imaging-scenario.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

async function receipt(response: Response) {
  expect(response.status).toBe(200)
  return commandResponseSchema(ambientSessionSchema).parse(await response.json())
}

async function message(socket: StaffVoiceSocket) {
  return voiceSttServerMessageSchema.parse(JSON.parse(String((await once(socket,'message'))[0])))
}

it('only the treating doctor can record consent and a refusal survives restart until explicitly withdrawn', async () => {
  const world = await createImagingRuntime([caseBundle({ gender: 'female', name: '合成测试', index: [{ ...acuteBronchitis, resourceType: 'Condition' }] })], { persona: true })
  let runtime = world.runtime
  try {
    const admin = await signIn(runtime)
    const visit = await startConsultation(runtime, admin, await generateCase(runtime, admin))
    const caseId = visit.outpatientCaseId
    let doctor = visit.doctor
    const post = (action: string, revision: number, cookie = doctor, id = caseId) => runtime.app.request(`/api/his/v1/voice/ambient-scribe/${action}`, mutation(cookie, { input: { caseId: id, revision } }))
    for (const response of [await post('start',0,admin), await post('start',0,doctor,'not-my-case')]) {
      expect(response.status).toBe(403)
      apiErrorSchema.parse(await response.json())
    }
    const starts = await Promise.all([post('start',0), post('start',0)])
    expect(starts.map(r => r.status).sort()).toEqual([200,409])
    await receipt(starts.find(r => r.status === 200)!)
    apiErrorSchema.parse(await starts.find(r => r.status === 409)!.json())
    expect(await receipt(await post('pause',1))).toMatchObject({data:{status:'paused',pauseCount:1}})
    expect(await receipt(await post('resume',2))).toMatchObject({data:{status:'recording'}})
    expect(await receipt(await post('decline',3))).toMatchObject({data:{status:'declined'}})
    const clock = scenarioStateSchema.parse(await (await runtime.app.request('/api/sim/v1/scenario-runs/current', {headers: mutation(admin,{}).headers})).json())
    const advance = await runtime.app.request(`/api/sim/v1/scenario-runs/${clock.scenarioRunId}/actions/advance-time`, mutation(admin,{input:{
      expectedVirtualTime: clock.virtualTime, targetVirtualTime: new Date(Date.parse(clock.virtualTime) + 86400000).toISOString(),
    }}))
    expect(advance.status).toBe(200)
    advanceVirtualTimeResponseSchema.parse(await advance.json())
    await runtime.close()
    runtime = await createTestClinMeshRuntime(world.runtimeOptions)
    doctor = await signIn(runtime,'doctor@demo.clinmesh.local')
    for (const action of ['start','resume','end']) {
      const denied = await post(action,4)
      expect(denied.status).toBe(409)
      expect(apiErrorSchema.parse(await denied.json())).toMatchObject({error:{code:'AMBIENT_SCRIBE_DECLINED'}})
    }
    expect(await receipt(await post('withdraw-decline',4))).toMatchObject({data:{status:'pending'}})
    const blocked = await post('resume',5)
    expect(blocked.status).toBe(409)
    apiErrorSchema.parse(await blocked.json())
    expect(await receipt(await post('start',5))).toMatchObject({data:{status:'recording'}})
    expect(await receipt(await post('end',6))).toMatchObject({data:{status:'ended'}})
  } finally { await runtime.close(); await rm(world.directory,{recursive:true,force:true}) }
}, 60000)

it('拒绝录音后医生仍可手工记录查体，重放原回执且保持拒绝状态', async () => {
  const world = await createImagingRuntime([caseBundle({ gender: 'female', name: '合成测试', index: [{ ...acuteBronchitis, resourceType: 'Condition' }] })], { persona: true })
  const { runtime } = world
  try {
    const admin = await signIn(runtime)
    const { doctor, outpatientCaseId: caseId } = await startConsultation(runtime, admin, await generateCase(runtime, admin))
    const path = '/api/his/v1/voice/ambient-scribe'
    await receipt(await runtime.app.request(`${path}/start`, mutation(doctor, { input: { caseId, revision: 0 } })))
    const { data: declined } = await receipt(await runtime.app.request(`${path}/decline`, mutation(doctor, { input: { caseId, revision: 1 } })))
    expect(declined.status).toBe('declined')

    const text = '听诊双肺呼吸音清。'
    const request = mutation(doctor, { input: { caseId, speaker: 'doctor', text, examLane: true } })
    const record = async () => {
      const response = await runtime.app.request(`${path}/manual-segment`, request)
      expect(response.status).toBe(200)
      return commandResponseSchema(ambientViewSchema).parse(await response.json())
    }
    const first = await record()
    expect(await record()).toEqual(first)
    const response = await runtime.app.request(`${path}?caseId=${caseId}`, { headers: request.headers })
    expect(response.status).toBe(200)
    const view = ambientViewSchema.parse(await response.json())
    expect(view).toEqual(first.data)
    expect(view.session).toEqual(declined)
    expect(view.segments).toMatchObject([
      { sessionId: declined.sessionId, streamId: 'manual', speaker: 'doctor', text, examLane: true, finalized: true },
    ])
  } finally { await runtime.close(); await rm(world.directory, { recursive: true, force: true }) }
}, 60000)

it('binds a staff stream, revises in place, and preserves the unknown tail on disconnect', async () => {
  const world = await createImagingRuntime([caseBundle({ gender: 'female', name: '合成测试', index: [{ ...acuteBronchitis, resourceType: 'Condition' }] })], { persona: true })
  await world.runtime.close()
  const services = await startOnPremVoiceProtocols()
  const runtime = await createTestClinMeshRuntime({ ...world.runtimeOptions, onPremSpeechEndpoints: services.endpoints,
    voice: { sttProvider: 'funasr', sttEndpointId: 'asr' } })
  const server = startServer({ app: runtime.app, hostname: '127.0.0.1', port: 0, identity: runtime.identity, voice: runtime.voice })
  await once(server,'listening')
  let ws: StaffVoiceSocket | undefined
  try {
    const admin = await signIn(runtime)
    const { doctor, outpatientCaseId: caseId } = await startConsultation(runtime, admin, await generateCase(runtime, admin))
    const headers = { cookie: doctor, origin: 'http://localhost', ...practitionerRoleHeader(doctor) }
    const path = '/api/his/v1/voice/ambient-scribe'
    const read = async () => ambientViewSchema.parse(await (await runtime.app.request(`${path}?caseId=${caseId}`, { headers })).json())
    expect(await read()).toEqual({session:null, segments:[]})
    const start = mutation(doctor, {input:{caseId, revision:0}})
    const { data } = await receipt(await runtime.app.request(`${path}/start`, start))
    const socket = ws = new StaffVoiceSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/voice/stt`, { headers })
    await once(socket,'open')
    socket.send(JSON.stringify({type:'start',ambient:{caseId, sessionId:data.sessionId, revision:1}}))
    expect(await message(socket)).toMatchObject({type:'ready'})
    await receipt(await runtime.app.request(`${path}/exam-lane.toggle`,mutation(doctor,{input:{caseId,revision:1,active:true}})))
    socket.send(JSON.stringify({type:'exam-boundary',revision:2}))
    const signal = Buffer.alloc(19200, 'synthetic-pcm-899')
    socket.send(signal)
    await vi.waitFor(async () => expect(await read()).toMatchObject({segments:[
      {seq:0, speaker:null, text:'院内口述。',finalized:true,timing:{status:'known',startMs:0,endMs:600},examLane:true},
      {seq:1,text:'未定稿尾句',finalized:false,timing:{status:'unknown'},examLane:false},
    ]}))
    socket.terminate()
    await once(socket,'close')
    // 连续标注合并为一次后台整理；未定稿句段与重复标注不触发。
    const saved = vi.fn()
    const unsubscribe = (runtime.voice as VoicePort).onAmbientSegmentSaved!(saved)
    const mark = async (revision: number, seq: number, speaker: string) => receipt(await runtime.app.request(`${path}/speaker`,
      mutation(doctor, {input:{caseId,sessionId:data.sessionId,revision,seq,speaker}})))
    await mark(2, 0, 'patient')
    await mark(3, 0, 'doctor')
    expect(saved).not.toHaveBeenCalled()
    expect(await read()).toMatchObject({segments:[{speaker:'doctor'}, {examLane:false, finalized:false}]})
    await vi.waitFor(() => expect(saved).toHaveBeenCalledTimes(1), { timeout: 4_000 })
    expect(saved).toHaveBeenCalledWith(expect.objectContaining({ caseId }))
    await mark(4, 0, 'doctor')
    await mark(5, 1, 'patient')
    await new Promise(resolve => setTimeout(resolve, 2_000))
    expect(saved).toHaveBeenCalledTimes(1)
    unsubscribe()
    const again = await receipt(await runtime.app.request(`${path}/start`,mutation(doctor,{input:{caseId,revision:6}})))
    const second = ws = new StaffVoiceSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/voice/stt`, { headers })
    await once(second,'open')
    second.send(JSON.stringify({type:'start',ambient:{caseId, sessionId:again.data.sessionId, revision:7}}))
    expect(await message(second)).toMatchObject({type:'ready'})
    const frames = services.audioFrames
    second.send(Buffer.alloc(9600))
    await vi.waitFor(() => expect(services.audioFrames).toBeGreaterThan(frames))
    await receipt(await runtime.app.request(`${path}/exam-lane.toggle`,mutation(doctor,{input:{caseId,revision:7,active:true}})))
    second.send(JSON.stringify({type:'exam-boundary',revision:8}))
    second.send(Buffer.alloc(9600))
    await vi.waitFor(async () => expect(await read()).toMatchObject({segments:[{examLane:true},{examLane:false},
      {seq:2,examLane:false,timing:{status:'known'}},{seq:3,examLane:false,timing:{status:'unknown'}}]}))
    const closed = once(second,'close')
    await receipt(await runtime.app.request(`${path}/decline`,mutation(doctor,{input:{caseId,revision:8}})))
    await closed
    const before = await read()
    await runtime.close()
    expect((await readFile(world.runtimeOptions.databasePath)).includes(signal.subarray(0,64))).toBe(false)
    const reopened = await createTestClinMeshRuntime(world.runtimeOptions)
    try {
      const cookie = await signIn(reopened,'doctor@demo.clinmesh.local')
      const response = await reopened.app.request(`${path}?caseId=${caseId}`, { headers: mutation(cookie,{}).headers })
      expect(ambientViewSchema.parse(await response.json())).toEqual(before)
    } finally { await reopened.close() }
  } finally {
    ws?.terminate()
    await new Promise<void>(resolve => server.close(() => resolve()))
    if (runtime.database.driver.open) await runtime.close()
    await services.close()
    await rm(world.directory,{recursive:true,force:true})
  }
},60000)

it.each(['epoch','browser','in-flight'] as const)('guards the active capture: %s', async mode => {
  const world = await createImagingRuntime([caseBundle({ gender:'female', name:'合成', index:[{ ...acuteBronchitis, resourceType:'Condition' }] })], {persona:true})
  await world.runtime.close()
  const services = await startOnPremVoiceProtocols()
  const runtime = await createTestClinMeshRuntime({...world.runtimeOptions,onPremSpeechEndpoints:services.endpoints,voice:{sttProvider:'funasr',sttEndpointId:'asr'}})
  const server = startServer({app:runtime.app,hostname:'127.0.0.1',port:0,identity:runtime.identity,voice:runtime.voice})
  await once(server,'listening')
  let socket: StaffVoiceSocket | undefined
  try {
    const admin = await signIn(runtime)
    const { doctor, outpatientCaseId:caseId } = await startConsultation(runtime,admin,await generateCase(runtime,admin))
    const headers = mutation(doctor,{}).headers
    const path = '/api/his/v1/voice/ambient-scribe'
    const read = async () => ambientViewSchema.parse(await (await runtime.app.request(`${path}?caseId=${caseId}`,{headers})).json())
    const {data} = await receipt(await runtime.app.request(`${path}/start`,mutation(doctor,{input:{caseId,revision:0}})))
    const ws = socket = new StaffVoiceSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/voice/stt`,{headers})
    await once(ws,'open')
    ws.send(JSON.stringify({type:'start',ambient:{caseId, sessionId:data.sessionId,revision:1,browser:mode==='browser'}}))
    expect(await message(ws)).toMatchObject({type:'ready'})
    if (mode === 'epoch') {
      new WorkspaceRepository(runtime.database).install({workspaceId:'workspace-demo',workspaceName:'合成',epoch:'new-epoch',scenarioId:'synthetic',scenarioRunId:'new-run'})
      ws.send(Buffer.alloc(19200))
      expect(await message(ws)).toMatchObject({type:'error',code:'AMBIENT_SCRIBE_FORBIDDEN'})
      expect(services.audioFrames).toBe(0)
      expect(runtime.database.driver.prepare('SELECT * FROM ambient_scribe_segment').all()).toEqual([])
    } else if (mode === 'browser') {
      for (let i=0;i<=40;i++) ws.send(JSON.stringify({type:'browser',id:'s',text:`修订${i}`,finalized:i===40}))
      await vi.waitFor(async () => expect((await read()).segments).toMatchObject([{text:'修订40',finalized:true,examLane:false}]))
      expect(ws.readyState).toBe(StaffVoiceSocket.OPEN)
    } else {
      await receipt(await runtime.app.request(`${path}/exam-lane.toggle`,mutation(doctor,{input:{caseId,revision:1,active:true}})))
      ws.send(Buffer.alloc(19200))
      await vi.waitFor(async () => expect((await read()).segments[0]).toMatchObject({finalized:true,examLane:false}))
    }
  } finally {
    socket?.terminate()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await runtime.close(); await services.close(); await rm(world.directory,{recursive:true,force:true})
  }
},60000)

it('routes a consented synthetic WAV once to file recognition and leaves the speaker for review', async () => {
  const world = await createImagingRuntime([caseBundle({ gender: 'female', name: '合成测试', index: [{ ...acuteBronchitis, resourceType: 'Condition' }] })], { persona: true })
  await world.runtime.close()
  const runtime = await createTestClinMeshRuntime({ ...world.runtimeOptions, voice: { bailianToken: 'synthetic', fileTrial: true } })
  try {
    const admin = await signIn(runtime)
    const { doctor, outpatientCaseId: caseId } = await startConsultation(runtime, admin, await generateCase(runtime, admin))
    const path = '/api/his/v1/voice/ambient-scribe'
    const start = async (revision: number, fileConsent?: true) => (await receipt(await runtime.app.request(
      path + '/start', mutation(doctor, { input: { caseId, revision, fileConsent } })))).data
    const wav = Buffer.from('524946462600000057415645666d74201000000001000100803e0000007d00000200100064617461020000000000', 'hex')
    const upload = (session: {sessionId:string; revision:number}, body = wav, cookie = doctor) => {
      const headers = new Headers(mutation(cookie, {}).headers)
      headers.set('Content-Type', 'audio/wav')
      return runtime.app.request(`/api/voice/recording?caseId=${caseId}&sessionId=${session.sessionId}&revision=${session.revision}`, {method:'POST',headers,body})
    }
    const host = 'https://dashscope-file-bj.oss-cn-beijing.aliyuncs.com'
    const result = 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/sample.json'
    const upstream = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({data:{upload_host:host, upload_dir:'dashscope-instant/test', oss_access_key_id:'id',
        signature:'fixture',policy:'fixture',x_oss_object_acl:'private',x_oss_forbid_overwrite:'true'}}))
      .mockResolvedValueOnce(new Response())
      .mockResolvedValueOnce(Response.json({output:{task_id:'test-task'}}))
      .mockResolvedValueOnce(Response.json({output:{task_status:'SUCCEEDED',results:[{subtask_status:'SUCCEEDED',transcription_url:result}]}}))
      .mockResolvedValueOnce(Response.json({transcripts:[{text:'合成片段'}]}))
    vi.stubGlobal('fetch', upstream)
    expect((await upload(await start(0))).status).toBe(409)
    const session = await start(1,true)
    expect((await upload(session,wav,admin)).status).toBe(403)
    expect((await upload(session,Buffer.alloc(55))).status).toBe(400)
    expect((await upload(session, Buffer.alloc(960046))).status).toBe(413)
    expect(upstream).not.toHaveBeenCalled()
    expect((await upload(session)).status).toBe(204)
    expect((await upload(session)).status).toBe(409)
    expect(upstream.mock.calls.map(([url])=>url)).toEqual([
      'https://dashscope.aliyuncs.com/api/v1/uploads?action=getPolicy&model=paraformer-v2',host,
      'https://dashscope.aliyuncs.com/api/v1/services/audio/asr/transcription',
      'https://dashscope.aliyuncs.com/api/v1/tasks/test-task',result,
    ])
    expect(JSON.parse(String(upstream.mock.calls[2]?.[1]?.body))).toMatchObject({
      model:'paraformer-v2',input:{file_urls:[expect.stringMatching(/^oss:\/\/dashscope-instant\/test\/.+\.wav$/)]},
    })
    for (const [, init] of upstream.mock.calls) expect(init?.redirect).toBe('error')
    for (const index of [1,4]) expect(new Headers(upstream.mock.calls[index]?.[1]?.headers).has('authorization')).toBe(false)
    upstream.mockResolvedValueOnce(Response.json({ data: {
      upload_host: host + '.invalid', upload_dir: 'dashscope-instant/test', oss_access_key_id: 'id',
      signature: 'fixture', policy: 'fixture', x_oss_object_acl: 'private', x_oss_forbid_overwrite: 'true',
    } }))
    expect((await upload(await start(2,true))).status).toBe(502)
    expect(upstream).toHaveBeenCalledTimes(6)
    const last = await start(3,true)
    upstream.mockImplementationOnce(async () => {
      await receipt(await runtime.app.request(path + '/decline', mutation(doctor, {input:{caseId, revision:last.revision}})))
      return Response.json({ data: {
        upload_host: host, upload_dir: 'dashscope-instant/test', oss_access_key_id: 'id',
        signature: 'fixture', policy: 'fixture', x_oss_object_acl: 'private', x_oss_forbid_overwrite: 'true',
      } })
    })
    expect((await upload(last)).status).toBe(400)
    expect(upstream).toHaveBeenCalledTimes(7)
    const response = await runtime.app.request(path + '?caseId=' + caseId, {headers:mutation(doctor,{}).headers})
    expect(ambientViewSchema.parse(await response.json()).segments).toMatchObject([{text:'合成片段',speaker:null,examLane:false}])
  } finally {
    vi.unstubAllGlobals()
    await runtime.close()
    await rm(world.directory,{recursive:true,force:true})
  }
}, 60000)
