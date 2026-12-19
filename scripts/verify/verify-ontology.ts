import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { hisOperationCatalog } from '../../packages/contracts/src/his-operations.ts'
import {
  loadClinMeshOntologyPackage,
  validateClinMeshOntology,
  type LoadedClinMeshOntologyPackage,
  type ValidationReport,
} from '../../packages/ontology/src/node.ts'
import {
  projectClinMeshOntology,
  type ClinMeshOntologyProjection,
} from '../../packages/ontology/src/projection.ts'

const defaultRepoRoot = resolve(import.meta.dirname, '../..')

export interface VerifyOntologyResult {
  readonly loaded: LoadedClinMeshOntologyPackage
  readonly report: ValidationReport
  readonly projection: ClinMeshOntologyProjection
}

export function verifyOntologyDirectory(
  targetDir: string,
  repoRoot = defaultRepoRoot,
): VerifyOntologyResult {
  const loaded = loadClinMeshOntologyPackage(targetDir)
  const report = validateClinMeshOntology({
    suite: loaded.suite,
    bindings: loaded.bindings,
    actionFixtures: loaded.actionFixtures,
    operationCatalog: hisOperationCatalog,
    repoRoot,
    parseErrors: loaded.parseErrors,
    bindingParseErrors: loaded.bindingParseErrors,
  })
  const projection = projectClinMeshOntology(
    loaded.suite,
    loaded.bindings,
    hisOperationCatalog,
    loaded.actionFixtures,
  )
  return { loaded, report, projection }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const targetDir = process.argv[2]
    ? resolve(process.cwd(), process.argv[2])
    : resolve(defaultRepoRoot, 'docs', 'ontology', 'outpatient')
  const { loaded, report, projection } = verifyOntologyDirectory(targetDir, defaultRepoRoot)

  console.log(`verify-ontology: ${loaded.manifest.projectId} (${loaded.manifest.domain})`)
  console.log(
    `  models present (${report.presentModels.length}/11): ${report.presentModels.join(', ')}`,
  )
  console.log(
    `  objects=${report.summary.aggregates}, actions=${report.summary.behaviors} (bound=${projection.meta.counts.boundOperations}), rules=${report.summary.rules}, events=${report.summary.events}, automations=${report.summary.automations}, roles=${report.summary.roles}, permissions=${report.summary.permissions}, flows=${report.summary.flows}, queries=${report.summary.queryReports}, screens=${report.summary.screens}, mappings=${report.summary.mappings}, interfaces=${report.summary.interfaces}, fixtures=${report.summary.fixtures}`,
  )

  const warnings = report.diagnostics.filter((item) => item.tier === 'STAGE_WARNING')
  const errors = report.diagnostics.filter((item) => item.tier === 'ERROR')

  if (warnings.length > 0) {
    console.log(`  stage warnings (${warnings.length}):`)
    for (const warning of warnings) {
      console.log(`    [WARN][${warning.scope}][${warning.code}] ${warning.messageZh}`)
    }
  }

  if (errors.length > 0) {
    console.error(`verify-ontology: ${errors.length} error(s) (${warnings.length} stage warning(s)):`)
    for (const err of errors) {
      console.error(
        `  [ERROR][${err.scope}][${err.code}]${err.elementId ? ` (${err.elementId})` : ''} ${err.messageZh}`,
      )
    }
    process.exitCode = 1
  } else {
    console.log(
      `verify-ontology: passed with 0 errors (${warnings.length} stage warning(s)).`,
    )
  }
}
