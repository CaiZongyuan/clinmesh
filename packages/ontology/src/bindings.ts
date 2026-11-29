import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { z } from 'zod'
import {
  loadOntologySuiteFromDir,
  type LoadedOntologySuite,
  type OntologyParseError,
} from './schema.ts'

export const BindingStatusSchema = z.enum(['implemented', 'planned', 'needs-verification'])
export type BindingStatus = z.infer<typeof BindingStatusSchema>

export const BindingVisibilitySchema = z.enum(['public', 'internal'])
export type BindingVisibility = z.infer<typeof BindingVisibilitySchema>

export const OntologyContextSchema = z.enum([
  'clinical-business',
  'simulation',
  'shared-platform',
])
export type OntologyContext = z.infer<typeof OntologyContextSchema>

export const FhirOwnershipSchema = z.enum([
  'fhir-native',
  'domain-projection',
  'domain-native',
])
export type FhirOwnership = z.infer<typeof FhirOwnershipSchema>

export const SourceAnchorSchema = z
  .object({
    path: z.string().min(1),
    anchor: z.string().min(1).optional(),
    symbol: z.string().min(1).optional(),
    label: z.string().min(1).optional(),
  })
  .strict()
export type SourceAnchor = z.infer<typeof SourceAnchorSchema>

export const UiComponentBindingSchema = z
  .object({
    packageExport: z.string().min(1),
    componentName: z.string().min(1),
    sourcePath: z.string().min(1),
    storyOrFixtureRef: z.string().min(1).optional(),
  })
  .strict()
export type UiComponentBinding = z.infer<typeof UiComponentBindingSchema>

export const ObjectBindingSchema = z
  .object({
    ontologyId: z.string().min(1),
    context: OntologyContextSchema,
    fhirResourceType: z.string().min(1).optional(),
    fhirOwnership: FhirOwnershipSchema,
    status: BindingStatusSchema,
    visibility: BindingVisibilitySchema,
    docRef: SourceAnchorSchema,
    sourceRefs: z.array(SourceAnchorSchema).min(1),
    testRefs: z.array(z.string().min(1)).default([]),
    notes: z.string().optional(),
  })
  .strict()
export type ObjectBinding = z.infer<typeof ObjectBindingSchema>

/**
 * 业务动作绑定：仅声明 ontologyId -> 真实 hisOperationCatalog.id 与文档/源码锚点，
 * roles / risk / mode / cliPath / requirements / handlerOwner / summary 一律在构建/投影期
 * 从 `@clinmesh/contracts/his-operations` 动态合并，绝不手抄。
 */
export const OperationBindingSchema = z
  .object({
    ontologyId: z.string().min(1),
    operationId: z.string().min(1),
    status: BindingStatusSchema,
    visibility: BindingVisibilitySchema,
    docRef: SourceAnchorSchema.optional(),
    sourceRefs: z.array(SourceAnchorSchema).default([]),
    testRefs: z.array(z.string().min(1)).default([]),
    notes: z.string().optional(),
  })
  .strict()
export type OperationBinding = z.infer<typeof OperationBindingSchema>

export const RuleBindingSchema = z
  .object({
    ontologyId: z.string().min(1),
    errorCodes: z.array(z.string().min(1)).default([]),
    status: BindingStatusSchema,
    visibility: BindingVisibilitySchema,
    docRef: SourceAnchorSchema.optional(),
    sourceRefs: z.array(SourceAnchorSchema).default([]),
    testRefs: z.array(z.string().min(1)).default([]),
    notes: z.string().optional(),
  })
  .strict()
export type RuleBinding = z.infer<typeof RuleBindingSchema>

export const EventBindingSchema = z
  .object({
    ontologyId: z.string().min(1),
    outboxKind: z.string().min(1).optional(),
    status: BindingStatusSchema,
    visibility: BindingVisibilitySchema,
    docRef: SourceAnchorSchema.optional(),
    sourceRefs: z.array(SourceAnchorSchema).default([]),
    testRefs: z.array(z.string().min(1)).default([]),
    notes: z.string().optional(),
  })
  .strict()
export type EventBinding = z.infer<typeof EventBindingSchema>

export const AutomationBindingSchema = z
  .object({
    ontologyId: z.string().min(1),
    status: BindingStatusSchema,
    visibility: BindingVisibilitySchema,
    docRef: SourceAnchorSchema.optional(),
    sourceRefs: z.array(SourceAnchorSchema).default([]),
    testRefs: z.array(z.string().min(1)).default([]),
    notes: z.string().optional(),
  })
  .strict()
export type AutomationBinding = z.infer<typeof AutomationBindingSchema>

export const FlowBindingSchema = z
  .object({
    ontologyId: z.string().min(1),
    status: BindingStatusSchema,
    visibility: BindingVisibilitySchema,
    docRef: SourceAnchorSchema.optional(),
    sourceRefs: z.array(SourceAnchorSchema).default([]),
    testRefs: z.array(z.string().min(1)).default([]),
    notes: z.string().optional(),
  })
  .strict()
export type FlowBinding = z.infer<typeof FlowBindingSchema>

export const RoleBindingSchema = z
  .object({
    ontologyId: z.string().min(1),
    roleCode: z.string().min(1),
    abacDimensions: z.array(z.string().min(1)).default([]),
    status: BindingStatusSchema,
    visibility: BindingVisibilitySchema,
    docRef: SourceAnchorSchema.optional(),
    sourceRefs: z.array(SourceAnchorSchema).default([]),
    testRefs: z.array(z.string().min(1)).default([]),
    notes: z.string().optional(),
  })
  .strict()
export type RoleBinding = z.infer<typeof RoleBindingSchema>

export const ScreenBindingSchema = z
  .object({
    ontologyId: z.string().min(1),
    route: z.string().min(1).optional(),
    uiComponents: z.array(UiComponentBindingSchema).default([]),
    status: BindingStatusSchema,
    visibility: BindingVisibilitySchema,
    docRef: SourceAnchorSchema.optional(),
    sourceRefs: z.array(SourceAnchorSchema).default([]),
    testRefs: z.array(z.string().min(1)).default([]),
    notes: z.string().optional(),
  })
  .strict()
export type ScreenBinding = z.infer<typeof ScreenBindingSchema>

export const ClinMeshBindingsSchema = z
  .object({
    version: z.string().default('1.0'),
    domain: z.string().min(1),
    objects: z.array(ObjectBindingSchema).default([]),
    operations: z.array(OperationBindingSchema).default([]),
    rules: z.array(RuleBindingSchema).default([]),
    events: z.array(EventBindingSchema).default([]),
    automations: z.array(AutomationBindingSchema).default([]),
    flows: z.array(FlowBindingSchema).default([]),
    roles: z.array(RoleBindingSchema).default([]),
    screens: z.array(ScreenBindingSchema).default([]),
  })
  .strict()
export type ClinMeshBindings = z.infer<typeof ClinMeshBindingsSchema>

// ─── ActionPlayground Deterministic Synthetic Fixtures ────────────────────────

export const ActionFixtureScenarioKindSchema = z.enum([
  'happy-path',
  'gate-rejection',
  'authorization-rejection',
  'concurrency-conflict',
  'ambiguous-recovery',
])
export type ActionFixtureScenarioKind = z.infer<typeof ActionFixtureScenarioKindSchema>

export const ActionFixtureEffectSchema = z
  .object({
    kind: z.enum(['created', 'updated', 'none']),
    resource: z.string().min(1),
    note: z.string().min(1),
  })
  .strict()
export type ActionFixtureEffect = z.infer<typeof ActionFixtureEffectSchema>

export const ActionFixtureSchema = z
  .object({
    id: z.string().min(1),
    titleZh: z.string().min(1),
    titleEn: z.string().min(1),
    descriptionZh: z.string().min(1),
    behaviorId: z.string().min(1),
    operationId: z.string().min(1),
    scenarioKind: ActionFixtureScenarioKindSchema,
    visibility: BindingVisibilitySchema.default('public'),
    status: BindingStatusSchema.default('implemented'),
    actorContext: z
      .object({
        roleCode: z.string().min(1),
        practitionerLabel: z.string().min(1),
        workspaceId: z.string().min(1),
        epoch: z.string().min(1),
        responsibilityMatch: z.boolean().optional(),
      })
      .strict(),
    preconditions: z.array(z.string().min(1)).default([]),
    request: z
      .object({
        idempotencyKey: z.string().min(8).max(128),
        expectedVersions: z.record(z.string(), z.string()).optional(),
        input: z.record(z.string(), z.unknown()),
      })
      .strict(),
    expectedOutcome: z
      .object({
        httpStatus: z.number().int().min(200).max(599),
        status: z.enum(['succeeded', 'rejected', 'conflict', 'recovered']),
        errorCode: z.string().min(1).optional(),
        reason: z.string().min(1).optional(),
        outcome: z.enum([
          'committed',
          'definitely_not_sent',
          'ambiguous',
          'recovered_from_receipt',
        ]),
        retryable: z.boolean(),
        summaryZh: z.string().min(1),
        effects: z.array(ActionFixtureEffectSchema).default([]),
        recoveryGuidanceZh: z.string().optional(),
        sampleResponse: z.record(z.string(), z.unknown()),
      })
      .strict(),
    relatedRuleIds: z.array(z.string().min(1)).default([]),
    sourceTestRef: z.string().min(1),
  })
  .strict()
export type ActionFixture = z.infer<typeof ActionFixtureSchema>

export const ActionFixturesDocumentSchema = z
  .object({
    version: z.string().default('1.0'),
    domain: z.string().min(1),
    fixtures: z.array(ActionFixtureSchema).default([]),
  })
  .strict()
export type ActionFixturesDocument = z.infer<typeof ActionFixturesDocumentSchema>

export const BINDINGS_FILE_NAME = 'bindings.yaml'
export const ACTION_FIXTURES_FILE_NAME = 'action-fixtures.yaml'

export function parseBindingsYaml(yamlText: string): ClinMeshBindings {
  const raw: unknown = parseYaml(yamlText)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid bindings.yaml object')
  }
  return ClinMeshBindingsSchema.parse(raw)
}

export function parseActionFixturesYaml(yamlText: string): ActionFixturesDocument {
  const raw: unknown = parseYaml(yamlText)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid action-fixtures.yaml object')
  }
  return ActionFixturesDocumentSchema.parse(raw)
}

export function loadBindingsFromFile(filePath: string): ClinMeshBindings {
  return parseBindingsYaml(readFileSync(filePath, 'utf8'))
}

export function loadActionFixturesFromFile(filePath: string): ActionFixturesDocument {
  return parseActionFixturesYaml(readFileSync(filePath, 'utf8'))
}

export interface LoadedClinMeshOntologyPackage extends LoadedOntologySuite {
  readonly bindings?: ClinMeshBindings | undefined
  readonly actionFixtures?: ActionFixturesDocument | undefined
  readonly bindingParseErrors: readonly { readonly filePath: string; readonly message: string }[]
}

export function loadClinMeshOntologyPackage(dir: string): LoadedClinMeshOntologyPackage {
  const base = loadOntologySuiteFromDir(dir)
  const absDir = resolve(dir)
  const bindingParseErrors: { filePath: string; message: string }[] = []

  let bindings: ClinMeshBindings | undefined
  const bindingsPath = resolve(absDir, BINDINGS_FILE_NAME)
  if (existsSync(bindingsPath)) {
    try {
      bindings = loadBindingsFromFile(bindingsPath)
    } catch (error) {
      bindingParseErrors.push({
        filePath: BINDINGS_FILE_NAME,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  let actionFixtures: ActionFixturesDocument | undefined
  const fixturesPath = resolve(absDir, ACTION_FIXTURES_FILE_NAME)
  if (existsSync(fixturesPath)) {
    try {
      actionFixtures = loadActionFixturesFromFile(fixturesPath)
    } catch (error) {
      bindingParseErrors.push({
        filePath: ACTION_FIXTURES_FILE_NAME,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const combinedParseErrors: OntologyParseError[] = [...base.parseErrors]

  return {
    ...base,
    parseErrors: combinedParseErrors,
    bindings,
    actionFixtures,
    bindingParseErrors,
  }
}
