import { expect } from 'vitest'
import { planReadOutput } from '@clinmesh/contracts/care-plan'
import { z } from 'zod'
import { confirmPatientPackBindingResponseSchema, exitImpactResponseSchema, subjectPackReadResponseSchema } from '@clinmesh/contracts/patient-pack-binding'
import { runCli } from '../../../cli/src/cli.ts'
import { createRuntimeDependencies } from '../../../cli/src/runtime.ts'

async function enrollmentCli(
  runtime: { app: { fetch(request: Request): Response | Promise<Response> } },
  doctor: { cookie: string; actor: { practitionerRoleId?: string | undefined } },
  input: unknown, args: string[], prefix = ['doctor', 'patient', 'disease-pack-binding'],
) {
  const dependencies = createRuntimeDependencies({ env: { CLINMESH_PROFILE: 'doctor' },
    fetch: async (input, init) => runtime.app.fetch(input instanceof Request && init === undefined ? input : new Request(input, init)),
    profiles: { load: async () => ({ cookie: doctor.cookie, serverUrl: 'http://localhost', practitionerRoleId: doctor.actor.practitionerRoleId }), save: async () => undefined, remove: async () => undefined },
  })
  let output = ''
  let error = ''
  const exit = await runCli([...prefix, ...args], { stdout: { write: text => { output += text } }, stderr: { write: text => { error += text } } }, { ...dependencies, readStdin: async () => JSON.stringify(input) })
  expect(exit, error).toBe(0)
  return JSON.parse(output) as unknown
}

export async function readCarePlanCli(runtime: Parameters<typeof enrollmentCli>[0], doctor: Parameters<typeof enrollmentCli>[1], planId: string) {
  return z.object({ data: planReadOutput }).parse(await enrollmentCli(runtime, doctor, {}, ['read', '--plan-id', planId], ['longitudinal', 'care-plan'])).data
}

export async function writeEnrollmentCli(runtime: Parameters<typeof enrollmentCli>[0], doctor: Parameters<typeof enrollmentCli>[1], input: unknown, key: string, action: 'confirm' | 'exit') {
  const output = await enrollmentCli(runtime, doctor, input, [action, '--input', '-', '--idempotency-key', key, '--yes'])
  return z.object({ data: confirmPatientPackBindingResponseSchema }).parse(output).data
}

export async function previewExitCli(runtime: Parameters<typeof enrollmentCli>[0], doctor: Parameters<typeof enrollmentCli>[1], patientId: string, packId: string) {
  const output = await enrollmentCli(runtime, doctor, {}, ['exit-impact', 'get', '--patient-id', patientId, '--pack-id', packId])
  return z.object({ data: exitImpactResponseSchema }).parse(output).data
}

export async function readSubjectCli(runtime: Parameters<typeof enrollmentCli>[0], doctor: Parameters<typeof enrollmentCli>[1], input: unknown) {
  return z.object({ data: subjectPackReadResponseSchema }).parse(await enrollmentCli(runtime, doctor, input, ['subject', 'get', '--input', '-'])).data
}
