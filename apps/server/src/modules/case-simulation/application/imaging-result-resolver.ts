import { isDeepStrictEqual } from 'node:util'
import type { ImagingExamCode } from '@clinmesh/contracts/imaging'
import type { ImagingAssetLibrary } from '../../../infrastructure/imaging-assets/imaging-asset-library.ts'
import type { ImagingCatalogAsset } from '../../../infrastructure/imaging-assets/imaging-catalog.ts'
import {
  imagingAssetPublication,
  imagingReportContentSha256,
} from '../../../infrastructure/imaging-assets/imaging-report-check.ts'
import { canonicalJsonHash, type ClinMeshDatabase } from '../../../kernel/index.ts'
import { DiagnosticsRepository, type ImagingResult } from '../../diagnostics/index.ts'
import {
  ImagingResultUnavailableError,
  type ImagingResultUnavailableReason,
} from '../domain/errors.ts'
import type { ImagingPreparationRepository } from '../infra/preparation-repository.ts'
import { SyntheticCaseRepository } from '../infra/synthetic-case-repository.ts'
import { CaseSourceResolutionService } from './case-source-resolution.ts'

export { ImagingResultUnavailableError, type ImagingResultUnavailableReason }

const PREVIEW_PREFERRED_NEGATIVE_ASSETS: Readonly<Record<ImagingExamCode, readonly string[]>> = {
  'chest-radiograph': ['lidc-idri-0028-chest-radiograph'],
  'chest-ct-plain': ['lidc-idri-0668-chest-ct'],
}

const PREVIEW_NEGATIVE_REPORTS: Readonly<Record<ImagingExamCode, {
  readonly findings: string
  readonly impression: string
  readonly technique: string
}>> = {
  'chest-radiograph': {
    technique: '数字化胸部 X 线摄影（DR），图像清晰，投照条件满意。',
    findings: '胸廓对称，骨质结构未见明确破坏或骨折征象。气管居中，纵隔居中未见明显增宽。双肺野透亮度正常，肺纹理走行清晰自然，双肺未见明确实变、渗出、结节、肿块影，未见气胸及肺水肿征象。心影大小及形态大致正常，主动脉结未见明显增宽。双侧膈面光滑，双侧肋膈角锐利，未见胸腔积液。',
    impression: '1. 心、肺、膈及纵隔未见明显异常。\n2. 未见气胸、肺水肿、胸腔积液及纵隔增宽等急性胸痛相关阳性征象，请结合临床及心电图、心肌标志物综合评估。',
  },
  'chest-ct-plain': {
    technique: '胸部多层螺旋 CT 平扫，轴位薄层重建，扫描范围覆盖肺尖至肋膈角，未注射造影剂。',
    findings: '胸廓对称。气管及主支气管通畅，纵隔居中，未见明确肿大淋巴结及纵隔增宽。双肺野清晰，肺纹理走行自然，未见明确实变、渗出、结节、占位及间质性改变，未见气胸征象。心影大小及形态大致正常，心包未见明显积液。双侧胸膜无明显增厚，未见胸腔积液。',
    impression: '胸部 CT 平扫未见明确肺部实变、结节、气胸、胸腔积液及纵隔增宽等急性病变征象，请结合临床综合评估。',
  },
}

function isImagingExamCode(value: string): value is ImagingExamCode {
  return value === 'chest-radiograph' || value === 'chest-ct-plain'
}

/** 仅允许无结节标注的阴性素材参与 Preview 阴性兜底，绝不把阴性报告配给含肺部肿块/结节的像素。 */
function isNegativeAnnotatedAsset(asset: ImagingCatalogAsset): boolean {
  return asset.annotation !== undefined && asset.annotation.nodules.length === 0
}

/**
 * 在命令之外解析一次放射检查应使用的素材与报告内容：读取病例的固定绑定，确认清单中的素材版本与
 * 报告修订仍与绑定一致，并核对像素确已安装。运行时不选片、不改绑定；
 * 仅在显式开启 `allowPreviewFallback`（`CLINMESH_PREVIEW_MODE=true`）且病例未配置绑定时，
 * 允许复用本地已安装并核验通过的阴性素材配合标准阴性模拟报告兜底。
 */
export class ImagingResultResolver {
  readonly #allowPreviewFallback: boolean
  readonly #cases: SyntheticCaseRepository
  readonly #caseSources: CaseSourceResolutionService
  readonly #diagnostics: DiagnosticsRepository
  readonly #library: ImagingAssetLibrary
  readonly #preparations: ImagingPreparationRepository

  constructor(input: {
    allowPreviewFallback?: boolean | undefined
    cases?: SyntheticCaseRepository
    caseSources?: CaseSourceResolutionService
    database: ClinMeshDatabase
    diagnostics?: DiagnosticsRepository
    library: ImagingAssetLibrary
    preparations: ImagingPreparationRepository
  }) {
    this.#allowPreviewFallback = input.allowPreviewFallback ?? false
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
    if (binding === undefined) {
      if (this.#allowPreviewFallback && requestRow !== undefined) {
        return await this.#resolvePreviewFallback(requestRow.exam_code)
      }
      throw new ImagingResultUnavailableError('CASE_NOT_PREPARED')
    }
    const asset = await this.#asset(binding.assetId, binding.assetOutput)
    const result = this.#result(asset, binding.reportRevision)
    if (result.reportContentSha256 !== binding.reportContentSha256) {
      throw new ImagingResultUnavailableError('REPORT_REVISION_NOT_PUBLISHED')
    }
    if (!await this.#library.verified(asset)) throw new ImagingResultUnavailableError('ASSET_NOT_INSTALLED')
    return result
  }

  async #resolvePreviewFallback(rawExamCode: string): Promise<ImagingResult> {
    if (!isImagingExamCode(rawExamCode)) {
      throw new ImagingResultUnavailableError('CASE_NOT_PREPARED')
    }
    const catalog = await this.#library.catalog()
    if (catalog === undefined) throw new ImagingResultUnavailableError('ASSET_NOT_INSTALLED')

    const preferredIds = PREVIEW_PREFERRED_NEGATIVE_ASSETS[rawExamCode]
    const candidates = catalog.assets
      .filter(candidate => (
        candidate.examCode === rawExamCode
        && candidate.output !== undefined
        && isNegativeAnnotatedAsset(candidate)
        && imagingAssetPublication(candidate).publishedRevisions.length > 0
      ))
      .toSorted((left, right) => {
        const leftPreferred = preferredIds.indexOf(left.assetId)
        const rightPreferred = preferredIds.indexOf(right.assetId)
        const leftRank = leftPreferred === -1 ? Number.MAX_SAFE_INTEGER : leftPreferred
        const rightRank = rightPreferred === -1 ? Number.MAX_SAFE_INTEGER : rightPreferred
        if (leftRank !== rightRank) return leftRank - rightRank
        return left.assetId.localeCompare(right.assetId)
      })

    for (const asset of candidates) {
      if (!await this.#library.verified(asset)) continue
      const reportRevision = imagingAssetPublication(asset).publishedRevisions[0]
      if (reportRevision === undefined || asset.output === undefined) continue
      const template = PREVIEW_NEGATIVE_REPORTS[rawExamCode]
      return {
        assetId: asset.assetId,
        assetOutput: asset.output,
        findings: template.findings,
        impression: template.impression,
        reportContentSha256: canonicalJsonHash({
          assetId: asset.assetId,
          examCode: asset.examCode,
          findings: template.findings,
          impression: template.impression,
          mode: 'preview-negative-fallback',
          output: asset.output,
          reportRevision,
          technique: template.technique,
        }),
        reportRevision,
        technique: template.technique,
      }
    }

    throw new ImagingResultUnavailableError('ASSET_NOT_INSTALLED')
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
