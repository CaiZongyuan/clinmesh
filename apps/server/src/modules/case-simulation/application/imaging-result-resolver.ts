import { isDeepStrictEqual } from 'node:util'
import type { ImagingAssetLibrary } from '../../../infrastructure/imaging-assets/imaging-asset-library.ts'
import type { ImagingCatalogAsset } from '../../../infrastructure/imaging-assets/imaging-catalog.ts'
import {
  imagingAssetPublication,
  imagingReportContentSha256,
} from '../../../infrastructure/imaging-assets/imaging-report-check.ts'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'
import { DiagnosticsRepository, type ImagingResult } from '../../diagnostics/index.ts'
import {
  ImagingResultUnavailableError,
  type ImagingResultUnavailableReason,
} from '../domain/errors.ts'
import type { ImagingPreparationRepository } from '../infra/preparation-repository.ts'
import { SyntheticCaseRepository } from '../infra/synthetic-case-repository.ts'
import { CaseSourceResolutionService } from './case-source-resolution.ts'

export { ImagingResultUnavailableError, type ImagingResultUnavailableReason }

/**
 * 在命令之外解析一次放射检查应使用的素材与报告内容：读取病例的固定绑定，确认清单中的素材版本与
 * 报告修订仍与绑定一致，并核对像素确已安装。运行时不选片、不改绑定。
 */
export class ImagingResultResolver {
  readonly #cases: SyntheticCaseRepository
  readonly #caseSources: CaseSourceResolutionService
  readonly #diagnostics: DiagnosticsRepository
  readonly #library: ImagingAssetLibrary
  readonly #preparations: ImagingPreparationRepository

  constructor(input: {
    cases?: SyntheticCaseRepository
    caseSources?: CaseSourceResolutionService
    database: ClinMeshDatabase
    diagnostics?: DiagnosticsRepository
    library: ImagingAssetLibrary
    preparations: ImagingPreparationRepository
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

  /** 首次报告：使用绑定固定的素材版本与报告修订，发布前逐字节核对像素。 */
  async resolveForRequest(workspaceId: string, epoch: string, requestId: string): Promise<ImagingResult> {
    const requestRow = this.#diagnostics.findImagingRequestForResolution({ workspaceId, epoch }, requestId)
    const source = requestRow === undefined
      ? undefined
      : this.#caseSources.resolveForCase(workspaceId, epoch, requestRow.case_id)
    const sourceHash = source?.syntheticCaseId == null
      ? undefined
      : this.#cases.findSourceHash(workspaceId, source.syntheticCaseId)
    const binding = requestRow === undefined || source?.syntheticCaseId == null || sourceHash === undefined
      ? undefined
      : this.#preparations.bindingRecord(workspaceId, source.syntheticCaseId, sourceHash, requestRow.exam_code)
    if (binding === undefined) throw new ImagingResultUnavailableError('CASE_NOT_PREPARED')
    const asset = await this.#asset(binding.assetId, binding.assetOutput)
    const result = this.#result(asset, binding.reportRevision)
    if (result.reportContentSha256 !== binding.reportContentSha256) {
      throw new ImagingResultUnavailableError('REPORT_REVISION_NOT_PUBLISHED')
    }
    if (!await this.#library.verified(asset)) throw new ImagingResultUnavailableError('ASSET_NOT_INSTALLED')
    return result
  }

  /** 更正：同一检查的素材不变，取该素材另一份已核对发布的报告修订。 */
  async resolveCorrection(
    workspaceId: string,
    epoch: string,
    requestId: string,
    reportRevision: number,
  ): Promise<ImagingResult> {
    const study = this.#study(workspaceId, epoch, requestId)
    if (study === undefined) throw new ImagingResultUnavailableError('REQUEST_NOT_FOUND')
    return this.#result(await this.#asset(study.assetId, study.assetOutput), reportRevision)
  }

  /** 一次已发布检查的像素当前是否可读且与清单哈希一致；确认已阅前要求可读。 */
  async studyAvailable(workspaceId: string, epoch: string, requestId: string): Promise<boolean> {
    const study = this.#study(workspaceId, epoch, requestId)
    if (study === undefined) return false
    try {
      return await this.#library.open(await this.#asset(study.assetId, study.assetOutput)) !== undefined
    } catch (error) {
      if (error instanceof ImagingResultUnavailableError) return false
      throw error
    }
  }

  #study(workspaceId: string, epoch: string, requestId: string) {
    const row = this.#diagnostics.findImagingStudyAsset({ workspaceId, epoch }, requestId)
    return row === undefined
      ? undefined
      : { assetId: row.asset_id, assetOutput: JSON.parse(row.asset_output_json) as unknown }
  }

  async #asset(assetId: string, expectedOutput: unknown): Promise<ImagingCatalogAsset> {
    const asset = (await this.#library.catalog())?.assets.find(candidate => candidate.assetId === assetId)
    if (asset === undefined || !isDeepStrictEqual(asset.output, expectedOutput)) {
      throw new ImagingResultUnavailableError('ASSET_CHANGED')
    }
    return asset
  }

  #result(asset: ImagingCatalogAsset, reportRevision: number): ImagingResult {
    const report = asset.reports?.find(candidate => candidate.revision === reportRevision)
    if (report === undefined || !imagingAssetPublication(asset).publishedRevisions.includes(reportRevision)) {
      throw new ImagingResultUnavailableError('REPORT_REVISION_NOT_PUBLISHED')
    }
    return {
      assetId: asset.assetId,
      assetOutput: asset.output,
      findings: report.findings,
      impression: report.impression,
      reportContentSha256: imagingReportContentSha256(asset, report),
      reportRevision,
      technique: report.technique,
    }
  }
}
