import { resolve } from 'node:path'
import { hisOperationCatalog } from '../../packages/contracts/src/his-operations.ts'
import { loadClinMeshOntologyPackage } from '../../packages/ontology/src/bindings.ts'
import { projectClinMeshOntology } from '../../packages/ontology/src/projection.ts'
import { validateClinMeshOntology } from '../../packages/ontology/src/validator.ts'

const repoRoot = resolve(import.meta.dirname, '../..')
const targetDir = process.argv[2] ? resolve(process.cwd(), process.argv[2]) : resolve(repoRoot, 'docs', 'ontology', 'outpatient')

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
  console.error(`verify-ontology: failed with ${errors.length} hard error(s):`)
  for (const err of errors) {
    console.error(
      `  [ERROR][${err.scope}][${err.code}]${err.elementId ? ` (${err.elementId})` : ''} ${err.messageZh}`,
    )
  }
  process.exitCode = 1
} else {
  console.log(
    `verify-ontology: passed with 0 hard errors (${warnings.length} stage warning(s)).`,
  )
}
