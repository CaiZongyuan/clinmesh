import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import type { ClinicalReviewerRecord } from '@clinmesh/contracts/knowledge-claims'
import { createEphemeralExamHarness } from './dsap-exam-harness.ts'
import { createCdsExamScorerPort } from './modules/cds/index.ts'
import {
  DiseasePackExamService,
  DiseasePackRegistry,
  readDiseasePackArchiveFile,
  readDiseasePackDirectory,
  readDiseasePackTrustStore,
  type DiseasePackTrustStore,
  type LoadedDiseasePackArtifact,
} from './modules/clinical-evidence/index.ts'

export async function runDiseasePackArtifactExam(artifact: LoadedDiseasePackArtifact, options: { asOf?: string; trustStore?: DiseasePackTrustStore | undefined; registeredClinicianReviewers?: readonly ClinicalReviewerRecord[] | undefined } = {}) {
  const asOf = z.iso.datetime({ offset: true }).parse(options.asOf ?? new Date().toISOString())
  const examScorer = createCdsExamScorerPort({ outpatientClinicalScoreSnapshot() { throw new Error('考卷只能使用隔离评分器') } })
  const harness = createEphemeralExamHarness({ examScorer, nowIso: asOf, tokenSecret: randomUUID() })
  const service = new DiseasePackExamService({
    commands: harness.commands,
    diseasePacks: { registry: new DiseasePackRegistry({ includeBuiltinDraftPacks: false, trustStore: options.trustStore, ...(options.registeredClinicianReviewers === undefined ? {} : { registeredClinicianReviewers: options.registeredClinicianReviewers }) }) },
    tokenSecret: randomUUID(),
  })
  try {
    return await service.runArtifactExam(artifact, { asOf, harness })
  } finally {
    harness.close()
  }
}

async function main() {
  const path = process.argv[2]
  if (path === undefined) throw new Error('用法：node disease-pack-exam.js <v2 目录或 tar.gz> [判断时点]')
  const artifact = statSync(path).isDirectory() ? readDiseasePackDirectory(path) : readDiseasePackArchiveFile(path)
  const asOf = process.argv[3]
  const response = await runDiseasePackArtifactExam(artifact, { ...(asOf === undefined ? {} : { asOf }), trustStore: readDiseasePackTrustStore(process.env) })
  console.info(JSON.stringify(response, null, 2))
  process.exitCode = response.passed ? 0 : 1
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1 })
}
