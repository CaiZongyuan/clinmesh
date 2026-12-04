import { describe, expect, it } from 'vitest'
import {
  agentContentBlockSchema,
  clinicianMemoryStatusSchema,
  createAgentSessionRequestSchema,
  renameAgentSessionRequestSchema,
  sendAgentMessageRequestSchema,
} from '../src/agent-sessions.ts'
import {
  OPENUI_BUDGETS,
  OPENUI_LIBRARY_VERSION,
} from '../src/openui.ts'
import {
  ARTIFACT_MAX_CONTENT_BYTES,
  ARTIFACT_MAX_SOURCES,
  ARTIFACT_MAX_TITLE_LENGTH,
  WIDGET_RUNTIME_VERSION,
  artifactIdSchema,
  artifactVersionIdSchema,
  boundedArtifactContentSchema,
  promoteWidgetToArtifactRequestSchema,
  restoreArtifactVersionRequestSchema,
  uiGuidelineModuleSchema,
  widgetContentResponseSchema,
} from '../src/artifacts.ts'

describe('Artifacts & Presentation Contracts', () => {
  it('preserves backward compatibility with legacy agentContentBlockSchema blocks and validates new widget/artifact blocks', () => {
    expect(agentContentBlockSchema.parse({ type: 'text', text: '临床回复' })).toEqual({
      type: 'text',
      text: '临床回复',
    })
    expect(agentContentBlockSchema.parse({ type: 'thinking', thinking: '逐步排查' })).toEqual({
      type: 'thinking',
      thinking: '逐步排查',
    })
    expect(agentContentBlockSchema.parse({
      type: 'tool-call',
      callId: 'call-1',
      name: 'doctor_case_get',
      argumentsJson: '{}',
      status: 'done',
    }).type).toBe('tool-call')

    const widget = agentContentBlockSchema.parse({
      type: 'widget',
      callId: 'call-w1',
      title: '检验趋势图',
      status: 'ready',
      runtimeVersion: WIDGET_RUNTIME_VERSION,
      revision: 1200,
      contentRef: '/api/agents/sessions/asess-1/widgets/call-w1',
      contentBytes: 1200,
      sources: [{ kind: 'lab', label: '血常规 WBC', observedAt: '2026-11-29T08:00:00Z' }],
    })
    expect(widget.type).toBe('widget')

    const artifact = agentContentBlockSchema.parse({
      type: 'artifact',
      callId: 'call-a1',
      artifactId: 'art_00000001abcdef',
      versionId: 'artv_00000001abcdef',
      revision: 2,
      artifactType: 'html',
      title: '病例时间轴报告',
      status: 'ready',
    })
    expect(artifact.type).toBe('artifact')
  })

  it('enforces 128 KiB UTF-8 content cap, 160-char title cap, 24-source cap, and strict IDs', () => {
    const withinLimit = 'a'.repeat(ARTIFACT_MAX_CONTENT_BYTES)
    expect(boundedArtifactContentSchema.safeParse(withinLimit).success).toBe(true)
    const overLimit = '中'.repeat(Math.ceil(ARTIFACT_MAX_CONTENT_BYTES / 3) + 1)
    expect(boundedArtifactContentSchema.safeParse(overLimit).success).toBe(false)

    expect(artifactIdSchema.safeParse('art_0123456789ab').success).toBe(true)
    expect(artifactIdSchema.safeParse('../etc/passwd').success).toBe(false)
    expect(artifactVersionIdSchema.safeParse('artv_0123456789abcdef').success).toBe(true)
    expect(artifactVersionIdSchema.safeParse('bad-id').success).toBe(false)

    expect(promoteWidgetToArtifactRequestSchema.safeParse({
      sessionId: 'asess-1',
      callId: 'call-1',
      title: 'a'.repeat(ARTIFACT_MAX_TITLE_LENGTH + 1),
    }).success).toBe(false)

    const tooManySources = Array.from({ length: ARTIFACT_MAX_SOURCES + 1 }, (_, i) => ({
      kind: 'lab' as const,
      label: `指标 ${i}`,
    }))
    expect(agentContentBlockSchema.safeParse({
      type: 'widget',
      callId: 'call-w2',
      title: 'Too many sources',
      status: 'ready',
      runtimeVersion: WIDGET_RUNTIME_VERSION,
      revision: 1,
      sources: tooManySources,
    }).success).toBe(false)
  })

  it('validates presentationEnabled switches, focusedArtifact attachment, restore payload, and disabled memory status', () => {
    expect(createAgentSessionRequestSchema.parse({ presentationEnabled: false }).presentationEnabled).toBe(false)
    expect(renameAgentSessionRequestSchema.parse({ presentationEnabled: true }).presentationEnabled).toBe(true)
    expect(sendAgentMessageRequestSchema.parse({
      content: '请把纵轴改为双坐标',
      focusedArtifact: {
        artifactId: 'art_0123456789ab',
        versionId: 'artv_0123456789abcdef',
        title: '检验趋势图',
      },
    }).focusedArtifact?.artifactId).toBe('art_0123456789ab')

    expect(restoreArtifactVersionRequestSchema.safeParse({
      expectedVersionId: 'artv_0123456789abcdef',
    }).success).toBe(true)

    expect(clinicianMemoryStatusSchema.parse('disabled')).toBe('disabled')
  })

  it('validates OpenUI widget blocks, widget content responses, opt-in genUiMode, and openui guideline module without breaking HTML defaults', () => {
    // Legacy HTML widget block with format omitted still parses cleanly
    const legacyWidget = agentContentBlockSchema.parse({
      type: 'widget',
      callId: 'call-legacy-html',
      title: '历史 HTML 小组件',
      status: 'ready',
      runtimeVersion: WIDGET_RUNTIME_VERSION,
      revision: 300,
      contentRef: '/api/agents/sessions/asess-1/widgets/call-legacy-html',
    })
    expect(legacyWidget.type).toBe('widget')
    if (legacyWidget.type === 'widget') {
      expect(legacyWidget.format).toBeUndefined()
    }

    // OpenUI streaming widget block carries bounded previewProgram and libraryVersion
    const openUiStreaming = agentContentBlockSchema.parse({
      type: 'widget',
      callId: 'call-openui-1',
      title: '近期血压趋势',
      status: 'streaming',
      format: 'openui',
      libraryVersion: OPENUI_LIBRARY_VERSION,
      runtimeVersion: WIDGET_RUNTIME_VERSION,
      revision: 220,
      previewProgram: 'root = Col([Title("近期血压趋势")])',
    })
    expect(openUiStreaming.type).toBe('widget')
    if (openUiStreaming.type === 'widget') {
      expect(openUiStreaming.format).toBe('openui')
      expect(openUiStreaming.libraryVersion).toBe(OPENUI_LIBRARY_VERSION)
      expect(openUiStreaming.previewProgram).toContain('Col')
    }

    // OpenUI settled content response keeps html: '' while supplying format + program + libraryVersion
    const content = widgetContentResponseSchema.parse({
      sessionId: 'asess-1',
      callId: 'call-openui-1',
      title: '近期血压趋势',
      format: 'openui',
      html: '',
      program: 'root = Col([Title("近期血压趋势")])',
      libraryVersion: OPENUI_LIBRARY_VERSION,
      runtimeVersion: WIDGET_RUNTIME_VERSION,
      contentBytes: 38,
      sources: [{ kind: 'vital', label: '诊室血压' }],
      status: 'ready',
    })
    expect(content.format).toBe('openui')
    expect(content.program).toContain('Col')

    expect(createAgentSessionRequestSchema.parse({ genUiMode: 'auto' }).genUiMode).toBe('auto')
    expect(createAgentSessionRequestSchema.parse({ genUiMode: 'openui' }).genUiMode).toBe('openui')
    expect(renameAgentSessionRequestSchema.parse({ genUiMode: 'html' }).genUiMode).toBe('html')
    expect(uiGuidelineModuleSchema.parse('openui')).toBe('openui')
    expect(OPENUI_BUDGETS.maxProgramBytes).toBe(64 * 1024)
  })
})
