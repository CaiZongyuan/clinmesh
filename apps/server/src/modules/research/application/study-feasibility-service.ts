import type { PolicyOperationKind } from '@clinmesh/contracts/data-policy'
import { RESEARCH_CLINICAL_FIREWALL_NOTICE } from '@clinmesh/contracts/research'
import {
  studyFeasibilityReportSchema,
  type FeasibilityCheck,
  type FeasibilityDatasetSummary,
  type StudyFeasibilityReport,
  type StudyProtocol,
} from '@clinmesh/contracts/research-studio'
import { inferEffectiveDataNature } from '@clinmesh/data-foundation/policy-evaluator'
import type { AnalyticsPort } from '../../analytics/ports.ts'
import type { DataGovernancePort } from '../../data-governance/ports.ts'
import { requiresSurveyWeightGate } from '../domain/independent-verifier.ts'
import type { ResearchActorContext } from '../ports.ts'

export interface StudyFeasibilityServiceOptions {
  readonly dataGovernance?: DataGovernancePort | undefined
  readonly analytics?: AnalyticsPort | undefined
}

const MIN_RECOMMENDED_SAMPLE_SIZE = 30
const MIN_HARD_SAMPLE_SIZE = 5

export class StudyFeasibilityService {
  readonly #dataGovernance: DataGovernancePort | undefined
  readonly #analytics: AnalyticsPort | undefined

  constructor(options: StudyFeasibilityServiceOptions) {
    this.#dataGovernance = options.dataGovernance
    this.#analytics = options.analytics
  }

  async evaluate(
    actor: ResearchActorContext,
    protocol: StudyProtocol,
  ): Promise<StudyFeasibilityReport> {
    const checks: FeasibilityCheck[] = []
    const datasetSummaries: FeasibilityDatasetSummary[] = []
    const blockingIssues: string[] = []
    const warnings: string[] = []
    let policyAllowed = true

    if (!this.#dataGovernance) {
      const msg = 'Data Governance 目录端口未挂载，无法核验数据集存在性与数据用途策略。'
      blockingIssues.push(msg)
      checks.push({
        code: 'DATA_CATALOG_UNAVAILABLE',
        status: 'fail',
        message: msg,
      })
      return studyFeasibilityReportSchema.parse({
        feasible: false,
        checks,
        datasetSummaries,
        blockingIssues,
        warnings,
        policyAllowed: false,
        checkedAt: new Date().toISOString(),
        clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
      })
    }

    const policyOperation: PolicyOperationKind =
      protocol.dataMode === 'exploratory-any'
        ? 'analysis'
        : protocol.studyDesign === 'prediction-model'
          ? 'observed-model-training'
          : 'observed-research'

    const requiredVars = new Set<string>([
      protocol.exposureVariable,
      protocol.outcomeVariable,
      ...protocol.covariates,
    ])
    if (protocol.indexTimeColumn) requiredVars.add(protocol.indexTimeColumn)
    if (protocol.patientIdColumn) requiredVars.add(protocol.patientIdColumn)

    const surveyRequired = requiresSurveyWeightGate(protocol, [])
    if (surveyRequired) {
      requiredVars.add(protocol.surveyDesign?.weightColumn ?? 'WTMEC2YR')
      requiredVars.add(protocol.surveyDesign?.strataColumn ?? 'SDMVSTRA')
      requiredVars.add(protocol.surveyDesign?.psuColumn ?? 'SDMVPSU')
    }

    const allAvailableColumnsLower = new Set<string>()
    let primaryRowCount: number | null = null

    for (const ref of protocol.datasetRefs) {
      const assetRecord = this.#dataGovernance.catalog.getAsset(ref.assetId, ref.version)
      if (!assetRecord) {
        const msg = `数据集资产 ${ref.assetId}@${ref.version}（${ref.alias}）未在 Data Catalog 中登记。`
        blockingIssues.push(msg)
        checks.push({
          code: 'DATASET_NOT_FOUND',
          status: 'fail',
          message: msg,
          details: { assetId: ref.assetId, version: ref.version, alias: ref.alias },
        })
        continue
      }

      const effectiveNature = inferEffectiveDataNature({
        classification: assetRecord.manifest.classification,
        origin: assetRecord.manifest.origin,
        nature: assetRecord.manifest.nature,
      })

      // Policy Gateway check (enforces Permanent Guard 4: blocks simulated/mixed in observed-research!)
      const policyResult = this.#dataGovernance.evaluatePolicy(
        { workspaceId: actor.workspaceId, actorId: actor.actorId },
        {
          assetId: assetRecord.assetId,
          assetVersion: assetRecord.version,
          operation: policyOperation,
        },
      )

      if (!policyResult.allowed) {
        policyAllowed = false
        const msg = `数据集 ${ref.assetId}@${ref.version} 未通过数据用途策略门禁（${policyResult.reasonCode}）：${policyResult.message}`
        blockingIssues.push(msg)
        checks.push({
          code: 'DATA_USAGE_POLICY_CHECK',
          status: 'fail',
          message: msg,
          details: {
            assetId: ref.assetId,
            version: ref.version,
            reasonCode: policyResult.reasonCode,
            permanentGuardTriggered: policyResult.permanentGuardTriggered,
            nature: effectiveNature,
          },
        })
      } else if (policyResult.advisoryWarnings.length > 0) {
        const msg = `数据集 ${ref.assetId}@${ref.version} 通过策略门禁（advisory 提醒）：${policyResult.advisoryWarnings.join('；')}`
        warnings.push(msg)
        checks.push({
          code: 'DATA_USAGE_POLICY_CHECK',
          status: 'warn',
          message: msg,
          details: {
            assetId: ref.assetId,
            version: ref.version,
            reasonCode: policyResult.reasonCode,
          },
        })
      } else {
        checks.push({
          code: 'DATA_USAGE_POLICY_CHECK',
          status: 'pass',
          message: `数据集 ${ref.assetId}@${ref.version}（nature=${effectiveNature}）通过 ${policyOperation} 策略校验。`,
          details: {
            assetId: ref.assetId,
            version: ref.version,
            nature: effectiveNature,
            classification: assetRecord.manifest.classification,
          },
        })
      }

      // Inspect columns and row count from Profile cache -> Contract schema -> Analytics Gateway
      const datasetColumnNames = new Set<string>()
      let rowCount: number | null = null

      try {
        const profile = this.#dataGovernance.getAssetProfile(assetRecord.assetId, assetRecord.version)
        rowCount = profile.rowCount
        for (const col of profile.columns) {
          datasetColumnNames.add(col.name)
        }
      } catch {
        // Profile not yet cached; try contract schema and analytics gateway below.
      }

      try {
        const schemaView = this.#dataGovernance.getAssetSchema(assetRecord.assetId, assetRecord.version)
        for (const field of schemaView.columns) {
          datasetColumnNames.add(field.name)
        }
      } catch {
        // Asset may not have an explicit DataContract registered.
      }

      if (datasetColumnNames.size === 0 && this.#analytics !== undefined) {
        try {
          const inspected = await this.#analytics.inspectDataset(
            {
              actorId: actor.actorId,
              workspaceId: actor.workspaceId,
              epoch: actor.epoch,
              roleCode: actor.roleCode,
              ...(actor.displayName !== undefined ? { displayName: actor.displayName } : {}),
            },
            {
              assetId: assetRecord.assetId,
              version: assetRecord.version,
            },
          )
          for (const col of inspected.columns) {
            datasetColumnNames.add(col.name)
          }
        } catch {
          // Analytics inspection unavailable for this asset format.
        }
      }

      const datasetColumnsLower = new Set([...datasetColumnNames].map(name => name.toLowerCase()))
      for (const lower of datasetColumnsLower) {
        allAvailableColumnsLower.add(lower)
      }

      const matchedVariables: string[] = []
      const missingVariables: string[] = []
      for (const v of requiredVars) {
        if (datasetColumnsLower.has(v.toLowerCase())) {
          matchedVariables.push(v)
        } else {
          missingVariables.push(v)
        }
      }

      if (ref.role === 'primary' && rowCount !== null) {
        primaryRowCount = rowCount
      }

      datasetSummaries.push({
        assetId: assetRecord.assetId,
        version: assetRecord.version,
        nature: effectiveNature,
        classification: assetRecord.manifest.classification,
        rowCount,
        matchedVariables,
        missingVariables,
      })
    }

    // Aggregate variable presence check across all linked datasets
    const globallyMissing = [...requiredVars].filter(v => !allAvailableColumnsLower.has(v.toLowerCase()))
    if (datasetSummaries.length > 0) {
      if (allAvailableColumnsLower.size === 0) {
        const msg = '未能从 Data Profile / Contract / Analytics 检测到数据集字段清单，请先在 Data Studio 完成资产体检。'
        warnings.push(msg)
        checks.push({
          code: 'REQUIRED_VARIABLES_CHECK',
          status: 'warn',
          message: msg,
          details: { requiredVariables: [...requiredVars] },
        })
      } else if (globallyMissing.length > 0) {
        const msg = `研究方案所需变量在已选数据集中缺失：${globallyMissing.join(', ')}。`
        blockingIssues.push(msg)
        checks.push({
          code: 'REQUIRED_VARIABLES_CHECK',
          status: 'fail',
          message: msg,
          details: { missingVariables: globallyMissing },
        })
      } else {
        checks.push({
          code: 'REQUIRED_VARIABLES_CHECK',
          status: 'pass',
          message: `全部 ${requiredVars.size} 项必需研究变量（暴露/结局/协变量${surveyRequired ? '/抽样设计列' : ''}）均已在数据集中命中。`,
          details: { matchedVariables: [...requiredVars] },
        })
      }
    }

    // Survey design check
    if (surveyRequired) {
      const surveyCols = [
        protocol.surveyDesign?.weightColumn ?? 'WTMEC2YR',
        protocol.surveyDesign?.strataColumn ?? 'SDMVSTRA',
        protocol.surveyDesign?.psuColumn ?? 'SDMVPSU',
      ]
      const missingSurveyCols = surveyCols.filter(c => !allAvailableColumnsLower.has(c.toLowerCase()))
      if (allAvailableColumnsLower.size > 0 && missingSurveyCols.length > 0) {
        const msg = `NHANES / 复杂抽样调查缺失必需抽样设计列：${missingSurveyCols.join(', ')}。`
        blockingIssues.push(msg)
        checks.push({
          code: 'SURVEY_DESIGN_COLUMNS_CHECK',
          status: 'fail',
          message: msg,
          details: { missingSurveyCols },
        })
      } else if (allAvailableColumnsLower.size > 0) {
        checks.push({
          code: 'SURVEY_DESIGN_COLUMNS_CHECK',
          status: 'pass',
          message: `复杂抽样权重/分层/PSU 列核验完整（${surveyCols.join(', ')}）。`,
          details: { surveyCols },
        })
      }
    }

    // Sample size check
    if (primaryRowCount !== null) {
      if (primaryRowCount < MIN_HARD_SAMPLE_SIZE) {
        const msg = `主数据集样本量过低（n=${primaryRowCount} < ${MIN_HARD_SAMPLE_SIZE}），不满足最低统计分析可行性要求。`
        blockingIssues.push(msg)
        checks.push({
          code: 'SAMPLE_SIZE_CHECK',
          status: 'fail',
          message: msg,
          details: { primaryRowCount, minimumRequired: MIN_HARD_SAMPLE_SIZE },
        })
      } else if (primaryRowCount < MIN_RECOMMENDED_SAMPLE_SIZE) {
        const msg = `主数据集样本量较小（n=${primaryRowCount} < ${MIN_RECOMMENDED_SAMPLE_SIZE}），统计功效可能不足，请注意置信区间宽度。`
        warnings.push(msg)
        checks.push({
          code: 'SAMPLE_SIZE_CHECK',
          status: 'warn',
          message: msg,
          details: { primaryRowCount, recommendedMin: MIN_RECOMMENDED_SAMPLE_SIZE },
        })
      } else {
        checks.push({
          code: 'SAMPLE_SIZE_CHECK',
          status: 'pass',
          message: `主数据集样本量充足（n=${primaryRowCount}）。`,
          details: { primaryRowCount },
        })
      }
    } else if (datasetSummaries.length > 0) {
      const msg = '主数据集尚未生成缓存行数 Profile，样本量将在实验运行期核验。'
      warnings.push(msg)
      checks.push({
        code: 'SAMPLE_SIZE_CHECK',
        status: 'warn',
        message: msg,
      })
    }

    // Time-window column check for cohort / longitudinal designs
    if (protocol.studyDesign === 'retrospective-cohort') {
      if (!protocol.indexTimeColumn) {
        const msg = '回顾性队列研究建议显式声明 indexTimeColumn，以便 Layer 1 Verifier 校验 availableAt 未来信息泄漏。'
        warnings.push(msg)
        checks.push({
          code: 'TIME_WINDOW_CHECK',
          status: 'warn',
          message: msg,
        })
      } else if (
        allAvailableColumnsLower.size > 0
        && !allAvailableColumnsLower.has(protocol.indexTimeColumn.toLowerCase())
      ) {
        const msg = `回顾性队列研究声明的时间基准列 ${protocol.indexTimeColumn} 不存在于数据集中。`
        blockingIssues.push(msg)
        checks.push({
          code: 'TIME_WINDOW_CHECK',
          status: 'fail',
          message: msg,
          details: { indexTimeColumn: protocol.indexTimeColumn },
        })
      } else {
        checks.push({
          code: 'TIME_WINDOW_CHECK',
          status: 'pass',
          message: `时间基准列 ${protocol.indexTimeColumn} 已确认存在。`,
          details: { indexTimeColumn: protocol.indexTimeColumn },
        })
      }
    }

    const feasible = blockingIssues.length === 0 && policyAllowed && checks.every(c => c.status !== 'fail')
    return studyFeasibilityReportSchema.parse({
      feasible,
      checks,
      datasetSummaries,
      blockingIssues,
      warnings,
      policyAllowed,
      checkedAt: new Date().toISOString(),
      clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
    })
  }
}
