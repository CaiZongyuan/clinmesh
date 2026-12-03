import type {
  AnalyticalQueryResult,
  AppDetailResponse,
  AppPackagePayload,
  AppSourceExportResponse,
} from '@clinmesh/contracts/applications'

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function escapeCsvCell(value: unknown): string {
  const str = value === null || value === undefined || value === '' ? '暂无记录' : String(value)
  if (/[",\n\r]/.test(str)) return `"${str.replaceAll('"', '""')}"`
  return str
}

export function triggerLocalDownload(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.rel = 'noopener noreferrer'
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000)
}

export function exportRowsToCsv(
  filename: string,
  columns: readonly { readonly key: string; readonly label: string }[],
  rows: readonly Readonly<Record<string, string | number | boolean | null>>[],
): void {
  const header = columns.map(c => escapeCsvCell(c.label)).join(',')
  const body = rows.map(row => columns.map(c => escapeCsvCell(row[c.key])).join(',')).join('\n')
  triggerLocalDownload(filename, `\uFEFF${header}\n${body}\n`, 'text/csv;charset=utf-8')
}

/**
 * Generates a portable Vega-Lite v5 declarative chart specification JSON for research/notebook reuse.
 */
export function buildVegaLiteSpec(input: {
  readonly title: string
  readonly kind: 'line' | 'bar'
  readonly xField: string
  readonly yField: string
  readonly yLabel: string
  readonly rows: readonly Readonly<Record<string, string | number | boolean | null>>[]
}): Record<string, unknown> {
  return {
    $schema: 'https://vega.github.io/schema/vega-lite/v5.json',
    title: input.title,
    data: { values: input.rows },
    mark: input.kind === 'line' ? { type: 'line', point: true } : { type: 'bar', cornerRadiusTopLeft: 4, cornerRadiusTopRight: 4 },
    encoding: {
      x: { field: input.xField, type: 'nominal', title: input.xField },
      y: { field: input.yField, type: 'quantitative', title: input.yLabel },
      tooltip: [
        { field: input.xField, type: 'nominal' },
        { field: input.yField, type: 'quantitative', title: input.yLabel },
      ],
    },
  }
}

export function exportAppOfflineSnapshotHtml(
  detail: AppDetailResponse,
  queryResults: Readonly<Record<string, AnalyticalQueryResult>>,
): void {
  const sections = Object.values(queryResults).map((res) => {
    const thead = res.columns.map(c => `<th>${escapeHtml(c)}</th>`).join('')
    const tbody = res.rows.length === 0
      ? `<tr><td colspan="${Math.max(1, res.columns.length)}">暂无记录</td></tr>`
      : res.rows.map(row => `<tr>${res.columns.map((c) => {
          const val = row[c]
          return `<td>${escapeHtml(val === null || val === undefined || val === '' ? '暂无记录' : String(val))}</td>`
        }).join('')}</tr>`).join('')
    return `<section class="card">
      <h2>${escapeHtml(res.queryId)} (${escapeHtml(res.lineage.model)})</h2>
      <p class="meta">数据源：${escapeHtml(res.lineage.attribution)} · 快照：${escapeHtml(res.lineage.snapshotId)} · 样本量 N=${res.profile.sampleSizeN} · 许可：${escapeHtml(res.lineage.license)}</p>
      <table><thead><tr>${thead}</tr></thead><tbody>${tbody}</tbody></table>
    </section>`
  }).join('\n')

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; script-src 'none';" />
  <title>${escapeHtml(detail.manifest.title)} — ClinMesh 离线分析快照</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; margin: 24px auto; max-width: 980px; color: #0f172a; background: #f8fafc; line-height: 1.5; }
    .banner { border: 1px solid #cbd5e1; background: #fffbeb; padding: 12px 16px; border-radius: 8px; margin-bottom: 18px; font-size: 13px; }
    .card { border: 1px solid #e2e8f0; background: #ffffff; padding: 16px; border-radius: 10px; margin-bottom: 16px; }
    h1 { margin: 0 0 6px; font-size: 20px; }
    h2 { margin: 0 0 6px; font-size: 15px; }
    .meta { margin: 0 0 10px; font-size: 12px; color: #475569; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td { border-bottom: 1px solid #e2e8f0; padding: 6px 8px; text-align: left; }
    th { background: #f1f5f9; font-weight: 600; }
  </style>
</head>
<body>
  <h1>${escapeHtml(detail.manifest.title)}</h1>
  <p class="meta">应用 ID：${escapeHtml(detail.app.appId)} · 版本：v${detail.activeVersion.versionNumber} · 导出时间：${escapeHtml(new Date().toISOString())}</p>
  <div class="banner"><strong>临床免责声明：</strong>${escapeHtml(detail.manifest.clinicalDisclaimer)}</div>
  ${sections || '<section class="card"><p>当前视图无表格快照数据。</p></section>'}
</body>
</html>`

  triggerLocalDownload(`${detail.manifest.slug}-v${detail.activeVersion.versionNumber}-snapshot.html`, html, 'text/html;charset=utf-8')
}

export function downloadAppPackageFile(pkg: AppPackagePayload): void {
  triggerLocalDownload(
    `${pkg.packId}-${pkg.version}.app-package.json`,
    JSON.stringify(pkg, null, 2),
    'application/json;charset=utf-8',
  )
}

export function downloadNativeSourceBundle(exported: AppSourceExportResponse): void {
  triggerLocalDownload(
    `${exported.slug}-v${exported.versionNumber}-react19-source.json`,
    JSON.stringify(exported, null, 2),
    'application/json;charset=utf-8',
  )
}
