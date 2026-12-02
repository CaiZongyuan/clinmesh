import {
  phenotypeKnowledgeBaseSchema,
  type PhenotypeKnowledgeBase,
} from '@clinmesh/contracts/phenotype-matcher'
import rawPhenotypeSyntheticKb from './phenotype-synthetic-kb.json' with { type: 'json' }

/**
 * Pure declarative synthetic rare/inherited phenotype knowledge base.
 * Used as caller-supplied data input to `matchPhenotypeCandidates`; the matcher
 * algorithm itself contains zero hardcoded disease IDs or disease-specific branches.
 */
export const SYNTHETIC_PHENOTYPE_KB: PhenotypeKnowledgeBase = phenotypeKnowledgeBaseSchema.parse(rawPhenotypeSyntheticKb)
