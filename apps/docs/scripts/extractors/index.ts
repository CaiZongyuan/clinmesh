import type { ClinMeshOntologyProjection } from '@clinmesh/ontology/projection'
import type { AgentSurfaceStats } from '../../src/components/agent-surface-overview.tsx'
import { extractArchitectureProjection, type ArchitectureLayeredProjection } from './extract-architecture.ts'
import { extractBenchmarksProjection, type BenchmarkTracesProjection } from './extract-benchmarks.ts'
import { extractDecisionsProjection, type DecisionsProjection } from './extract-decisions.ts'
import { extractDesignSystemProjection, type DesignSystemWorkbenchProjection } from './extract-design-system.ts'
import { extractDocSources } from './extract-doc-sources.ts'
import { extractEntityHubProjection, type CompactEntityHubProjection } from './extract-entities.ts'
import { extractGlossariesProjection, type GlossaryProjection } from './extract-glossaries.ts'
import { extractSystemMapHomeProjection, type SystemMapHomeProjection } from './extract-home.ts'
import { extractLandingSummaryProjection, type LandingSummaryProjection } from './extract-landing-summary.ts'
import { extractCommandMechanismProjection, type CommandMechanismProjection } from './extract-mechanisms.ts'
import { extractOperationsProjection, type OperationsProjection } from './extract-operations.ts'
import { extractRoadmapTimelineProjection, type RoadmapTimelineProjection } from './extract-roadmap.ts'
import { extractWorkflowBlueprintProjection, type WorkflowBlueprintProjection } from './extract-workflow.ts'

export interface AllPortalProjections {
  readonly architecture: ArchitectureLayeredProjection
  readonly glossaries: GlossaryProjection
  readonly decisions: DecisionsProjection
  readonly operations: OperationsProjection
  readonly commandMechanism: CommandMechanismProjection
  readonly designSystem: DesignSystemWorkbenchProjection
  readonly benchmarks: BenchmarkTracesProjection
  readonly workflowBlueprint: WorkflowBlueprintProjection
  readonly roadmap: RoadmapTimelineProjection
  readonly homeMap: SystemMapHomeProjection
  readonly entities: CompactEntityHubProjection
  readonly landingSummary: LandingSummaryProjection
}

/**
 * Single-pass, zero-duplicate-parsing orchestrator for all interactive Projection Views.
 * Leaf extractors read each canonical repository source once; composite projections
 * (`roadmap`, `homeMap`, `entities`) consume those structured outputs directly.
 */
export function extractAllPortalProjections(input: {
  readonly rootDir: string
  readonly ontology: ClinMeshOntologyProjection
  readonly agentSurface: AgentSurfaceStats
}): AllPortalProjections {
  const { rootDir, ontology, agentSurface } = input

  // 1. Leaf extractors (each reads its own canonical source once)
  const docSources = extractDocSources(rootDir)
  const architecture = extractArchitectureProjection(rootDir)
  const glossaries = extractGlossariesProjection(rootDir, ontology)
  const decisions = extractDecisionsProjection(rootDir)
  const operations = extractOperationsProjection(rootDir, ontology)
  const commandMechanism = extractCommandMechanismProjection(rootDir)
  const designSystem = extractDesignSystemProjection(rootDir)
  const benchmarks = extractBenchmarksProjection(rootDir)
  const workflowBlueprint = extractWorkflowBlueprintProjection(ontology)

  // 2. Composite extractors (zero direct disk I/O or redundant parsing)
  const roadmap = extractRoadmapTimelineProjection(docSources, decisions)
  const homeMap = extractSystemMapHomeProjection({
    docSources,
    architecture,
    ontology,
    glossaries,
    totalOperations: agentSurface.totalOperations,
    byRisk: agentSurface.byRisk,
  })
  const entities = extractEntityHubProjection({
    glossaries,
    ontology,
    operations,
    architecture,
    decisions,
  })
  const landingSummary = extractLandingSummaryProjection({
    benchmarks,
    decisions,
    homeMap,
    agentSurface,
  })

  return {
    architecture,
    glossaries,
    decisions,
    operations,
    commandMechanism,
    designSystem,
    benchmarks,
    workflowBlueprint,
    roadmap,
    homeMap,
    entities,
    landingSummary,
  }
}

export { extractArchitectureProjection }
