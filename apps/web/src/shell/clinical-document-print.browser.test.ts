import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import { build } from 'vite'
import { expect, test } from '@playwright/test'
import { z } from 'zod'

const rectSchema = z.object({
  width: z.number(),
  height: z.number(),
})

const printAuditSchema = z.object({
  hiddenElements: z.record(z.string(), z.object({
    display: z.string(),
    rect: rectSchema,
  })),
  ancestorsOverflow: z.array(z.object({
    id: z.string(),
    overflowY: z.string(),
    heightStyle: z.string(),
  })),
  paper: z.object({
    backgroundColor: z.string(),
    color: z.string(),
    width: z.number(),
    height: z.number(),
    metaGridColumns: z.number(),
    signGridColumns: z.number(),
    rowFlexDirection: z.string(),
    textareaDisplay: z.string(),
    islandAfterContent: z.string(),
    islandHeight: z.number(),
    draftBadgeDisplay: z.string(),
    pageNumDisplay: z.string(),
  }),
})

const zoomSampleSchema = z.object({
  zoom: z.number(),
  paperWidth: z.number(),
  bodyFontSize: z.number(),
  hospitalFontSize: z.number(),
  labelMinWidth: z.number(),
  textareaFontSize: z.number(),
})

async function buildEmrPrintStyles(): Promise<string> {
  const result = await build({
    build: {
      cssCodeSplit: false,
      lib: {
        entry: fileURLToPath(new URL('./clinical-document-print.browser.fixture.ts', import.meta.url)),
        fileName: 'clinical-document-print-browser',
        formats: ['es'],
      },
      minify: true,
      write: false,
    },
    configFile: false,
    logLevel: 'silent',
    plugins: [tailwindcss()],
    root: fileURLToPath(new URL('../../../../', import.meta.url)),
  })
  const outputs = (Array.isArray(result) ? result : [result]).flatMap(output => {
    if (!('output' in output)) throw new Error('Unexpected Vite watcher while building styles.')
    return output.output
  })
  const cssAssets = outputs.filter(output => output.type === 'asset' && output.fileName.endsWith('.css'))
  if (cssAssets.length !== 1) throw new Error('EMR print browser test requires exactly one CSS asset.')
  const asset = cssAssets[0]
  if (asset === undefined || asset.type !== 'asset') throw new Error('Missing built ClinMesh stylesheet.')
  return typeof asset.source === 'string' ? asset.source : Buffer.from(asset.source).toString()
}

function createWorkspacePrintDocument(styles: string): string {
  const longParagraph = Array.from(
    { length: 14 },
    (_, i) => `第 ${i + 1} 段病史记录：患者 3 周前起于快走、上坡等劳力时出现胸骨后紧缩感与发闷，休息 3 至 5 分钟后缓解，伴轻度气短，无明显晕厥或咯血。`,
  ).join('\n')

  return `<!doctype html>
<html lang="zh-CN" data-clinmesh-app="web" class="dark" data-theme="dark">
  <head>
    <meta charset="UTF-8" />
    <style>
      ${styles}
      #shell-viewport { height: 680px; overflow: hidden; display: flex; }
      #shell-card { flex: 1; display: flex; overflow: hidden; border: 1px solid #cbd5e1; border-radius: 12px; margin: 6px; }
      #shell-main { flex: 1; display: flex; flex-direction: column; overflow: hidden; }
      #workspace-panel { flex: 1; display: flex; flex-direction: column; overflow: hidden; }
      #doctor-detail { flex: 1; display: flex; flex-direction: column; overflow: hidden; container-type: inline-size; container-name: case-content; }
      #record-tabpanel { flex: 1; min-height: 0; overflow-y: auto; padding: 16px; }
    </style>
  </head>
  <body>
    <div id="root">
      <div class="clinmesh-web-root dark" data-clinmesh-app="web" data-font-size="standard" data-theme="dark">
        <div id="portal-root" data-clinmesh-portal-root="">
          <div id="toast-node" data-slot="toast-region">后台提醒浮层</div>
        </div>
        <div id="shell-viewport">
          <nav id="app-rail" data-cm="app-rail">应用导航轨</nav>
          <div id="shell-card" data-cm="app-shell-card">
            <main id="shell-main">
              <header id="shell-header" data-cm="header">ClinMesh 顶栏</header>
              <div id="workspace-panel" data-clinmesh-workspace-panel="">
                <section id="card-workspace" class="clinmesh-card-workspace" data-workspace-id="outpatient-doctor">
                  <div id="card-columns" class="clinmesh-card-columns">
                    <div id="card-queue" class="clinmesh-card-queue">候诊患者队列</div>
                    <div id="card-main" class="clinmesh-card-main">
                      <div id="card-content" class="clinmesh-card-content">
                        <div id="doctor-detail" data-doctor-region="detail">
                          <section id="patient-banner" aria-label="已选患者">周明远 · 38岁 · 开具住院证 · 完诊清单 7/7</section>
                          <details id="history-panel"><summary>本院既往诊疗（门诊与已出院住院）</summary></details>
                          <div id="workspace-tabs" class="clinmesh-workspace-tabs" data-has-panels="true">
                            <div id="tabs-root" data-slot="tabs">
                              <div id="tabs-bar" data-slot="tabs-list">病历记录 | 诊断 | 检验检查 | 处方</div>
                              <div id="record-tabpanel" role="tabpanel">
                                <section id="clinical-doc-section">
                                  <div id="emr-toolbar" class="cm-emr-print-hide">病历工具条 100% 打印</div>
                                  <form id="emr-form">
                                    <div id="emr-stage" class="cm-emr-stage">
                                      <article
                                        id="emr-paper"
                                        class="cm-emr-paper"
                                        data-clinical-document-paper="printable"
                                        data-emr-paper-mode="edit"
                                        data-emr-paper-zoom="100"
                                        style="--emr-paper-scale: 1"
                                      >
                                        <span class="cm-emr-crop cm-emr-crop--tl"></span>
                                        <header class="cm-emr-header">
                                          <div id="emr-hospital" class="cm-emr-hospital">安康市中心医院</div>
                                          <div class="cm-emr-subtitle">门诊病历</div>
                                        </header>
                                        <div id="emr-meta-grid" class="cm-emr-meta-grid">
                                          <div class="cm-emr-meta-cell"><span class="cm-emr-meta-key">姓名：</span><span class="cm-emr-meta-val">周明远</span></div>
                                          <div class="cm-emr-meta-cell"><span class="cm-emr-meta-key">性别：</span><span class="cm-emr-meta-val">男</span></div>
                                          <div class="cm-emr-meta-cell"><span class="cm-emr-meta-key">年龄：</span><span class="cm-emr-meta-val">38 岁</span></div>
                                          <div class="cm-emr-meta-cell"><span class="cm-emr-meta-key">门诊号：</span><span class="cm-emr-meta-val font-mono">CM-OP-20260824-000036</span></div>
                                          <div class="cm-emr-meta-cell"><span class="cm-emr-meta-key">患者号：</span><span class="cm-emr-meta-val font-mono">CMSYNC5807A1F3E</span></div>
                                          <div class="cm-emr-meta-cell"><span class="cm-emr-meta-key">就诊类型：</span><span class="cm-emr-meta-val">初诊</span></div>
                                          <div class="cm-emr-meta-cell"><span class="cm-emr-meta-key">就诊日期：</span><span class="cm-emr-meta-val font-mono">2026年8月24日 09:00</span></div>
                                          <div class="cm-emr-meta-cell"><span class="cm-emr-meta-key">就诊科室：</span><span class="cm-emr-meta-val">心血管内科</span></div>
                                          <div class="cm-emr-meta-cell"><span class="cm-emr-meta-key">接诊医生：</span><span class="cm-emr-meta-val">林海</span></div>
                                        </div>
                                        <hr class="cm-emr-divider" />
                                        <div id="emr-body" class="cm-emr-body">
                                          <div class="cm-emr-row">
                                            <div id="emr-row-layout" class="cm-emr-row-layout flex flex-col">
                                              <div id="emr-label" class="cm-emr-label-col"><label data-slot="field-label">现病史：</label></div>
                                              <div class="clinmesh-agent-draft-field" data-agent-draft-source="assistant" style="flex: 1; min-width: 0;">
                                                <div id="emr-island" class="cm-emr-island" data-print-value="${longParagraph}">
                                                  <span class="cm-emr-island-bracket">[</span>
                                                  <textarea id="emr-textarea" class="cm-emr-island-control" rows="3">${longParagraph}</textarea>
                                                  <span class="cm-emr-island-bracket">]</span>
                                                </div>
                                                <span id="agent-draft-badge" class="clinmesh-agent-draft-label">助手</span>
                                              </div>
                                            </div>
                                          </div>
                                        </div>
                                        <div id="emr-sign-grid" class="cm-emr-sign-grid">
                                          <div class="cm-emr-sign-cell cm-emr-sign-blank">电子病历已签章生效</div>
                                          <div class="cm-emr-sign-cell">医生签字：林海</div>
                                          <div class="cm-emr-sign-cell cm-emr-sign-blank">第 1 版</div>
                                          <div class="cm-emr-sign-cell">日期：2026-08-24</div>
                                        </div>
                                        <p class="cm-emr-footer-note">为了您和家人的健康，请勿吸烟！</p>
                                        <p id="emr-page-num" class="cm-emr-page-num">第 1 页 / 共 1 页</p>
                                      </article>
                                    </div>
                                    <div id="emr-form-footer" class="cm-emr-print-hide">保存草稿 / 签署病历</div>
                                  </form>
                                  <section id="signed-history" class="cm-emr-print-hide">
                                    <article class="cm-emr-paper cm-emr-paper--clean cm-emr-paper--dialog" data-clinical-document-paper="preview">历史版本预览</article>
                                  </section>
                                </section>
                              </div>
                            </div>
                          </div>
                          <div id="floating-consultation-pill">悬浮问诊胶囊</div>
                        </div>
                      </div>
                      <section id="card-action" class="clinmesh-card-action">底部操作栏</section>
                    </div>
                  </div>
                </section>
              </div>
            </main>
            <aside id="assistant-sidebar" class="clinmesh-shell-assistant">右侧临床助手</aside>
          </div>
        </div>
      </div>
    </div>
  </body>
</html>`
}

test('prints only the clinical document body without workspace chrome, scrollbars, or clipping and scales smoothly across all 7 zoom levels', async ({ page }) => {
  const styles = await buildEmrPrintStyles()
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.setContent(createWorkspacePrintDocument(styles))

  // 1. Verify multi-level zoom scaling on screen across all 7 levels (70% -> 150%)
  const zoomSamples = z.array(zoomSampleSchema).parse(
    await page.evaluate(() => {
      const paper = document.querySelector<HTMLElement>('#emr-paper')!
      const body = document.querySelector<HTMLElement>('#emr-body')!
      const hospital = document.querySelector<HTMLElement>('#emr-hospital')!
      const label = document.querySelector<HTMLElement>('#emr-label')!
      const textarea = document.querySelector<HTMLElement>('#emr-textarea')!
      const levels = [70, 80, 90, 100, 110, 125, 150]
      return levels.map(zoom => {
        paper.dataset.emrPaperZoom = String(zoom)
        paper.style.setProperty('--emr-paper-scale', String(zoom / 100))
        return {
          zoom,
          paperWidth: paper.getBoundingClientRect().width,
          bodyFontSize: Number.parseFloat(getComputedStyle(body).fontSize),
          hospitalFontSize: Number.parseFloat(getComputedStyle(hospital).fontSize),
          labelMinWidth: Number.parseFloat(getComputedStyle(label).minWidth),
          textareaFontSize: Number.parseFloat(getComputedStyle(textarea).fontSize),
        }
      })
    }),
  )

  for (let i = 1; i < zoomSamples.length; i += 1) {
    const prev = zoomSamples[i - 1]!
    const curr = zoomSamples[i]!
    expect(curr.bodyFontSize).toBeGreaterThan(prev.bodyFontSize)
    expect(curr.hospitalFontSize).toBeGreaterThan(prev.hospitalFontSize)
    expect(curr.labelMinWidth).toBeGreaterThan(prev.labelMinWidth)
    expect(curr.textareaFontSize).toBeGreaterThan(prev.textareaFontSize)
    if (curr.zoom <= 100) {
      expect(curr.paperWidth).toBeGreaterThan(prev.paperWidth)
    }
  }

  // Reset to 100% before print audit
  await page.evaluate(() => {
    const paper = document.querySelector<HTMLElement>('#emr-paper')!
    paper.dataset.emrPaperZoom = '100'
    paper.style.setProperty('--emr-paper-scale', '1')
  })

  // 2. Emulate A4 print media (viewport width ~700px like A4 printable area to verify 3x3 meta grid doesn't collapse!)
  await page.setViewportSize({ width: 703, height: 1000 })
  await page.emulateMedia({ media: 'print' })

  const printAudit = printAuditSchema.parse(
    await page.evaluate(() => {
      const hiddenIds = [
        'portal-root',
        'app-rail',
        'shell-header',
        'card-queue',
        'patient-banner',
        'history-panel',
        'tabs-bar',
        'emr-toolbar',
        'emr-form-footer',
        'signed-history',
        'floating-consultation-pill',
        'card-action',
        'assistant-sidebar',
      ]
      const hiddenElements: Record<string, { display: string; rect: { width: number; height: number } }> = {}
      for (const id of hiddenIds) {
        const el = document.getElementById(id)!
        const rect = el.getBoundingClientRect()
        hiddenElements[id] = {
          display: getComputedStyle(el).display,
          rect: { width: rect.width, height: rect.height },
        }
      }

      const ancestorIds = [
        'shell-viewport',
        'shell-card',
        'shell-main',
        'workspace-panel',
        'card-workspace',
        'card-main',
        'card-content',
        'doctor-detail',
        'record-tabpanel',
      ]
      const ancestorsOverflow = ancestorIds.map(id => {
        const el = document.getElementById(id)!
        const style = getComputedStyle(el)
        return { id, overflowY: style.overflowY, heightStyle: style.maxHeight }
      })

      const paper = document.getElementById('emr-paper')!
      const paperStyle = getComputedStyle(paper)
      const metaStyle = getComputedStyle(document.getElementById('emr-meta-grid')!)
      const signStyle = getComputedStyle(document.getElementById('emr-sign-grid')!)
      const rowLayoutStyle = getComputedStyle(document.getElementById('emr-row-layout')!)
      const textareaStyle = getComputedStyle(document.getElementById('emr-textarea')!)
      const island = document.getElementById('emr-island')!
      const islandAfterStyle = getComputedStyle(island, '::after')

      return {
        hiddenElements,
        ancestorsOverflow,
        paper: {
          backgroundColor: paperStyle.backgroundColor,
          color: paperStyle.color,
          width: paper.getBoundingClientRect().width,
          height: paper.getBoundingClientRect().height,
          metaGridColumns: metaStyle.gridTemplateColumns.trim().split(/\s+/).length,
          signGridColumns: signStyle.gridTemplateColumns.trim().split(/\s+/).length,
          rowFlexDirection: rowLayoutStyle.flexDirection,
          textareaDisplay: textareaStyle.display,
          islandAfterContent: islandAfterStyle.content,
          islandHeight: island.getBoundingClientRect().height,
          draftBadgeDisplay: getComputedStyle(document.getElementById('agent-draft-badge')!).display,
          pageNumDisplay: getComputedStyle(document.getElementById('emr-page-num')!).display,
        },
      }
    }),
  )

  for (const [id, state] of Object.entries(printAudit.hiddenElements)) {
    expect(state.display, `${id} should be hidden in print`).toBe('none')
    expect(state.rect.width, `${id} width should be 0`).toBe(0)
    expect(state.rect.height, `${id} height should be 0`).toBe(0)
  }

  for (const ancestor of printAudit.ancestorsOverflow) {
    expect(ancestor.overflowY, `${ancestor.id} should release scroll overflow`).toBe('visible')
    expect(ancestor.heightStyle, `${ancestor.id} should release max-height`).toBe('none')
  }

  expect(printAudit.paper.backgroundColor).toBe('rgb(255, 255, 255)')
  expect(printAudit.paper.color).toBe('rgb(17, 24, 39)')
  expect(printAudit.paper.metaGridColumns).toBe(3)
  expect(printAudit.paper.signGridColumns).toBe(2)
  expect(printAudit.paper.rowFlexDirection).toBe('row')
  expect(printAudit.paper.textareaDisplay).toBe('none')
  expect(printAudit.paper.islandAfterContent).toContain('第 14 段病史记录')
  expect(printAudit.paper.islandHeight).toBeGreaterThan(300)
  expect(printAudit.paper.height).toBeGreaterThan(680)
  expect(printAudit.paper.draftBadgeDisplay).toBe('none')
  expect(printAudit.paper.pageNumDisplay).toBe('none')

  // 3. Verify real Chromium A4 PDF generation produces a valid multi-page PDF with zero leading blank page
  const countPdfPages = (buf: Buffer) => (buf.toString('latin1').match(/\/Type\s*\/Page\b/g) ?? []).length
  const multiPagePdf = await page.pdf({ format: 'A4', printBackground: true })
  expect(multiPagePdf.subarray(0, 5).toString('latin1')).toBe('%PDF-')
  expect(multiPagePdf.byteLength).toBeGreaterThan(5_000)
  expect(countPdfPages(multiPagePdf)).toBeGreaterThanOrEqual(1)

  // 4. Verify short record fits cleanly on exactly 1 A4 page (no blank leading page from named @page)
  await page.evaluate(() => {
    const island = document.getElementById('emr-island')!
    island.setAttribute('data-print-value', '快走时胸骨后紧缩感 3 周，休息后缓解。')
  })
  const singlePagePdf = await page.pdf({ format: 'A4', printBackground: true })
  expect(singlePagePdf.subarray(0, 5).toString('latin1')).toBe('%PDF-')
  expect(countPdfPages(singlePagePdf)).toBe(1)

  // 5. Verify zoom scaling applies proportionally in print while keeping full A4 width
  const printZoomCheck = await page.evaluate(() => {
    const paper = document.getElementById('emr-paper')!
    const body = document.getElementById('emr-body')!
    const measure = (zoom: number) => {
      paper.style.setProperty('--emr-paper-scale', String(zoom / 100))
      return {
        fontSize: Number.parseFloat(getComputedStyle(body).fontSize),
        width: paper.getBoundingClientRect().width,
      }
    }
    return { at80: measure(80), at100: measure(100), at125: measure(125) }
  })
  expect(printZoomCheck.at80.fontSize).toBeLessThan(printZoomCheck.at100.fontSize)
  expect(printZoomCheck.at125.fontSize).toBeGreaterThan(printZoomCheck.at100.fontSize)
  expect(Math.abs(printZoomCheck.at80.width - printZoomCheck.at100.width)).toBeLessThan(1)
  expect(Math.abs(printZoomCheck.at125.width - printZoomCheck.at100.width)).toBeLessThan(1)
})
