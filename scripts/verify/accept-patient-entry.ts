import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { verifyPatientEntry } from './patient-entry.ts'

export function acceptPatientEntry() {
  const cwd = resolve(import.meta.dirname, '../../apps/server')
  const root = resolve(cwd, '../patient-h5/dist')
  const dir = mkdtempSync(resolve(tmpdir(), 'patient-entry-'))
  const evidence = resolve(dir, 'scripts.json')
  try {
    execFileSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', '--maxWorkers=1',
      'tests/w2-18-preset-boot-matrix-and-live-world.test.ts', '-t', 'W4-6b p-02'], {
      cwd, stdio: 'inherit',
      env: { ...process.env, CLINMESH_TEST_PATIENT_ROOT: root, CLINMESH_TEST_PATIENT_SCRIPTS: evidence },
    })
    const urls = z.array(z.string()).nonempty().parse(JSON.parse(readFileSync(evidence, 'utf8')))
    verifyPatientEntry(root, urls)
    const uploadEvidence = resolve(dir, 'upload-scripts.json')
    execFileSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', '--maxWorkers=1',
      'tests/w4-11a-patient-channel.test.ts', '-t', 'W4-14a 生产诊前'], {
      cwd, stdio: 'inherit',
      env: { ...process.env, CLINMESH_TEST_PATIENT_ROOT: root, CLINMESH_TEST_PATIENT_SCRIPTS: uploadEvidence },
    })
    verifyPatientEntry(root, z.array(z.string()).nonempty().parse(JSON.parse(readFileSync(uploadEvidence, 'utf8'))))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) acceptPatientEntry()
