import { isDeepStrictEqual } from 'node:util'
import type { PathologyAssetLibrary } from '../../../infrastructure/imaging-assets/pathology-asset-library.ts'
import type { PathologyCatalogAsset } from '../../../infrastructure/imaging-assets/pathology-catalog.ts'
import {
  pathologyAssetPublication,
  pathologyReportContentSha256,
} from '../../../infrastructure/imaging-assets/pathology-report-check.ts'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'
import { DiagnosticsRepository, type PathologyResult } from '../../diagnostics/index.ts'
import {
  PathologyResultUnavailableError,
  type PathologyResultUnavailableReason,
} from '../domain/errors.ts'
import type { PathologyPreparationRepository } from '../infra/preparation-repository.ts'
import { SyntheticCaseRepository } from '../infra/synthetic-case-repository.ts'
import { CaseSourceResolutionService } from './case-source-resolution.ts'

export { PathologyResultUnavailableError, type PathologyResultUnavailableReason }

/**
 * 在命令之外解析一次病理会诊应使用的切片与报告内容：按申请所选的来源手术读取病例的固定绑定，确认清单中的
 * 素材版本与报告修订仍与绑定一致，并核对切片确已安装。运行时不选片、不改绑定。
 */
export class PathologyResultResolver {
  readonly #cases: SyntheticCaseRepository
  readonly #caseSources: CaseSourceResolutionService
  readonly #diagnostics: DiagnosticsRepository
  readonly #library: PathologyAssetLibrary
  readonly #preparations: PathologyPreparationRepository

  constructor(input: {
    cases?: SyntheticCaseRepository
    caseSources?: CaseSourceResolutionService
    database: ClinMeshDatabase
    diagnostics?: DiagnosticsRepository
    library: PathologyAssetLibrary
    preparations: PathologyPreparationRepository
  }) {
    this.#diagnostics = input.diagnostics ?? new DiagnosticsRepository(input.database)
    this.#cases = input.cases ?? new SyntheticCaseRepository(input.database)
    this.#caseSources = input.caseSources ?? new CaseSourceResolutionService(input.database, {
      diagnostics: this.#diagnostics,
      syntheticCases: this.#cases,
    })
    this.#library = input.library
    this.#preparations = input.preparations
  }

  /** 首次报告：使用绑定固定的素材版本与报告修订，发布前逐字节核对切片文件。 */
  async resolveForRequest(workspaceId: string, epoch: string, requestId: string): Promise<PathologyResult> {
    const requestRow = this.#diagnostics.findPathologyRequestForResolution({ workspaceId, epoch }, requestId)
    const source = requestRow === undefined
      ? undefined
      : this.#caseSources.resolveForCase(workspaceId, epoch, requestRow.case_id)
    const sourceHash = source?.syntheticCaseId == null
      ? undefined
      : this.#cases.findSourceHash(workspaceId, source.syntheticCaseId)
    const binding = requestRow === undefined || source?.syntheticCaseId == null || sourceHash === undefined
      ? undefined
      : this.#preparations.bindingRecord({
          caseId: source.syntheticCaseId,
          examCode: requestRow.exam_code,
          sourceHash,
          sourceProcedureReference: requestRow.source_procedure_reference,
          workspaceId,
        })
    if (binding === undefined) throw new PathologyResultUnavailableError('CASE_NOT_PREPARED')
    const asset = await this.#asset(binding.assetId, binding.assetOutput)
    const result = this.#result(asset, binding.reportRevision)
    if (result.reportContentSha256 !== binding.reportContentSha256) {
      throw new PathologyResultUnavailableError('REPORT_REVISION_NOT_PUBLISHED')
    }
    if (!await this.#library.verified(asset)) throw new PathologyResultUnavailableError('ASSET_NOT_INSTALLED')
    return result
  }

  /** 更正：同一会诊的切片不变，取该素材另一份已核对发布的报告修订。 */
  async resolveCorrection(
    workspaceId: string,
    epoch: string,
    requestId: string,
    reportRevision: number,
  ): Promise<PathologyResult> {
    const study = this.#study(workspaceId, epoch, requestId)
    if (study === undefined) throw new PathologyResultUnavailableError('REQUEST_NOT_FOUND')
    return this.#result(await this.#asset(study.assetId, study.assetOutput), reportRevision)
  }

  /** 一次已发布会诊的切片当前是否可读且与清单哈希一致；确认已阅前要求可读。 */
  async studyAvailable(workspaceId: string, epoch: string, requestId: string): Promise<boolean> {
    const study = this.#study(workspaceId, epoch, requestId)
    if (study === undefined) return false
    try {
      return await this.#library.open(await this.#asset(study.assetId, study.assetOutput)) !== undefined
    } catch (error) {
      if (error instanceof PathologyResultUnavailableError) return false
      throw error
    }
  }

  #study(workspaceId: string, epoch: string, requestId: string) {
    const row = this.#diagnostics.findPathologyStudyAsset({ workspaceId, epoch }, requestId)
    return row === undefined
      ? undefined
      : { assetId: row.asset_id, assetOutput: JSON.parse(row.asset_output_json) as unknown }
  }

  async #asset(assetId: string, expectedOutput: unknown): Promise<PathologyCatalogAsset> {
    const asset = (await this.#library.catalog())?.assets.find(candidate => candidate.assetId === assetId)
    if (asset === undefined || !isDeepStrictEqual(asset.output, expectedOutput)) {
      throw new PathologyResultUnavailableError('ASSET_CHANGED')
    }
    return asset
  }

  #result(asset: PathologyCatalogAsset, reportRevision: number): PathologyResult {
    const report = asset.reports?.find(candidate => candidate.revision === reportRevision)
    if (report === undefined || !pathologyAssetPublication(asset).publishedRevisions.includes(reportRevision)) {
      throw new PathologyResultUnavailableError('REPORT_REVISION_NOT_PUBLISHED')
    }
    return {
      assetId: asset.assetId,
      assetOutput: asset.output,
      diagnosis: report.diagnosis,
      immunohistochemistry: report.immunohistochemistry,
      microscopy: report.microscopy,
      note: report.note,
      reportContentSha256: pathologyReportContentSha256(asset, report),
      reportRevision,
      slideCount: report.specimen.slideCount,
    }
  }
}
