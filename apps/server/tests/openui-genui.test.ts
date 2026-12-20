import { describe, expect, it } from 'vitest'
import { createPresentationToolsBundle, parseVerifiedWidgetReceipt } from '../src/modules/agent-runtime/domain/agent-presentation-tools.ts'
import type { ArtifactToolPort } from '../src/modules/agent-runtime/ports.ts'

const stubArtifacts = {} as unknown as ArtifactToolPort

function createBundle(genUiMode: 'auto' | 'openui' | 'html' = 'auto') {
  return createPresentationToolsBundle({
    artifacts: stubArtifacts,
    resolveSessionContext: async () => ({
      sessionId: 'asess-test-1',
      kind: 'clinician-assistant',
      presentationEnabled: true,
      genUiMode,
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      roleCode: 'outpatient-doctor',
      actorId: 'actor-doc-1',
      encounterId: 'enc-1',
      caseId: 'case-1',
      patientId: 'pat-1',
    }),
  })
}

const mockApi = {
  conversationId: 1 as never,
  callId: 'call-openui-1',
  signal: new AbortController().signal,
} as never
const mockContext = {} as never

function extractText(result: unknown): { isError?: boolean; text: string } {
  const res = result as { isError?: boolean; output?: Array<{ type: string; text?: string }> }
  const text = (res.output ?? []).map(part => (part.type === 'text' ? (part.text ?? '') : '')).join('\n')
  return { ...(res.isError === undefined ? {} : { isError: res.isError }), text }
}

describe('agent-runtime OpenUI v2 presentation tools', () => {
  it('loads openui guideline without read_platform_skill residue and validates show_openui_widget', async () => {
    const bundle = createBundle('auto')
    const loadTool = bundle.openUiTools.find(t => t.name === 'load_ui_guidelines')!
    const guideRes = extractText(await loadTool.execute({ modules: ['openui'] }, mockApi, mockContext))
    expect(guideRes.isError).toBeUndefined()
    expect(guideRes.text).toContain('cm-openui-v2')
    expect(guideRes.text).not.toContain('read_platform_skill')

    const showTool = bundle.openUiTools.find(t => t.name === 'show_openui_widget')!
    const validRes = extractText(await showTool.execute({
      title: '胸痛门诊关键指标',
      program: [
        'root = Col([title, m1])',
        'title = Title("胸痛关键指标", "md")',
        'm1 = Metric("心率", 76, "次/分", "窦性", "default")',
      ].join('\n'),
    }, mockApi, mockContext))
    expect(validRes.isError).toBeUndefined()
    const receipt = parseVerifiedWidgetReceipt(validRes.text)
    expect(receipt).toMatchObject({
      ok: true,
      kind: 'widget',
      format: 'openui',
      title: '胸痛门诊关键指标',
      libraryVersion: 'cm-openui-v2',
    })
  })

  it('rejects unsafe OpenUI programs and blocks show_openui_widget when genUiMode is html', async () => {
    const autoBundle = createBundle('auto')
    const showTool = autoBundle.openUiTools.find(t => t.name === 'show_openui_widget')!
    const badRes = extractText(await showTool.execute({
      title: '越界路径',
      program: 'root = Col([n])\nn = NavButton("越界", "/apps/foo")',
    }, mockApi, mockContext))
    expect(badRes.isError).toBe(true)
    expect(badRes.text).not.toContain('read_platform_skill')

    const htmlBundle = createBundle('html')
    const htmlShowTool = htmlBundle.openUiTools.find(t => t.name === 'show_openui_widget')!
    const blockedRes = extractText(await htmlShowTool.execute({
      title: '禁止',
      program: 'root = Col([t])\nt = Text("ok")',
    }, mockApi, mockContext))
    expect(blockedRes.isError).toBe(true)
  })
})
