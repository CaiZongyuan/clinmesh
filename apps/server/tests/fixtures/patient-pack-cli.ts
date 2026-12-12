import { expect } from 'vitest'
import { z } from 'zod'
import { confirmPatientPackBindingResponseSchema, subjectPackReadResponseSchema } from '@clinmesh/contracts/patient-pack-binding'
import { runCli } from '../../../cli/src/cli.ts'
import { createRuntimeDependencies } from '../../../cli/src/runtime.ts'

async function bindingCli(
  runtime: { app: { fetch(request: Request): Response | Promise<Response> } },
  doctor: { cookie: string; actor: { practitionerRoleId?: string | undefined } },
  input: unknown, args: string[],
) {
  const dependencies = createRuntimeDependencies({ env: { CLINMESH_PROFILE: 'doctor' },
    fetch: async (input, init) => runtime.app.fetch(input instanceof Request && init === undefined ? input : new Request(input, init)),
    profiles: { load: async () => ({ cookie: doctor.cookie, serverUrl: 'http://localhost', practitionerRoleId: doctor.actor.practitionerRoleId }), save: async () => undefined, remove: async () => undefined },
  })
  let output = ''
  let error = ''
  const exit = await runCli(['doctor', 'patient', 'disease-pack-binding', ...args, '--input', '-'], { stdout: { write: text => { output += text } }, stderr: { write: text => { error += text } } }, { ...dependencies, readStdin: async () => JSON.stringify(input) })
  expect(exit, error).toBe(0)
  return JSON.parse(output) as unknown
}

type Runtime = Parameters<typeof bindingCli>[0]
type Doctor = Parameters<typeof bindingCli>[1]

export async function confirmEnrollmentCli(runtime: Runtime, doctor: Doctor, input: unknown, key: string) {
  return z.object({ data: confirmPatientPackBindingResponseSchema }).parse(await bindingCli(runtime, doctor, input, ['confirm', '--idempotency-key', key, '--yes'])).data
}

export async function readSubjectCli(runtime: Runtime, doctor: Doctor, input: unknown) {
  return z.object({ data: subjectPackReadResponseSchema }).parse(await bindingCli(runtime, doctor, input, ['subject', 'get'])).data
}
