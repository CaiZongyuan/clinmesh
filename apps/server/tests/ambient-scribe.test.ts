import { readFile, rm } from 'node:fs/promises'
import { apiErrorSchema, commandResponseSchema, scenarioStateSchema } from '@clinmesh/contracts/his'
import { advanceVirtualTimeResponseSchema } from '@clinmesh/contracts/inpatient'
import { ambientSessionSchema, ambientViewSchema, voiceSttServerMessageSchema } from '@clinmesh/contracts/voice'
import { WorkspaceRepository } from '../src/kernel/index.ts'
import { expect, it, vi } from 'vitest'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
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
    await receipt(await runtime.app.request(`${path}/speaker`,mutation(doctor,{input:{caseId,sessionId:data.sessionId,revision:2,seq:0,speaker:'doctor'}})))
    expect(await read()).toMatchObject({segments:[{speaker:'doctor'}, {examLane:false, finalized:false}]})
    const again = await receipt(await runtime.app.request(`${path}/start`,mutation(doctor,{input:{caseId,revision:3}})))
    const second = ws = new StaffVoiceSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/voice/stt`, { headers })
    await once(second,'open')
    second.send(JSON.stringify({type:'start',ambient:{caseId, sessionId:again.data.sessionId, revision:4}}))
    expect(await message(second)).toMatchObject({type:'ready'})
    const frames = services.audioFrames
    second.send(Buffer.alloc(9600))
    await vi.waitFor(() => expect(services.audioFrames).toBeGreaterThan(frames))
    await receipt(await runtime.app.request(`${path}/exam-lane.toggle`,mutation(doctor,{input:{caseId,revision:4,active:true}})))
    second.send(JSON.stringify({type:'exam-boundary',revision:5}))
    second.send(Buffer.alloc(9600))
    await vi.waitFor(async () => expect(await read()).toMatchObject({segments:[{examLane:true},{examLane:false},
      {seq:2,examLane:false,timing:{status:'known'}},{seq:3,examLane:false,timing:{status:'unknown'}}]}))
    const closed = once(second,'close')
    await receipt(await runtime.app.request(`${path}/decline`,mutation(doctor,{input:{caseId,revision:5}})))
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
