import { rm } from 'node:fs/promises'
import { expect, it, vi } from 'vitest'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { startServer } from '../src/server.ts'
import { startOnPremVoiceProtocols, StaffVoiceSocket } from './fixtures/on-prem-voice.ts'
import { practitionerRoleHeader } from './fixtures/request-role.ts'
import { acuteBronchitis, caseBundle, createImagingRuntime, generateCase, mutation, signIn, startConsultation } from './fixtures/imaging-scenario.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

it('only the treating doctor can record consent and a refusal survives restart until explicitly withdrawn', async () => {
  const world = await createImagingRuntime([caseBundle({ gender: 'female', name: '合成测试', index: [{ ...acuteBronchitis, resourceType: 'Condition' }] })], { persona: true })
  let runtime = world.runtime
  try {
    const admin = await signIn(runtime)
    const visit = await startConsultation(runtime, admin, await generateCase(runtime, admin))
    const caseId = visit.outpatientCaseId
    let doctor = visit.doctor
    const post = (action: string, revision: number, cookie = doctor, id = caseId) => runtime.app.request(`/api/his/v1/voice/ambient-scribe/${action}`, mutation(cookie, { input: { caseId: id, revision } }))
    expect((await post('start',0,admin)).status).toBe(403)
    expect((await post('start',0,doctor,'not-my-case')).status).toBe(403)
    const starts = await Promise.all([post('start',0), post('start',0)])
    expect(starts.map(r => r.status).sort()).toEqual([200,409])
    expect(await (await post('pause',1)).json()).toMatchObject({data:{status:'paused',pauseCount:1}})
    expect(await (await post('resume',2)).json()).toMatchObject({data:{status:'recording'}})
    expect(await (await post('decline',3)).json()).toMatchObject({data:{status:'declined'}})
    const clock = await (await runtime.app.request('/api/sim/v1/scenario-runs/current', {headers: mutation(admin,{}).headers})).json()
    const advance = await runtime.app.request(`/api/sim/v1/scenario-runs/${clock.scenarioRunId}/actions/advance-time`, mutation(admin,{input:{
      expectedVirtualTime: clock.virtualTime, targetVirtualTime: new Date(Date.parse(clock.virtualTime) + 86400000).toISOString(),
    }}))
    expect(advance.status).toBe(200)
    await runtime.close()
    runtime = await createTestClinMeshRuntime(world.runtimeOptions)
    doctor = await signIn(runtime,'doctor@demo.clinmesh.local')
    for (const action of ['start','resume','end']) {
      const denied = await post(action,4)
      expect(denied.status).toBe(409)
      expect(await denied.json()).toMatchObject({error:{code:'AMBIENT_SCRIBE_DECLINED'}})
    }
    expect(await (await post('withdraw-decline',4)).json()).toMatchObject({data:{status:'pending'}})
    expect((await post('resume',5)).status).toBe(409)
    expect(await (await post('start',5)).json()).toMatchObject({data:{status:'recording'}})
    expect(await (await post('end',6)).json()).toMatchObject({data:{status:'ended'}})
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
    const read = async () => (await runtime.app.request(`${path}?caseId=${caseId}`, { headers })).json()
    expect(await read()).toEqual({session:null, segments:[]})
    const start = mutation(doctor, {input:{caseId, revision:0}})
    const { data } = await (await runtime.app.request(`${path}/start`, start)).json()
    const socket = ws = new StaffVoiceSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/voice/stt`, { headers })
    await once(socket,'open')
    socket.send(JSON.stringify({type:'start',ambient:{caseId, sessionId:data.sessionId, revision:1}}))
    expect(JSON.parse(String((await once(socket,'message'))[0]))).toMatchObject({type:'ready'})
    expect((await runtime.app.request(`${path}/exam-lane.toggle`,mutation(doctor,{input:{caseId,revision:1,active:true}}))).status).toBe(200)
    socket.send(Buffer.alloc(19200))
    await vi.waitFor(async () => expect(await read()).toMatchObject({segments:[
      {seq:0, speaker:null, text:'院内口述。',finalized:true,timing:{status:'known',startMs:0,endMs:600},examLane:true},
      {seq:1,text:'未定稿尾句',finalized:false,timing:{status:'unknown'},examLane:false},
    ]}))
    socket.terminate()
    await once(socket,'close')
    expect((await runtime.app.request(`${path}/speaker`,mutation(doctor,{input:{caseId,sessionId:data.sessionId,revision:2,seq:0,speaker:'doctor'}}))).status).toBe(200)
    expect(await read()).toMatchObject({segments:[{speaker:'doctor'}, {examLane:false, finalized:false}]})
    const again = await (await runtime.app.request(`${path}/start`,mutation(doctor,{input:{caseId,revision:3}}))).json()
    const second = ws = new StaffVoiceSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/voice/stt`, { headers })
    await once(second,'open')
    second.send(JSON.stringify({type:'start',ambient:{caseId, sessionId:again.data.sessionId, revision:4}}))
    expect(JSON.parse(String((await once(second,'message'))[0]))).toMatchObject({type:'ready'})
    const frames = services.audioFrames
    second.send(Buffer.alloc(9600))
    await vi.waitFor(() => expect(services.audioFrames).toBeGreaterThan(frames))
    expect((await runtime.app.request(`${path}/exam-lane.toggle`,mutation(doctor,{input:{caseId,revision:4,active:true}}))).status).toBe(200)
    second.send(Buffer.alloc(9600))
    await vi.waitFor(async () => expect(await read()).toMatchObject({segments:[{examLane:true},{examLane:false},
      {seq:2,examLane:false,timing:{status:'known'}},{seq:3,examLane:false,timing:{status:'unknown'}}]}))
    const closed = once(second,'close')
    expect((await runtime.app.request(`${path}/decline`,mutation(doctor,{input:{caseId,revision:5}}))).status).toBe(200)
    await closed
  } finally {
    ws?.terminate()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await runtime.close()
    await services.close()
    await rm(world.directory,{recursive:true,force:true})
  }
},60000)
