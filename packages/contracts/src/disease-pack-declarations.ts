import { z } from 'zod'
import { clinicalFactSubjectKindSchema } from './clinical-fact-ledger.ts'
import { operatorSafetyTightenDirectionSchema } from './disease-pack-operators.ts'
import {
  diseasePackSlugSchema,
  diseasePackTriggerAnchorsSchema,
  diseasePackTriggerNodeSchema,
} from './disease-pack-triggers.ts'
import {
  knowledgeAnchorCitationSchema,
  type KnowledgeAnchorCitation,
  type KnowledgeSnapshot,
} from './knowledge-claims.ts'

const nonEmptyText = z.string().trim().min(1).max(1000)
const boundedCode = z.string().trim().min(1).max(128)
const boundedVersion = z.string().trim().min(1).max(64)

export const diseasePackCandidateFactVersionSchema = z.object({
  factId: z.string().min(1),
  recordId: z.string().min(1),
  recordType: z.string().min(1),
  recordVersion: z.string().min(1),
  sourceSystemId: z.string().min(1),
}).strict()

const candidateConditionSchema = z.object({
  id: boundedCode,
  descriptionZh: z.string().min(1),
  basedOnFactVersions: z.array(diseasePackCandidateFactVersionSchema),
}).strict()

export const diseasePackTriggerCandidateSchema = z.object({
  packId: diseasePackSlugSchema,
  version: boundedVersion,
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  matchedTriggerIds: z.array(boundedCode).min(1),
  basis: z.array(z.object({
    kind: z.enum(['concept-code', 'chief-complaint', 'fact']),
    inputCode: boundedCode,
    matchedCode: boundedCode,
    triggerId: boundedCode,
    factId: z.string().min(1).optional(),
    term: z.string().min(1).optional(),
  }).strict()),
  evaluation: z.object({
    status: z.enum(['candidate-only', 'applicable', 'not-triggered', 'inapplicable']),
    evaluatedAsOf: z.iso.datetime({ offset: true }),
    subject: z.object({
      patientId: z.string().min(1),
      subjectId: z.string().min(1),
      subjectKind: clinicalFactSubjectKindSchema,
    }).strict().nullable(),
    matchedTriggerIds: z.array(boundedCode),
    matchedInapplicableIds: z.array(boundedCode),
    matchedTriggers: z.array(candidateConditionSchema),
    matchedInapplicables: z.array(candidateConditionSchema),
    basedOnFactVersions: z.array(diseasePackCandidateFactVersionSchema),
  }).strict(),
}).strict()
export type DiseasePackTriggerCandidate = z.infer<typeof diseasePackTriggerCandidateSchema>

// ── Shared ASCII Word-Boundary Term Matching Helpers ─────────────────────────

export const ASCII_TERM_ONLY_RE = /^[A-Za-z0-9][A-Za-z0-9\s/_.-]*$/

export function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 以大小写不敏感的 ASCII 词边界检查文本中是否包含独立词项。 */
export function matchesAsciiWordBoundaryTerm(text: string, term: string): boolean {
  const trimmed = term.trim()
  if (trimmed.length === 0) return false
  const boundaryRe = new RegExp(`(?<![A-Za-z0-9])${escapeRegexLiteral(trimmed)}(?![A-Za-z0-9])`, 'i')
  return boundaryRe.test(text)
}

// ── Manifest additions: applicability, relations, exclusiveSlots ─────────────

export const diseasePackAutoActivateOnSchema = z.object({
  completedProcedureCodePrefixes: z.array(boundedCode).max(64).default([]),
  confirmedDiagnosisCodePrefixes: z.array(boundedCode).max(64).default([]),
  hospitalEnrollmentTags: z.array(boundedCode).max(64).default([]),
}).strict()
export type DiseasePackAutoActivateOn = z.infer<typeof diseasePackAutoActivateOnSchema>

export const diseasePackApplicabilitySchema = z.object({
  autoActivateOn: diseasePackAutoActivateOnSchema.default({
    completedProcedureCodePrefixes: [],
    confirmedDiagnosisCodePrefixes: [],
    hospitalEnrollmentTags: [],
  }),
  departmentCodes: z.array(boundedCode).max(64).default([]),
  specialtyClinicCodes: z.array(boundedCode).max(64).default([]),
}).strict()
export type DiseasePackApplicability = z.infer<typeof diseasePackApplicabilitySchema>

export const DEFAULT_DISEASE_PACK_APPLICABILITY: DiseasePackApplicability = Object.freeze({
  autoActivateOn: Object.freeze({
    completedProcedureCodePrefixes: [],
    confirmedDiagnosisCodePrefixes: [],
    hospitalEnrollmentTags: [],
  }),
  departmentCodes: [],
  specialtyClinicCodes: [],
}) as DiseasePackApplicability

export const DISEASE_PACK_RELATION_KINDS = [
  'more-specific-than',
  'composed-of',
] as const
export const diseasePackRelationKindSchema = z.enum(DISEASE_PACK_RELATION_KINDS)
export type DiseasePackRelationKind = z.infer<typeof diseasePackRelationKindSchema>

export const diseasePackRelationSchema = z.object({
  kind: diseasePackRelationKindSchema,
  targetPackId: diseasePackSlugSchema,
}).strict()
export type DiseasePackRelation = z.infer<typeof diseasePackRelationSchema>

export const DISEASE_PACK_EXCLUSIVE_SLOTS = [
  'stages-and-pathway',
  'order-sets',
  'primary-follow-up-protocol',
] as const
export const diseasePackExclusiveSlotSchema = z.enum(DISEASE_PACK_EXCLUSIVE_SLOTS)
export type DiseasePackExclusiveSlot = z.infer<typeof diseasePackExclusiveSlotSchema>

// ── Section 1: Pre-visit Questions (data/pre-visit-questions.json) ───────────

export const preVisitMappedPresenceSchema = z.enum(['present', 'absent', 'unknown'])
export type PreVisitMappedPresence = z.infer<typeof preVisitMappedPresenceSchema>

export const preVisitUnknownKindSchema = z.enum(['cannot-recall', 'not-tested'])
export type PreVisitUnknownKind = z.infer<typeof preVisitUnknownKindSchema>

export const preVisitVisitKindSchema = z.enum(['first-visit', 'follow-up'])
export type PreVisitVisitKind = z.infer<typeof preVisitVisitKindSchema>

export const preVisitQuickOptionSchema = z.object({
  id: diseasePackSlugSchema,
  labelZh: nonEmptyText,
  mappedPresence: preVisitMappedPresenceSchema,
  unknownKind: preVisitUnknownKindSchema.optional(),
}).strict().superRefine((option, ctx) => {
  if (option.unknownKind !== undefined && option.mappedPresence !== 'unknown') {
    ctx.addIssue({
      code: 'custom',
      message: `Quick option '${option.id}' declares unknownKind '${option.unknownKind}' but mappedPresence is '${option.mappedPresence}'`,
      path: ['unknownKind'],
    })
  }
  const hasCannotRecallLabel = option.labelZh.includes('记不清')
  const hasNotTestedLabel = option.labelZh.includes('没查过')
  if (hasCannotRecallLabel && hasNotTestedLabel) {
    ctx.addIssue({
      code: 'custom',
      message: `Quick option '${option.id}' cannot combine both "记不清" and "没查过" into a single option`,
      path: ['labelZh'],
    })
  }
  if (option.unknownKind === 'cannot-recall' && !hasCannotRecallLabel) {
    ctx.addIssue({
      code: 'custom',
      message: `Quick option '${option.id}' with unknownKind 'cannot-recall' must explicitly indicate "记不清" in labelZh`,
      path: ['labelZh'],
    })
  }
  if (option.unknownKind === 'not-tested' && !hasNotTestedLabel) {
    ctx.addIssue({
      code: 'custom',
      message: `Quick option '${option.id}' with unknownKind 'not-tested' must explicitly indicate "没查过" in labelZh`,
      path: ['labelZh'],
    })
  }
})
export type PreVisitQuickOption = z.infer<typeof preVisitQuickOptionSchema>

export const diseasePackPreVisitQuestionSchema = z.object({
  conceptCode: boundedCode,
  id: diseasePackSlugSchema,
  promptZh: nonEmptyText,
  quickOptions: z.array(preVisitQuickOptionSchema).min(2).max(16),
  triggerAnchors: diseasePackTriggerAnchorsSchema,
  visitKinds: z.array(preVisitVisitKindSchema).min(1).max(2),
}).strict().superRefine((question, ctx) => {
  const seenOptionIds = new Set<string>()
  let cannotRecallCount = 0
  let notTestedCount = 0
  for (const option of question.quickOptions) {
    if (seenOptionIds.has(option.id)) {
      ctx.addIssue({
        code: 'custom',
        message: `Duplicate quick option id '${option.id}' in pre-visit question '${question.id}'`,
        path: ['quickOptions'],
      })
    }
    seenOptionIds.add(option.id)
    if (option.mappedPresence === 'unknown') {
      if (option.unknownKind === 'cannot-recall') {
        cannotRecallCount += 1
      } else if (option.unknownKind === 'not-tested') {
        notTestedCount += 1
      }
    }
  }
  if (cannotRecallCount !== 1) {
    ctx.addIssue({
      code: 'custom',
      message: `Pre-visit question '${question.id}' quickOptions must include exactly one independent "记不清" (unknownKind='cannot-recall') unknown option (found ${cannotRecallCount})`,
      path: ['quickOptions'],
    })
  }
  if (notTestedCount !== 1) {
    ctx.addIssue({
      code: 'custom',
      message: `Pre-visit question '${question.id}' quickOptions must include exactly one independent "没查过" (unknownKind='not-tested') unknown option (found ${notTestedCount})`,
      path: ['quickOptions'],
    })
  }
  if (new Set(question.visitKinds).size !== question.visitKinds.length) {
    ctx.addIssue({
      code: 'custom',
      message: `Pre-visit question '${question.id}' contains duplicate visitKinds`,
      path: ['visitKinds'],
    })
  }
})
export type DiseasePackPreVisitQuestion = z.infer<typeof diseasePackPreVisitQuestionSchema>

export const diseasePackPreVisitQuestionsSectionSchema = z.object({
  preVisitQuestions: z.array(diseasePackPreVisitQuestionSchema).max(64),
}).strict()

// ── Section 2: Follow-up Protocols (data/follow-up-protocols.json) ───────────

export const followUpCollectionItemKindSchema = z.enum([
  'symptom-question',
  'measurement',
  'medication-adherence',
])
export type FollowUpCollectionItemKind = z.infer<typeof followUpCollectionItemKindSchema>

export const followUpCollectionItemSchema = z.object({
  conceptCode: boundedCode,
  id: diseasePackSlugSchema,
  kind: followUpCollectionItemKindSchema,
  labelZh: nonEmptyText,
  required: z.boolean().default(true),
  unit: z.string().trim().min(1).max(64).optional(),
}).strict()
export type FollowUpCollectionItem = z.infer<typeof followUpCollectionItemSchema>

export const followUpCandidateTimepointSchema = z.object({
  collectionItems: z.array(followUpCollectionItemSchema).min(1).max(32),
  id: diseasePackSlugSchema,
  labelZh: nonEmptyText,
  offsetDays: z.number().int().min(0).max(3650),
  windowAfterDays: z.number().int().min(0).max(180),
  windowBeforeDays: z.number().int().min(0).max(180),
}).strict().superRefine((timepoint, ctx) => {
  const seenItemIds = new Set<string>()
  for (const item of timepoint.collectionItems) {
    if (seenItemIds.has(item.id)) {
      ctx.addIssue({
        code: 'custom',
        message: `Duplicate collectionItem id '${item.id}' in follow-up timepoint '${timepoint.id}'`,
        path: ['collectionItems'],
      })
    }
    seenItemIds.add(item.id)
  }
})
export type FollowUpCandidateTimepoint = z.infer<typeof followUpCandidateTimepointSchema>

export const followUpDerivedInputSchema = z.object({
  id: diseasePackSlugSchema,
  labelZh: nonEmptyText,
  operatorId: diseasePackSlugSchema,
  operatorVersion: z.number().int().positive(),
  outputConceptCode: boundedCode,
  sourceCollectionConceptCodes: z.array(boundedCode).min(1).max(16),
  unit: z.string().trim().min(1).max(64).optional(),
}).strict()
export type FollowUpDerivedInput = z.infer<typeof followUpDerivedInputSchema>

export const followUpEducationNodeSchema = z.object({
  id: diseasePackSlugSchema,
  summaryZh: nonEmptyText,
  timepointIds: z.array(diseasePackSlugSchema).min(1).max(32),
  titleZh: nonEmptyText,
  topicCode: boundedCode,
}).strict()
export type FollowUpEducationNode = z.infer<typeof followUpEducationNodeSchema>

export const followUpAbnormalitySeveritySchema = z.enum([
  'urgent-red-flag',
  'same-day-manual',
  'routine',
])
export type FollowUpAbnormalitySeverity = z.infer<typeof followUpAbnormalitySeveritySchema>

export const followUpAbnormalityOperatorSchema = z.enum([
  'eq',
  'lt',
  'lte',
  'gt',
  'gte',
  'present',
  'absent',
  'non-adherent',
  'discontinuation-inquiry',
])
export type FollowUpAbnormalityOperator = z.infer<typeof followUpAbnormalityOperatorSchema>

export const followUpAbnormalityRuleInputSourceSchema = z.discriminatedUnion('kind', [
  z.object({
    collectionItemIds: z.array(diseasePackSlugSchema).min(1).max(32),
    kind: z.literal('collection-items'),
  }).strict(),
  z.object({
    derivedInputId: diseasePackSlugSchema,
    kind: z.literal('derived-input'),
  }).strict(),
])
export type FollowUpAbnormalityRuleInputSource = z.infer<typeof followUpAbnormalityRuleInputSourceSchema>

export const followUpAbnormalityRuleSchema = z.object({
  conceptCode: boundedCode,
  id: diseasePackSlugSchema,
  inputSource: followUpAbnormalityRuleInputSourceSchema,
  operator: followUpAbnormalityOperatorSchema,
  rationaleZh: nonEmptyText,
  severity: followUpAbnormalitySeveritySchema,
  thresholdValue: z.union([
    z.number().finite(),
    z.string().trim().min(1).max(128),
    z.boolean(),
  ]).optional(),
  unit: z.string().trim().min(1).max(64).optional(),
}).strict().superRefine((rule, ctx) => {
  if (
    (rule.operator === 'lt' || rule.operator === 'lte' || rule.operator === 'gt' || rule.operator === 'gte')
    && typeof rule.thresholdValue !== 'number'
  ) {
    ctx.addIssue({
      code: 'custom',
      message: `Abnormality rule '${rule.id}' with operator '${rule.operator}' requires a finite numeric thresholdValue`,
      path: ['thresholdValue'],
    })
  }
  if (rule.operator === 'eq' && rule.thresholdValue === undefined) {
    ctx.addIssue({
      code: 'custom',
      message: `Abnormality rule '${rule.id}' with operator 'eq' requires thresholdValue`,
      path: ['thresholdValue'],
    })
  }
})
export type FollowUpAbnormalityRule = z.infer<typeof followUpAbnormalityRuleSchema>

export const followUpEscalationThresholdSchema = z.object({
  consecutiveCount: z.number().int().positive().max(30).default(1),
  descriptionZh: nonEmptyText,
  id: diseasePackSlugSchema,
  targetAction: z.enum([
    'immediate-emergency-referral',
    'same-day-clinician-review',
    'in-person-visit-upgrade',
    'specialist-referral',
  ]),
  triggerSeverity: followUpAbnormalitySeveritySchema,
  withinDays: z.number().int().positive().max(365).optional(),
}).strict()
export type FollowUpEscalationThreshold = z.infer<typeof followUpEscalationThresholdSchema>

export const followUpExitConditionSchema = z.object({
  condition: diseasePackTriggerNodeSchema.optional(),
  descriptionZh: nonEmptyText,
  id: diseasePackSlugSchema,
  kind: z.enum([
    'completed-schedule',
    'clinical-stability',
    'clinical-trigger',
    'patient-withdrawal',
    'transfer-of-care',
  ]),
}).strict()
export type FollowUpExitCondition = z.infer<typeof followUpExitConditionSchema>

export const followUpReferralConditionSchema = z.object({
  condition: diseasePackTriggerNodeSchema.optional(),
  descriptionZh: nonEmptyText,
  id: diseasePackSlugSchema,
  targetDepartmentCode: boundedCode.optional(),
  targetSpecialty: diseasePackSlugSchema,
  urgency: z.enum(['emergency', 'urgent', 'routine']),
}).strict()
export type FollowUpReferralCondition = z.infer<typeof followUpReferralConditionSchema>

export const diseasePackFollowUpProtocolSchema = z.object({
  abnormalityRules: z.array(followUpAbnormalityRuleSchema).min(1).max(64),
  applicableStageIds: z.array(diseasePackSlugSchema).min(1).max(16),
  candidateTimepoints: z.array(followUpCandidateTimepointSchema).min(1).max(32),
  derivedInputs: z.array(followUpDerivedInputSchema).max(32).default([]),
  educationNodes: z.array(followUpEducationNodeSchema).max(32).default([]),
  escalationThresholds: z.array(followUpEscalationThresholdSchema).min(1).max(32),
  exitConditions: z.array(followUpExitConditionSchema).min(1).max(16),
  id: diseasePackSlugSchema,
  mandatoryInPersonTimepointIds: z.array(diseasePackSlugSchema).max(32).default([]),
  referralConditions: z.array(followUpReferralConditionSchema).min(1).max(16),
  titleZh: nonEmptyText,
  version: boundedVersion,
}).strict().superRefine((protocol, ctx) => {
  const timepointIds = new Set<string>()
  const collectionItemById = new Map<string, FollowUpCollectionItem>()
  const collectedConceptCodes = new Set<string>()
  for (const tp of protocol.candidateTimepoints) {
    if (timepointIds.has(tp.id)) {
      ctx.addIssue({
        code: 'custom',
        message: `Duplicate candidateTimepoint id '${tp.id}' in follow-up protocol '${protocol.id}'`,
        path: ['candidateTimepoints'],
      })
    }
    timepointIds.add(tp.id)
    for (const item of tp.collectionItems) {
      if (collectionItemById.has(item.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate collectionItem id '${item.id}' across timepoints in follow-up protocol '${protocol.id}'`,
          path: ['candidateTimepoints'],
        })
      }
      collectionItemById.set(item.id, item)
      collectedConceptCodes.add(item.conceptCode)
    }
  }

  const derivedInputById = new Map<string, FollowUpDerivedInput>()
  for (let index = 0; index < protocol.derivedInputs.length; index += 1) {
    const derived = protocol.derivedInputs[index]!
    if (derivedInputById.has(derived.id)) {
      ctx.addIssue({
        code: 'custom',
        message: `Duplicate derivedInput id '${derived.id}' in follow-up protocol '${protocol.id}'`,
        path: ['derivedInputs', index, 'id'],
      })
    }
    derivedInputById.set(derived.id, derived)
    for (const sourceCode of derived.sourceCollectionConceptCodes) {
      if (!collectedConceptCodes.has(sourceCode)) {
        ctx.addIssue({
          code: 'custom',
          message: `Derived input '${derived.id}' requires source concept '${sourceCode}' which is not collected by any candidateTimepoint`,
          path: ['derivedInputs', index, 'sourceCollectionConceptCodes'],
        })
      }
    }
  }

  for (const mandatoryId of protocol.mandatoryInPersonTimepointIds) {
    if (!timepointIds.has(mandatoryId)) {
      ctx.addIssue({
        code: 'custom',
        message: `mandatoryInPersonTimepointIds references unknown timepoint '${mandatoryId}' in protocol '${protocol.id}'`,
        path: ['mandatoryInPersonTimepointIds'],
      })
    }
  }
  if (new Set(protocol.mandatoryInPersonTimepointIds).size !== protocol.mandatoryInPersonTimepointIds.length) {
    ctx.addIssue({
      code: 'custom',
      message: `Duplicate timepoint ids in mandatoryInPersonTimepointIds of protocol '${protocol.id}'`,
      path: ['mandatoryInPersonTimepointIds'],
    })
  }

  for (const edu of protocol.educationNodes) {
    for (const tpId of edu.timepointIds) {
      if (!timepointIds.has(tpId)) {
        ctx.addIssue({
          code: 'custom',
          message: `Education node '${edu.id}' references unknown timepoint '${tpId}' in protocol '${protocol.id}'`,
          path: ['educationNodes'],
        })
      }
    }
  }

  const seenRuleIds = new Set<string>()
  for (let index = 0; index < protocol.abnormalityRules.length; index += 1) {
    const rule = protocol.abnormalityRules[index]!
    if (seenRuleIds.has(rule.id)) {
      ctx.addIssue({
        code: 'custom',
        message: `Duplicate abnormalityRule id '${rule.id}' in follow-up protocol '${protocol.id}'`,
        path: ['abnormalityRules', index, 'id'],
      })
    }
    seenRuleIds.add(rule.id)

    if (rule.inputSource.kind === 'collection-items') {
      const seenRefIds = new Set<string>()
      for (const refId of rule.inputSource.collectionItemIds) {
        if (seenRefIds.has(refId)) {
          ctx.addIssue({
            code: 'custom',
            message: `Abnormality rule '${rule.id}' lists duplicate collectionItemId '${refId}'`,
            path: ['abnormalityRules', index, 'inputSource', 'collectionItemIds'],
          })
          continue
        }
        seenRefIds.add(refId)
        const item = collectionItemById.get(refId)
        if (item === undefined) {
          ctx.addIssue({
            code: 'custom',
            message: `Abnormality rule '${rule.id}' references unknown collectionItemId '${refId}' in protocol '${protocol.id}'`,
            path: ['abnormalityRules', index, 'inputSource', 'collectionItemIds'],
          })
          continue
        }
        if (item.conceptCode !== rule.conceptCode) {
          ctx.addIssue({
            code: 'custom',
            message: `Abnormality rule '${rule.id}' conceptCode '${rule.conceptCode}' does not match collectionItem '${refId}' conceptCode '${item.conceptCode}'`,
            path: ['abnormalityRules', index, 'conceptCode'],
          })
        }
      }
    } else {
      const derived = derivedInputById.get(rule.inputSource.derivedInputId)
      if (derived === undefined) {
        ctx.addIssue({
          code: 'custom',
          message: `Abnormality rule '${rule.id}' references unknown derivedInputId '${rule.inputSource.derivedInputId}' in protocol '${protocol.id}'`,
          path: ['abnormalityRules', index, 'inputSource', 'derivedInputId'],
        })
      } else if (derived.outputConceptCode !== rule.conceptCode) {
        ctx.addIssue({
          code: 'custom',
          message: `Abnormality rule '${rule.id}' conceptCode '${rule.conceptCode}' does not match derivedInput '${derived.id}' outputConceptCode '${derived.outputConceptCode}'`,
          path: ['abnormalityRules', index, 'conceptCode'],
        })
      }
    }
  }
})
export type DiseasePackFollowUpProtocol = z.infer<typeof diseasePackFollowUpProtocolSchema>

export const diseasePackFollowUpProtocolsSectionSchema = z.object({
  followUpProtocols: z.array(diseasePackFollowUpProtocolSchema).max(16),
}).strict()

// ── Section 3: Summary Blocks (data/summary-blocks.json) ─────────────────────

export const summaryBlockOperatorRefSchema = z.object({
  labelZh: nonEmptyText,
  missingLabelZh: nonEmptyText,
  operatorId: diseasePackSlugSchema,
  version: z.number().int().positive(),
}).strict()

export const summaryBlockMetricInputSchema = z.object({
  conceptCode: boundedCode,
  labelZh: nonEmptyText,
  maxAgeDays: z.number().int().positive().max(3650).optional(),
  missingLabelZh: nonEmptyText,
  unit: z.string().trim().min(1).max(64).optional(),
}).strict()

export const keyMetricsAndScoresSummaryBlockSchema = z.object({
  descriptionZh: nonEmptyText.optional(),
  displayOrder: z.number().int().nonnegative().optional(),
  id: diseasePackSlugSchema,
  kind: z.literal('key-metrics-and-scores'),
  metrics: z.array(summaryBlockMetricInputSchema).max(32).default([]),
  missingDisplayPolicy: z.object({
    defaultMissingTextZh: nonEmptyText,
    showMissingInputs: z.literal(true),
  }).strict(),
  operatorRefs: z.array(summaryBlockOperatorRefSchema).max(16).default([]),
  titleZh: nonEmptyText,
}).strict().superRefine((block, ctx) => {
  if (block.metrics.length === 0 && block.operatorRefs.length === 0) {
    ctx.addIssue({
      code: 'custom',
      message: `Summary block '${block.id}' must declare at least one metric or operatorRef`,
      path: ['metrics'],
    })
  }
})

export const multiTimepointTrendSummaryBlockSchema = z.object({
  conceptCode: boundedCode,
  descriptionZh: nonEmptyText.optional(),
  displayOrder: z.number().int().nonnegative().optional(),
  id: diseasePackSlugSchema,
  kind: z.literal('multi-timepoint-trend'),
  labelZh: nonEmptyText,
  minPoints: z.number().int().min(2).max(100).default(2),
  missingLabelZh: nonEmptyText,
  titleZh: nonEmptyText,
  trendOperatorRef: z.object({
    operatorId: diseasePackSlugSchema,
    version: z.number().int().positive(),
  }).strict().optional(),
  unit: z.string().trim().min(1).max(64).optional(),
  windowDays: z.number().int().positive().max(3650),
}).strict()

export const crossPeriodLesionComparisonSummaryBlockSchema = z.object({
  comparisonAttributes: z.array(z.object({
    attributeCode: boundedCode,
    labelZh: nonEmptyText,
    unit: z.string().trim().min(1).max(64).optional(),
  }).strict()).min(1).max(32),
  correspondenceOperatorRef: z.object({
    operatorId: diseasePackSlugSchema,
    version: z.number().int().positive(),
  }).strict().optional(),
  descriptionZh: nonEmptyText.optional(),
  displayOrder: z.number().int().nonnegative().optional(),
  id: diseasePackSlugSchema,
  kind: z.literal('cross-period-lesion-comparison'),
  lesionCategory: boundedCode,
  missingLabelZh: nonEmptyText,
  titleZh: nonEmptyText,
}).strict()

export const diseasePackSummaryBlockSchema = z.discriminatedUnion('kind', [
  keyMetricsAndScoresSummaryBlockSchema,
  multiTimepointTrendSummaryBlockSchema,
  crossPeriodLesionComparisonSummaryBlockSchema,
])
export type DiseasePackSummaryBlock = z.infer<typeof diseasePackSummaryBlockSchema>

export const diseasePackSummaryBlocksSectionSchema = z.object({
  summaryBlocks: z.array(diseasePackSummaryBlockSchema).max(32),
}).strict()

// ── Section 4: Safety Declarations (data/safety-declarations.json) ───────────

const safetyDeclarationCommonFields = {
  anchor: knowledgeAnchorCitationSchema,
  applicabilityCondition: diseasePackTriggerNodeSchema,
  citationClaimId: z.string().trim().min(1).max(128),
  id: diseasePackSlugSchema,
  rationaleZh: nonEmptyText,
}

export const safetyContraindicationDeclarationSchema = z.object({
  ...safetyDeclarationCommonFields,
  kind: z.literal('contraindication'),
  severity: z.enum(['absolute', 'relative']),
  targetConceptCodes: z.array(boundedCode).min(1).max(32),
}).strict()

export const safetyForbiddenActionDeclarationSchema = z.object({
  ...safetyDeclarationCommonFields,
  actionCode: boundedCode,
  kind: z.literal('forbidden-action'),
}).strict()

export const safetyRedLineThresholdDeclarationSchema = z.object({
  ...safetyDeclarationCommonFields,
  conceptCode: boundedCode,
  kind: z.literal('red-line-threshold'),
  operator: z.enum(['lt', 'lte', 'gt', 'gte']),
  thresholdValue: z.number().finite(),
  tightenDirection: operatorSafetyTightenDirectionSchema,
  unit: z.string().trim().min(1).max(64),
}).strict()

export const safetyNumericTargetDeclarationSchema = z.object({
  ...safetyDeclarationCommonFields,
  conceptCode: boundedCode,
  kind: z.literal('numeric-target'),
  labelZh: nonEmptyText,
  operator: z.enum(['lt', 'lte', 'gt', 'gte']),
  targetValue: z.number().finite(),
  tightenDirection: operatorSafetyTightenDirectionSchema,
  unit: z.string().trim().min(1).max(64),
}).strict()

export const diseasePackSafetyDeclarationSchema = z.discriminatedUnion('kind', [
  safetyContraindicationDeclarationSchema,
  safetyForbiddenActionDeclarationSchema,
  safetyRedLineThresholdDeclarationSchema,
  safetyNumericTargetDeclarationSchema,
])
export type DiseasePackSafetyDeclaration = z.infer<typeof diseasePackSafetyDeclarationSchema>

export const diseasePackSafetyDeclarationsSectionSchema = z.object({
  safetyDeclarations: z.array(diseasePackSafetyDeclarationSchema).max(128),
}).strict()

// ── Cross-Section Validation Helpers ─────────────────────────────────────────

const PACK_TITLE_SUFFIX_RE = /(?:识别专病包|用药专病包|专病包|识别包|路径|管理)$/u
const ZH_DISEASE_TYPE_PREFIX_RE = /^(?:[0-9A-Za-z]+|[一二三四五]|[ⅠⅡⅢⅣ])\s*型\s*/u
const ZH_DISEASE_NOUN_RE = /(?:(?:[0-9A-Za-z]+|[一二三四五])\s*型\s*)?[\u4e00-\u9fff]{1,12}?(?:综合征|血症|结节|肿瘤|梗死|病|症|癌)/gu
const ZH_PURE_DISEASE_NOUN_RE = /[\u4e00-\u9fff]{2,12}?(?:综合征|血症|结节|肿瘤|梗死|病|症|癌)/gu

function addNormalizedTerm(target: Set<string>, raw: string): void {
  const trimmed = raw.trim()
  if (trimmed.length < 2) return
  if (ASCII_TERM_ONLY_RE.test(trimmed)) {
    target.add(trimmed)
    return
  }
  target.add(trimmed)
  const compact = trimmed.replace(/\s+/g, '')
  if (compact.length >= 2) {
    target.add(compact)
  }
}

export interface DiagnosisVocabularyTermSource {
  readonly displayEn?: string | undefined
  readonly displayZh: string
  readonly synonyms: readonly string[]
}

/**
 * 从包标题、识别卡病名以及本包自身的诊断类词表节点（展示名与同义词）确定性提取
 * 禁止出现在诊前追问问句与快捷选项中的病名/标题词项；症状类词表节点不纳入禁用列表。
 */
export function extractPackForbiddenDiseaseNameTerms(input: {
  readonly diagnosisVocabularyNodes?: readonly DiagnosisVocabularyTermSource[] | undefined
  readonly recognitionDiseaseNameZh?: string | undefined
  readonly recognitionTitleZh?: string | undefined
  readonly titleEn: string
  readonly titleZh: string
}): readonly string[] {
  const terms = new Set<string>()
  const zhSources = [
    input.titleZh,
    input.recognitionDiseaseNameZh,
    input.recognitionTitleZh,
  ].filter((value): value is string => value !== undefined && value.trim().length > 0)

  for (const rawSource of zhSources) {
    const source = rawSource.trim()
    addNormalizedTerm(terms, source)

    const withoutParens = source.replace(/[（(][^）)]*[）)]/gu, '').trim()
    const strippedSuffix = withoutParens.replace(PACK_TITLE_SUFFIX_RE, '').trim()
    addNormalizedTerm(terms, withoutParens)
    addNormalizedTerm(terms, strippedSuffix)

    for (const parenMatch of source.matchAll(/[（(]([^）)]+)[）)]/gu)) {
      const inner = parenMatch[1]?.trim()
      if (inner !== undefined && inner.length >= 2) {
        addNormalizedTerm(terms, inner)
      }
    }

    for (const segment of strippedSuffix.split(/[与及和、/]/u)) {
      const cleaned = segment.trim().replace(PACK_TITLE_SUFFIX_RE, '').trim()
      if (cleaned.length >= 2) {
        addNormalizedTerm(terms, cleaned)
      }
    }

    const withoutTypePrefix = strippedSuffix.replace(ZH_DISEASE_TYPE_PREFIX_RE, '')
    for (const candidateText of [strippedSuffix, withoutTypePrefix]) {
      for (const nounMatch of candidateText.matchAll(ZH_DISEASE_NOUN_RE)) {
        const noun = nounMatch[0]?.trim()
        if (noun !== undefined && noun.length >= 2) {
          addNormalizedTerm(terms, noun)
          const bare = noun.replace(ZH_DISEASE_TYPE_PREFIX_RE, '').trim()
          if (bare.length >= 2) {
            addNormalizedTerm(terms, bare)
          }
        }
      }
      for (const nounMatch of candidateText.matchAll(ZH_PURE_DISEASE_NOUN_RE)) {
        const noun = nounMatch[0]?.trim()
        if (noun !== undefined && noun.length >= 2) {
          addNormalizedTerm(terms, noun)
        }
      }
    }
  }

  for (const node of input.diagnosisVocabularyNodes ?? []) {
    addNormalizedTerm(terms, node.displayZh)
    if (node.displayEn !== undefined) {
      addNormalizedTerm(terms, node.displayEn)
    }
    for (const synonym of node.synonyms) {
      addNormalizedTerm(terms, synonym)
    }
  }

  const enTitle = input.titleEn.trim()
  if (enTitle.length >= 4) {
    addNormalizedTerm(terms, enTitle)
    const enStripped = enTitle.replace(/\s+(?:Recognition\s+Pack|Pathway|Pack|Care)$/i, '').trim()
    if (enStripped.length >= 4) {
      addNormalizedTerm(terms, enStripped)
      for (const part of enStripped.split(/[&/]/)) {
        const cleaned = part.trim()
        if (cleaned.length >= 4) {
          addNormalizedTerm(terms, cleaned)
        }
      }
    }
  }

  return [...terms].sort((a, b) => b.length - a.length)
}

/** 检查诊前问句或快捷选项文案是否泄露本包病名、标题或识别卡病名，命中时返回命中的禁用词。 */
export function findPreVisitDiseaseNameLeak(
  text: string,
  forbiddenTerms: readonly string[],
): string | undefined {
  const normalizedText = text.trim()
  const compactText = normalizedText.replace(/\s+/g, '')
  for (const term of forbiddenTerms) {
    if (ASCII_TERM_ONLY_RE.test(term)) {
      if (matchesAsciiWordBoundaryTerm(normalizedText, term)) {
        return term
      }
      continue
    }
    const compactTerm = term.replace(/\s+/g, '')
    if (normalizedText.includes(term) || compactText.includes(compactTerm)) {
      return term
    }
  }
  return undefined
}

/** 校验安全声明的引文锚点是否与所引用的包内知识主张锚点逐项一致。 */
export function doesSafetyDeclarationAnchorMatchClaim(
  declarationAnchor: KnowledgeAnchorCitation,
  claimAnchor: KnowledgeAnchorCitation,
): boolean {
  return (
    declarationAnchor.sourceId === claimAnchor.sourceId
    && declarationAnchor.sha256 === claimAnchor.sha256
    && declarationAnchor.page === claimAnchor.page
    && declarationAnchor.version === claimAnchor.version
    && declarationAnchor.quoteFragment === claimAnchor.quoteFragment
    && declarationAnchor.title === claimAnchor.title
    && (declarationAnchor.locator ?? undefined) === (claimAnchor.locator ?? undefined)
  )
}

/** 从包内知识快照中索引每个 `claim.id` 对应的合法锚点集合（支持跨快照版本同名主张）。 */
export function indexKnowledgeClaimAnchors(
  snapshots: readonly KnowledgeSnapshot[] | undefined,
): ReadonlyMap<string, readonly KnowledgeAnchorCitation[]> {
  const byClaimId = new Map<string, KnowledgeAnchorCitation[]>()
  for (const snapshot of snapshots ?? []) {
    for (const claim of snapshot.claims) {
      const existing = byClaimId.get(claim.id)
      if (existing === undefined) {
        byClaimId.set(claim.id, [claim.anchor])
      } else {
        existing.push(claim.anchor)
      }
    }
  }
  return byClaimId
}
