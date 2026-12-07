import {
  APP_BUDGETS,
  appPlatformCapabilitiesSchema,
  resolveAnalyticalQueryDatasetKey,
  type AppImpactWarning,
  type AppManifest,
  type AppValidationIssue,
  type AppValidationReport,
  type AppVersionDiffItem,
} from '@clinmesh/contracts/applications'
import { hisOperationCatalog } from '@clinmesh/contracts/his-operations'
import {
  isSupportedOpenUiLibraryVersion,
  OPENUI_LIBRARY_VERSION,
  SUPPORTED_OPENUI_LIBRARY_VERSIONS,
} from '@clinmesh/contracts/openui'
import {
  isBuiltInSemanticModelId,
  validateMosaicSandboxSql,
} from '../../analytics/ports.ts'
import type { OpenUiValidationResultLike } from '../ports.ts'
import { compileAnalyticalQueryToDuckDbSql, SEMANTIC_MODEL_SPECS, SemanticCompileError } from './semantic-compiler.ts'

const HIS_OPERATION_BY_ID = new Map(hisOperationCatalog.map(op => [op.id, op]))

const FORBIDDEN_OPERATION_PREFIXES = ['auth.', 'agent.']

/**
 * Static security rules for AI-authored sandbox TSX source files.
 * Enforced BEFORE esbuild compilation and before publishing any sandbox-tsx app.
 */
export const SANDBOX_TSX_FORBIDDEN_RULES: readonly {
  readonly code: string
  readonly regex: RegExp
  readonly message: string
}[] = [
  { code: 'tsx-forbidden-network', regex: /\b(?:fetch|XMLHttpRequest|WebSocket|EventSource)\b/, message: '沙箱 TSX 禁止直接调用 fetch / XMLHttpRequest / WebSocket / EventSource，请改用 @clinmesh/app-sdk 的 useAppQuery。' },
  { code: 'tsx-forbidden-beacon', regex: /\bnavigator\s*\.\s*sendBeacon\b/, message: '沙箱 TSX 禁止调用 navigator.sendBeacon。' },
  { code: 'tsx-forbidden-eval', regex: /\b(?:eval|Function)\s*\(/, message: '沙箱 TSX 禁止使用 eval() 或 new Function()。' },
  { code: 'tsx-forbidden-cookie', regex: /\bdocument\s*\.\s*(?:cookie|domain)\b/, message: '沙箱 TSX 禁止访问 document.cookie 或 document.domain。' },
  { code: 'tsx-forbidden-host-escape', regex: /\bwindow\s*\.\s*(?:top|opener)\b|\bparent\s*\.\s*location\b/, message: '沙箱 TSX 禁止访问 window.top / window.opener / parent.location。' },
  { code: 'tsx-forbidden-dangerous-html', regex: /\bdangerouslySetInnerHTML\b/, message: '沙箱 TSX 禁止使用 dangerouslySetInnerHTML。' },
  { code: 'tsx-forbidden-external-url', regex: /https?:\/\//i, message: '沙箱 TSX 禁止硬编码外部 http(s):// 资源或外链 URL。' },
  { code: 'tsx-forbidden-javascript-uri', regex: /javascript\s*:/i, message: '沙箱 TSX 禁止包含 javascript: URI。' },
  { code: 'tsx-forbidden-script-tag', regex: /<\s*script\b/i, message: '沙箱 TSX 禁止嵌入 <script> 标签。' },
  { code: 'tsx-forbidden-require', regex: /\brequire\s*\(/, message: '沙箱 TSX 禁止调用 require()。' },
  { code: 'tsx-forbidden-dynamic-import', regex: /\bimport\s*\(/, message: '沙箱 TSX 禁止动态 import()。' },
  { code: 'tsx-forbidden-case-truth', regex: /\b(?:case_truth|synthetic_case_truth|scenario_hidden_fact)\b/i, message: '沙箱 TSX 禁止引用隔离真值表名。' },
]

const ALLOWED_TSX_IMPORTS = new Set(['react', 'react/jsx-runtime', '@clinmesh/app-sdk'])

export function scanSandboxTsxSourceFiles(
  sourceFiles: Readonly<Record<string, string>>,
): AppValidationIssue[] {
  const issues: AppValidationIssue[] = []
  const entries = Object.entries(sourceFiles)
  if (entries.length > APP_BUDGETS.maxSourceFiles) {
    issues.push({
      severity: 'error',
      category: 'tsx',
      code: 'tsx-too-many-files',
      message: `源码文件数（${entries.length}）超过上限（${APP_BUDGETS.maxSourceFiles}）。`,
    })
  }
  let totalBytes = 0
  for (const [filePath, source] of entries) {
    totalBytes += source.length
    if (source.length > APP_BUDGETS.maxSourceBytes) {
      issues.push({
        severity: 'error',
        category: 'tsx',
        code: 'tsx-file-too-large',
        message: `源码文件 "${filePath}" 体积超过 ${APP_BUDGETS.maxSourceBytes} 字符上限。`,
        path: filePath,
      })
    }
    for (const rule of SANDBOX_TSX_FORBIDDEN_RULES) {
      if (rule.regex.test(source)) {
        issues.push({
          severity: 'error',
          category: 'security',
          code: rule.code,
          message: rule.message,
          path: filePath,
        })
      }
    }
    // Check ALL static ES import/export-from specifiers (even after comments or inline statements):
    // allow only react, react/jsx-runtime, @clinmesh/app-sdk, or same-directory `./` without `..`
    const specifierRe = /\b(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/gm
    let match = specifierRe.exec(source)
    while (match !== null) {
      const specifier = match[1]!
      const isAllowedRelative = specifier.startsWith('./') && !specifier.includes('..')
      if (!ALLOWED_TSX_IMPORTS.has(specifier) && !isAllowedRelative) {
        issues.push({
          severity: 'error',
          category: 'security',
          code: 'tsx-disallowed-import',
          message: `源码 "${filePath}" 导入了未授权模块 "${specifier}"（仅允许 "react"、"@clinmesh/app-sdk" 或同目录相对模块）。`,
          path: filePath,
        })
      }
      match = specifierRe.exec(source)
    }
  }
  if (totalBytes > APP_BUDGETS.maxSourceBytes * 2) {
    issues.push({
      severity: 'error',
      category: 'tsx',
      code: 'tsx-total-size-exceeded',
      message: `全部源码总大小（${totalBytes} 字符）超过上限。`,
    })
  }
  return issues
}

export function diffAppManifests(
  publishedManifest: AppManifest | null,
  publishedSourceFiles: Readonly<Record<string, string>> | null,
  candidateManifest: AppManifest,
  candidateSourceFiles: Readonly<Record<string, string>>,
): AppVersionDiffItem[] {
  if (!publishedManifest) {
    return [
      {
        section: 'metadata',
        kind: 'added',
        summary: `首次创建应用「${candidateManifest.title}」（${candidateManifest.pages.length} 页，${candidateManifest.queries.length} 个分析查询）`,
      },
    ]
  }

  const diffs: AppVersionDiffItem[] = []
  if (
    publishedManifest.title !== candidateManifest.title
    || publishedManifest.description !== candidateManifest.description
    || publishedManifest.runtimeMode !== candidateManifest.runtimeMode
    || publishedManifest.specialty !== candidateManifest.specialty
  ) {
    diffs.push({
      section: 'metadata',
      kind: 'changed',
      summary: `应用元信息变更（标题/专病/运行态：${publishedManifest.runtimeMode} -> ${candidateManifest.runtimeMode}）`,
    })
  }

  const prevPages = new Map(publishedManifest.pages.map(p => [p.id, p]))
  const nextPages = new Map(candidateManifest.pages.map(p => [p.id, p]))
  for (const [id, page] of nextPages) {
    const prev = prevPages.get(id)
    if (!prev) {
      diffs.push({ section: 'pages', kind: 'added', summary: `新增页面「${page.title}」(${id})` })
    } else if (JSON.stringify(prev) !== JSON.stringify(page)) {
      diffs.push({ section: 'pages', kind: 'changed', summary: `更新页面「${page.title}」(${page.blocks.length} 个区块)` })
    }
  }
  for (const [id, page] of prevPages) {
    if (!nextPages.has(id)) {
      diffs.push({ section: 'pages', kind: 'removed', summary: `移除页面「${page.title}」(${id})` })
    }
  }

  const prevQueries = new Map(publishedManifest.queries.map(q => [q.id, q]))
  const nextQueries = new Map(candidateManifest.queries.map(q => [q.id, q]))
  for (const [id, q] of nextQueries) {
    const prev = prevQueries.get(id)
    const dsKey = resolveAnalyticalQueryDatasetKey(q)
    if (!prev) diffs.push({ section: 'queries', kind: 'added', summary: `新增分析查询「${q.title}」(${dsKey})` })
    else if (JSON.stringify(prev) !== JSON.stringify(q)) {
      diffs.push({ section: 'queries', kind: 'changed', summary: `更新分析查询「${q.title}」(${dsKey})` })
    }
  }
  for (const [id, q] of prevQueries) {
    if (!nextQueries.has(id)) diffs.push({ section: 'queries', kind: 'removed', summary: `移除分析查询「${q.title}」` })
  }

  if (
    JSON.stringify(publishedManifest.declaredOperations) !== JSON.stringify(candidateManifest.declaredOperations)
    || JSON.stringify(publishedManifest.allowedRoles) !== JSON.stringify(candidateManifest.allowedRoles)
  ) {
    diffs.push({
      section: 'permissions',
      kind: 'changed',
      summary: `权限声明变更（声明操作 ${publishedManifest.declaredOperations.length} -> ${candidateManifest.declaredOperations.length}）`,
    })
  }

  const prevFiles = publishedSourceFiles ?? {}
  const allFileKeys = new Set([...Object.keys(prevFiles), ...Object.keys(candidateSourceFiles)])
  for (const key of allFileKeys) {
    if (!(key in prevFiles)) diffs.push({ section: 'source', kind: 'added', summary: `新增源码文件 ${key}` })
    else if (!(key in candidateSourceFiles)) diffs.push({ section: 'source', kind: 'removed', summary: `删除源码文件 ${key}` })
    else if (prevFiles[key] !== candidateSourceFiles[key]) {
      diffs.push({ section: 'source', kind: 'changed', summary: `修改源码文件 ${key}` })
    }
  }

  if (JSON.stringify(publishedManifest.dependencies) !== JSON.stringify(candidateManifest.dependencies)) {
    diffs.push({ section: 'dependencies', kind: 'changed', summary: '上游依赖声明（数据集/Playbook/OpenUI 版本）已更新' })
  }

  return diffs
}

export interface ValidateAppInput {
  readonly manifest: AppManifest
  readonly sourceFiles: Readonly<Record<string, string>>
  readonly publishedManifest?: AppManifest | null
  readonly publishedSourceFiles?: Readonly<Record<string, string>> | null
  readonly actorRoleCode: string
  readonly availableModelIds: ReadonlySet<string>
  readonly availablePlaybookIds: ReadonlySet<string>
  readonly installedDiseasePackSpecialties: ReadonlySet<string>
  readonly activeHospitalPackVersion?: string | undefined
  readonly validateOpenUiProgram: (
    program: string,
    options?: { readonly mode?: 'final'; readonly libraryVersion?: string },
  ) => OpenUiValidationResultLike
}

/**
 * Pure static health-check & impact validator for Clinical Applications.
 * Checks schema invariants, HIS operation allowlist intersection, semantic query compilation,
 * OpenUI AST security, sandbox TSX safety, version diff, and upstream dependency impact.
 */
export function validateClinicalApp(input: ValidateAppInput): AppValidationReport {
  const { manifest, sourceFiles } = input
  const issues: AppValidationIssue[] = []
  const impact: AppImpactWarning[] = []

  const capabilities = appPlatformCapabilitiesSchema.parse(manifest.capabilities ?? {})

  // 1. Query validation & unique IDs
  const queryById = new Map<string, AppManifest['queries'][number]>()
  for (const q of manifest.queries) {
    if (queryById.has(q.id)) {
      issues.push({
        severity: 'error',
        category: 'query',
        code: 'duplicate-query-id',
        message: `分析查询 ID "${q.id}" 重复定义。`,
        path: `queries.${q.id}`,
      })
      continue
    }
    queryById.set(q.id, q)
    const datasetKey = resolveAnalyticalQueryDatasetKey(q)
    if (isBuiltInSemanticModelId(datasetKey)) {
      try {
        compileAnalyticalQueryToDuckDbSql(q)
      } catch (error) {
        issues.push({
          severity: 'error',
          category: 'query',
          code: error instanceof SemanticCompileError ? error.code : 'query-compile-error',
          message: error instanceof Error ? error.message : String(error),
          path: `queries.${q.id}`,
        })
      }
      const modelAvailable = input.availableModelIds.has(datasetKey)
      impact.push({
        dependencyKind: 'dataset-model',
        dependencyId: datasetKey,
        status: modelAvailable ? 'ok' : 'degraded',
        message: modelAvailable
          ? `数据模型 "${datasetKey}" (${SEMANTIC_MODEL_SPECS[datasetKey].title}) 可用。`
          : `数据模型 "${datasetKey}" 尚未物化，运行期将按需自动初始化或返回空集。`,
      })
    } else {
      if (
        capabilities.analytics.allowedDatasetKeys.length > 0
        && !capabilities.analytics.allowedDatasetKeys.includes(datasetKey)
      ) {
        issues.push({
          severity: 'error',
          category: 'permissions',
          code: 'dataset-outside-allowed-keys',
          message: `查询 "${q.id}" 引用的 Data Catalog 资产 "${datasetKey}" 不在 capabilities.analytics.allowedDatasetKeys 白名单内。`,
          path: `queries.${q.id}`,
        })
      }
      impact.push({
        dependencyKind: 'dataset-model',
        dependencyId: datasetKey,
        status: 'ok',
        message: `Data Catalog 数据集 "${datasetKey}" 将在运行期经 Policy Gateway 校验后动态编译。`,
      })
    }
  }

  // 2. Declared operations allowlist intersection (App declared ∩ hisOperationCatalog ∩ Actor role)
  const effectiveAllowedOperations: string[] = []
  for (const opId of manifest.declaredOperations) {
    if (FORBIDDEN_OPERATION_PREFIXES.some(prefix => opId.startsWith(prefix))) {
      issues.push({
        severity: 'error',
        category: 'permissions',
        code: 'forbidden-operation-prefix',
        message: `应用禁止声明受限系统操作 "${opId}"（auth.* / agent.* 永久黑名单）。`,
        path: 'declaredOperations',
      })
      continue
    }
    const op = HIS_OPERATION_BY_ID.get(opId)
    if (!op) {
      issues.push({
        severity: 'error',
        category: 'permissions',
        code: 'unknown-his-operation',
        message: `声明的操作 "${opId}" 不存在于 hisOperationCatalog 真源目录中。`,
        path: 'declaredOperations',
      })
      impact.push({
        dependencyKind: 'operation',
        dependencyId: opId,
        status: 'broken',
        message: `未知 HIS 操作 "${opId}"。`,
      })
      continue
    }
    if (manifest.runtimeMode === 'sandbox-tsx' && op.risk === 'high-risk-write') {
      issues.push({
        severity: 'error',
        category: 'permissions',
        code: 'sandbox-high-risk-write-forbidden',
        message: `隔离沙箱应用（sandbox-tsx）默认严格只读，禁止声明高危写操作 "${opId}"；请通过 App Bridge 转交临床助手审批。`,
        path: 'declaredOperations',
      })
      continue
    }
    const rolePermitted = input.actorRoleCode === 'administrator'
      || op.roles.length === 0
      || (op.roles as readonly string[]).includes(input.actorRoleCode)
    if (rolePermitted) {
      effectiveAllowedOperations.push(op.id)
    } else {
      issues.push({
        severity: 'warning',
        category: 'permissions',
        code: 'operation-outside-current-role',
        message: `当前岗位 (${input.actorRoleCode}) 不具备操作 "${op.id}" 权限，运行时按权限交集自动禁用。`,
        path: 'declaredOperations',
      })
    }
  }

  // 3. Pages & Blocks validation
  const seenPageIds = new Set<string>()
  let hasSandboxBlock = false
  for (const page of manifest.pages) {
    if (seenPageIds.has(page.id)) {
      issues.push({
        severity: 'error',
        category: 'schema',
        code: 'duplicate-page-id',
        message: `页面 ID "${page.id}" 重复。`,
        path: `pages.${page.id}`,
      })
    }
    seenPageIds.add(page.id)

    for (const block of page.blocks) {
      if (block.type === 'kpi-grid' || block.type === 'chart' || block.type === 'data-table') {
        if (!queryById.has(block.queryId)) {
          issues.push({
            severity: 'error',
            category: 'query',
            code: 'dangling-query-ref',
            message: `页面 "${page.title}" 的区块 "${block.id}" 引用了不存在的查询 "${block.queryId}"。`,
            path: `pages.${page.id}.blocks.${block.id}`,
          })
        }
      } else if (block.type === 'pivot') {
        const pivotDatasetKey = block.datasetKey ?? block.model
        if (pivotDatasetKey && isBuiltInSemanticModelId(pivotDatasetKey)) {
          const model = SEMANTIC_MODEL_SPECS[pivotDatasetKey]
          const colNames = new Set(model.columns.map(c => c.name))
          for (const d of [block.defaultRowDimension, ...(block.defaultColDimension ? [block.defaultColDimension] : []), ...block.allowedDimensions]) {
            if (!colNames.has(d)) {
              issues.push({
                severity: 'error',
                category: 'query',
                code: 'invalid-pivot-dimension',
                message: `透视表 "${block.title}" 的维度 "${d}" 不存在于模型 "${pivotDatasetKey}" 中。`,
                path: `pages.${page.id}.blocks.${block.id}`,
              })
            }
          }
        }
      } else if (block.type === 'dataset-explorer') {
        if (!capabilities.analytics.enabled) {
          issues.push({
            severity: 'error',
            category: 'permissions',
            code: 'analytics-capability-required',
            message: `数据集探索区块 "${block.title}" 需声明 capabilities.analytics.enabled = true。`,
            path: `pages.${page.id}.blocks.${block.id}`,
          })
        }
        const usesMosaic = block.defaultView === 'mosaic'
          || block.allowedViews.includes('mosaic')
          || block.mosaicSql !== undefined
        if (usesMosaic) {
          if (!capabilities.analytics.allowMosaicSql) {
            issues.push({
              severity: 'error',
              category: 'permissions',
              code: 'mosaic-capability-required',
              message: `Mosaic SQL 探索区块 "${block.title}" 需显式声明 capabilities.analytics.allowMosaicSql = true。`,
              path: `pages.${page.id}.blocks.${block.id}`,
            })
          }
          if (block.mosaicSql) {
            try {
              validateMosaicSandboxSql(block.mosaicSql)
            } catch (error) {
              issues.push({
                severity: 'error',
                category: 'security',
                code: 'invalid-mosaic-sql',
                message: error instanceof Error ? error.message : String(error),
                path: `pages.${page.id}.blocks.${block.id}`,
              })
            }
          }
        }
      } else if (block.type === 'research-evidence') {
        if (!capabilities.research.enabled) {
          issues.push({
            severity: 'error',
            category: 'permissions',
            code: 'research-capability-required',
            message: `科研证据区块 "${block.title}" 需显式声明 capabilities.research.enabled = true。`,
            path: `pages.${page.id}.blocks.${block.id}`,
          })
        }
      } else if (block.type === 'retrieval-feed') {
        if (block.source === 'radar-feed' || block.source === 'radar-digests') {
          if (!capabilities.research.enabled || !capabilities.research.scopes.includes('radar')) {
            issues.push({
              severity: 'error',
              category: 'permissions',
              code: 'radar-capability-required',
              message: `前沿雷达区块 "${block.title}" 需显式声明 capabilities.research.enabled = true 且 scopes 包含 "radar"。`,
              path: `pages.${page.id}.blocks.${block.id}`,
            })
          }
        } else if (!capabilities.retrieval.enabled) {
          issues.push({
            severity: 'error',
            category: 'permissions',
            code: 'retrieval-capability-required',
            message: `医学检索区块 "${block.title}" 需显式声明 capabilities.retrieval.enabled = true。`,
            path: `pages.${page.id}.blocks.${block.id}`,
          })
        }
      } else if (block.type === 'openui') {
        const openUiRes = input.validateOpenUiProgram(block.program, {
          mode: 'final',
          libraryVersion: block.libraryVersion,
        })
        if (!openUiRes.ok) {
          for (const issue of openUiRes.issues.slice(0, 5)) {
            issues.push({
              severity: 'error',
              category: 'openui',
              code: `openui:${issue.code}`,
              message: `OpenUI 区块 "${block.title}" 校验失败：${issue.message}`,
              path: `pages.${page.id}.blocks.${block.id}`,
            })
          }
        }
      } else if (block.type === 'action-bar') {
        for (const action of block.actions) {
          if (action.kind === 'navigate-workspace') {
            if (!action.target.startsWith('/') || action.target.startsWith('//') || /https?:/i.test(action.target)) {
              issues.push({
                severity: 'error',
                category: 'security',
                code: 'unsafe-navigation-target',
                message: `导航动作 "${action.label}" 必须指向 ClinMesh 站内相对路径（如 /consultation 或 /chat）。`,
                path: `pages.${page.id}.blocks.${block.id}`,
              })
            }
          } else if (action.kind === 'his-operation') {
            if (!manifest.declaredOperations.includes(action.target)) {
              issues.push({
                severity: 'error',
                category: 'permissions',
                code: 'undeclared-action-operation',
                message: `动作按钮 "${action.label}" 引用的操作 "${action.target}" 必须在 declaredOperations 中显式声明。`,
                path: `pages.${page.id}.blocks.${block.id}`,
              })
            }
          } else if (action.kind === 'read-playbook') {
            if (!input.availablePlaybookIds.has(action.target)) {
              issues.push({
                severity: 'warning',
                category: 'impact',
                code: 'missing-playbook',
                message: `引用的 Playbook "${action.target}" 未注册。`,
                path: `pages.${page.id}.blocks.${block.id}`,
              })
            }
          }
        }
      } else if (block.type === 'sandbox-tsx') {
        hasSandboxBlock = true
        if (!(block.entryFile in sourceFiles)) {
          issues.push({
            severity: 'error',
            category: 'tsx',
            code: 'missing-tsx-entry',
            message: `沙箱 TSX 区块 "${block.title}" 找不到入口源码文件 "${block.entryFile}"。`,
            path: `pages.${page.id}.blocks.${block.id}`,
          })
        }
      }
    }
  }

  // 4. Sandbox TSX static security scan
  if (hasSandboxBlock || manifest.runtimeMode === 'sandbox-tsx' || Object.keys(sourceFiles).length > 0) {
    issues.push(...scanSandboxTsxSourceFiles(sourceFiles))
  }

  // 5. Upstream impact analysis
  const openUiVer = manifest.dependencies.openUiLibraryVersion
  const openUiSupported = isSupportedOpenUiLibraryVersion(openUiVer)
  impact.push({
    dependencyKind: 'openui-library',
    dependencyId: openUiVer,
    status: openUiSupported ? 'ok' : 'broken',
    message: openUiSupported
      ? `OpenUI 组件库版本 ${openUiVer} 与当前宿主 (${OPENUI_LIBRARY_VERSION}) 兼容。`
      : `不兼容的 OpenUI 组件库版本 ${openUiVer}（当前支持：${SUPPORTED_OPENUI_LIBRARY_VERSIONS.join(', ')}）。`,
  })
  if (!openUiSupported) {
    issues.push({
      severity: 'error',
      category: 'impact',
      code: 'unsupported-openui-version',
      message: `依赖的 OpenUI 组件库版本 "${openUiVer}" 不受当前宿主支持。`,
      path: 'dependencies.openUiLibraryVersion',
    })
  }

  for (const spec of manifest.dependencies.diseasePackSpecialties) {
    const matched = input.installedDiseasePackSpecialties.has(spec)
    impact.push({
      dependencyKind: 'disease-pack',
      dependencyId: spec,
      status: matched ? 'ok' : 'degraded',
      message: matched
        ? `当前实例已挂载 "${spec}" 专科 Disease Pack（单向只读联动，不改写其临床规则）。`
        : `当前实例尚未安装 "${spec}" 专科 Disease Pack，应用将继续基于开源队列与通用临床视图只读运行。`,
    })
  }

  for (const pbId of manifest.dependencies.playbookIds) {
    const exists = input.availablePlaybookIds.has(pbId)
    impact.push({
      dependencyKind: 'playbook',
      dependencyId: pbId,
      status: exists ? 'ok' : 'degraded',
      message: exists
        ? `关联 Playbook "${pbId}" 就绪。`
        : `关联 Playbook "${pbId}" 未找到。`,
    })
  }

  if (manifest.dependencies.hospitalPackMinVersion && input.activeHospitalPackVersion) {
    const activeVer = input.activeHospitalPackVersion
    const minVer = manifest.dependencies.hospitalPackMinVersion
    const compatible = activeVer.localeCompare(minVer) >= 0
    impact.push({
      dependencyKind: 'disease-pack',
      dependencyId: `hospital-pack:${minVer}`,
      status: compatible ? 'ok' : 'degraded',
      message: compatible
        ? `当前医院配置包版本 (${activeVer}) 满足最低要求 (${minVer})。`
        : `当前医院配置包版本 (${activeVer}) 低于应用声明最低要求 (${minVer})，请确认目录兼容。`,
    })
    if (!compatible) {
      issues.push({
        severity: 'warning',
        category: 'impact',
        code: 'hospital-pack-version-below-min',
        message: `医院配置包当前版本 ${activeVer} 低于声明最低版本 ${minVer}。`,
        path: 'dependencies.hospitalPackMinVersion',
      })
    }
  }

  const errorCount = issues.filter(i => i.severity === 'error').length
  const warningCount = issues.filter(i => i.severity === 'warning').length
  const diffFromPublished = diffAppManifests(
    input.publishedManifest ?? null,
    input.publishedSourceFiles ?? null,
    manifest,
    sourceFiles,
  )

  const dedupedImpact: AppImpactWarning[] = []
  const seenImpactKeys = new Set<string>()
  for (const item of impact) {
    const key = `${item.dependencyKind}:${item.dependencyId}`
    if (seenImpactKeys.has(key)) continue
    seenImpactKeys.add(key)
    dedupedImpact.push(item)
  }

  return {
    ok: errorCount === 0,
    errorCount,
    warningCount,
    checkedAt: new Date().toISOString(),
    issues,
    impact: dedupedImpact,
    diffFromPublished,
    effectiveAllowedOperations,
  }
}
