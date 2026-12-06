import {
  PLAYBOOK_C_NHANES_ANALYSIS_SCRIPT,
  PLAYBOOK_C_NHANES_PYPROJECT_TOML,
  PLAYBOOK_C_NHANES_UV_LOCK,
  type StudyProtocol,
} from '@clinmesh/contracts/research-studio'

export {
  PLAYBOOK_C_NHANES_ANALYSIS_SCRIPT,
  PLAYBOOK_C_NHANES_PYPROJECT_TOML,
  PLAYBOOK_C_NHANES_UV_LOCK,
}

export const DEFAULT_RESEARCH_PYPROJECT_TOML = PLAYBOOK_C_NHANES_PYPROJECT_TOML
export const DEFAULT_RESEARCH_UV_LOCK = PLAYBOOK_C_NHANES_UV_LOCK

export function buildPlaybookCNhanesProtocol(options?: {
  readonly assetId?: string
  readonly version?: string
}): StudyProtocol {
  return {
    title: 'Playbook C: NHANES 成人糖尿病与慢性肾脏病复杂抽样加权关联研究',
    researchQuestion: '在纳入 NHANES 复杂抽样权重（WTMEC2YR）、分层（SDMVSTRA）与初级抽样单元（SDMVPSU）后，美国成人糖尿病（HbA1c >= 6.5%）人群的加权 CKD（eGFR < 60）患病率较非糖尿病人群高出多少？',
    studyDesign: 'cross-sectional-survey',
    dataMode: 'observed-only',
    datasetRefs: [
      {
        assetId: options?.assetId ?? 'nhanes-diabetes-ckd-2021-2023',
        version: options?.version ?? '1.0.0',
        alias: 'nhanes_cohort',
        role: 'primary',
      },
    ],
    exposureVariable: 'LBXGH',
    outcomeVariable: 'eGFR',
    covariates: ['LBXSCR', 'RIDAGEYR', 'RIAGENDR'],
    patientIdColumn: 'SEQN',
    surveyDesign: {
      weightColumn: 'WTMEC2YR',
      strataColumn: 'SDMVSTRA',
      psuColumn: 'SDMVPSU',
      required: true,
    },
    linkedPaperIds: [],
    linkedEvidenceIds: [],
  }
}
