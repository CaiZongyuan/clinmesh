import { expect } from 'vitest'
import { z } from 'zod'
import { confirmPatientPackBindingResponseSchema } from '@clinmesh/contracts/patient-pack-binding'
import { runCli } from '../../../cli/src/cli.ts'
import { createRuntimeDependencies } from '../../../cli/src/runtime.ts'

export async function confirmEnrollmentCli(
  runtime: { app: { fetch(request: Request): Response | Promise<Response> } },
  doctor: { cookie: string; actor: { practitionerRoleId?: string | undefined } },
  input: unknown, key: string,
) {
  const dependencies = createRuntimeDependencies({ env: { CLINMESH_PROFILE: 'doctor' },
    fetch: async (input, init) => runtime.app.fetch(input instanceof Request && init === undefined ? input : new Request(input, init)),
    profiles: { load: async () => ({ cookie: doctor.cookie, serverUrl: 'http://localhost', practitionerRoleId: doctor.actor.practitionerRoleId }), save: async () => undefined, remove: async () => undefined },
  })
  let output = ''
  let error = ''
  const exit = await runCli(['doctor', 'patient', 'disease-pack-binding', 'confirm', '--input', '-', '--idempotency-key', key, '--yes'], { stdout: { write: text => { output += text } }, stderr: { write: text => { error += text } } }, { ...dependencies, readStdin: async () => JSON.stringify(input) })
  expect(exit, error).toBe(0)
  return z.object({ data: confirmPatientPackBindingResponseSchema }).parse(JSON.parse(output)).data
}
