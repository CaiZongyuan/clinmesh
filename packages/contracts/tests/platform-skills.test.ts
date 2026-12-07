import { describe, expect, it } from 'vitest'
import {
  platformViewContextSchema,
  uiOpenSpacePayloadSchema,
} from '../src/agent-sessions.ts'
import {
  analyticalQueryDefinitionSchema,
  resolveAnalyticalQueryDatasetKey,
} from '../src/analytics.ts'
import {
  APP_MANIFEST_SCHEMA_VERSION,
  appManifestSchema,
  appPlatformAnalyticsRequestSchema,
} from '../src/applications.ts'
import {
  CLINMESH_OPENUI_V1_ALLOWED_COMPONENTS,
  OPENUI_LIBRARY_V1,
  OPENUI_LIBRARY_V2,
  OPENUI_LIBRARY_VERSION,
  SUPPORTED_OPENUI_LIBRARY_VERSIONS,
  getOpenUiAllowedComponentsForVersion,
  isSafeOpenUiNavPath,
} from '../src/openui.ts'
import {
  ALL_PLATFORM_SKILL_IDS,
  LEGACY_PLAYBOOK_SKILL_PROJECTIONS,
  platformSkillFrontmatterSchema,
} from '../src/platform-skills.ts'

describe('Platform orchestration, composable apps, OpenUI v2 & Skills contracts', () => {
  it('supports backward-compatible analytical model & arbitrary catalog datasetKey including uppercase NHANES columns', () => {
    const legacy = analyticalQueryDefinitionSchema.parse({
      id: 'q_legacy',
      title: '传统模型查询',
      model: 'specialty_diabetes_cohort',
      dimensions: ['risk_tier'],
      measures: [{ id: 'n', label: '例数', agg: 'count' }],
    })
    expect(resolveAnalyticalQueryDatasetKey(legacy)).toBe('specialty_diabetes_cohort')

    const nhanes = analyticalQueryDefinitionSchema.parse({
      id: 'q_nhanes',
      title: 'NHANES 真实观测队列',
      datasetKey: 'nhanes-diabetes-ckd-gold@1.0.0',
      dimensions: ['RIAGENDR'],
      measures: [{ id: 'mean_hba1c', label: 'HbA1c 均值', agg: 'avg', field: 'LBXGH' }],
      filters: [{ field: 'RIDAGEYR', op: 'gte', value: 18 }],
    })
    expect(resolveAnalyticalQueryDatasetKey(nhanes)).toBe('nhanes-diabetes-ckd-gold@1.0.0')

    expect(() => analyticalQueryDefinitionSchema.parse({
      id: 'q_bad',
      title: '缺少数据源',
    })).toThrow()

    expect(() => analyticalQueryDefinitionSchema.parse({
      id: 'q_traversal',
      title: '路径穿越',
      datasetKey: '../secret.sqlite',
    })).toThrow()
  })

  it('defaults legacy appManifestSchema capabilities to minimal-privilege read-only analytics', () => {
    const parsed = appManifestSchema.parse({
      schemaVersion: APP_MANIFEST_SCHEMA_VERSION,
      slug: 'legacy-board',
      title: '兼容旧应用',
      pages: [
        {
          id: 'main',
          title: '总览',
          blocks: [{ id: 'md1', type: 'markdown', content: '说明' }],
        },
      ],
    })
    expect(parsed.capabilities.analytics.enabled).toBe(true)
    expect(parsed.capabilities.analytics.allowMosaicSql).toBe(false)
    expect(parsed.capabilities.research.enabled).toBe(false)
    expect(parsed.capabilities.retrieval.enabled).toBe(false)
    expect(parsed.capabilities.compute.enabled).toBe(false)

    const analyticsReq = appPlatformAnalyticsRequestSchema.parse({
      operation: { kind: 'inspect-dataset', datasetKey: 'open_pima_diabetes' },
    })
    expect(analyticsReq.operation.kind).toBe('inspect-dataset')
  })

  it('maintains OpenUI v1/v2 version isolation and enforces strict safe navigation paths', () => {
    expect(OPENUI_LIBRARY_VERSION).toBe(OPENUI_LIBRARY_V2)
    expect(SUPPORTED_OPENUI_LIBRARY_VERSIONS).toEqual([OPENUI_LIBRARY_V1, OPENUI_LIBRARY_V2])

    const v1Set = getOpenUiAllowedComponentsForVersion(OPENUI_LIBRARY_V1)
    const v2Set = getOpenUiAllowedComponentsForVersion(OPENUI_LIBRARY_V2)
    expect(v1Set.size).toBe(CLINMESH_OPENUI_V1_ALLOWED_COMPONENTS.length)
    expect(v1Set.has('Tabs')).toBe(false)
    expect(v1Set.has('NavButton')).toBe(false)
    expect(v2Set.has('Tabs')).toBe(true)
    expect(v2Set.has('EvidenceCard')).toBe(true)
    expect(v2Set.has('NavButton')).toBe(true)
    expect(v2Set.has('AskAssistantButton')).toBe(true)

    expect(isSafeOpenUiNavPath('/data')).toBe(true)
    expect(isSafeOpenUiNavPath('/data?tab=explorer&dataset=specialty_diabetes_cohort')).toBe(true)
    expect(isSafeOpenUiNavPath('/research?tab=projects')).toBe(true)
    expect(isSafeOpenUiNavPath('/apps/app-builtin-cardiorenal-evidence-hub')).toBe(true)
    expect(isSafeOpenUiNavPath('/settings/models')).toBe(true)

    expect(isSafeOpenUiNavPath('https://evil.example/phish')).toBe(false)
    expect(isSafeOpenUiNavPath('//evil.example')).toBe(false)
    expect(isSafeOpenUiNavPath('/api/his/v1/auth/logout')).toBe(false)
    expect(isSafeOpenUiNavPath('/fhir/R5/Patient')).toBe(false)
    expect(isSafeOpenUiNavPath('/data/../settings')).toBe(false)
    expect(isSafeOpenUiNavPath('/data/%2e%2e/settings')).toBe(false)
    expect(isSafeOpenUiNavPath('javascript:alert(1)')).toBe(false)
  })

  it('validates PlatformViewContext, uiOpenSpacePayloadSchema, and 15 Platform Skills metadata', () => {
    const view = platformViewContextSchema.parse({
      space: 'data',
      path: '/data',
      sectionKey: 'dataSpace',
      activeTab: 'explorer',
      experienceMode: 'advanced',
      entities: { datasetKey: 'specialty_diabetes_cohort', explorerEngine: 'perspective' },
    })
    expect(view.space).toBe('data')

    const nav = uiOpenSpacePayloadSchema.parse({
      space: 'research',
      researchTarget: { tab: 'projects', projectId: 'rproj-1' },
      openAssistantDrawer: true,
    })
    expect(nav.space).toBe('research')
    expect(() => uiOpenSpacePayloadSchema.parse({})).toThrow()

    expect(ALL_PLATFORM_SKILL_IDS).toHaveLength(15)
    expect(LEGACY_PLAYBOOK_SKILL_PROJECTIONS).toHaveLength(11)
    const fm = platformSkillFrontmatterSchema.parse({
      name: 'clinmesh-openui',
      description: 'OpenUI runtime skill',
      domain: 'openui',
      references: [{ path: 'references/templates.md', summary: '黄金模板集' }],
    })
    expect(fm.version).toBe(1)
  })
})
