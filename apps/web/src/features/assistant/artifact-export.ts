import DOMPurify from 'dompurify'
import type { ArtifactKind, ArtifactSource } from '@clinmesh/contracts/artifacts'
import {
  ALLOWED_WIDGET_THEME_VARS,
  WIDGET_SANDBOX_CSP_POLICY,
  readHostWidgetThemeSnapshot,
} from '../../shell/widget-runtime-protocol.ts'

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function escapeInlineScript(code: string): string {
  return code.replace(/<\/(script)/gi, '<\\/$1').replace(/<!--/g, '<\\!--')
}

const SVG_EXPORT_FORBIDDEN_TAGS = [
  'script',
  'foreignObject',
  'iframe',
  'object',
  'embed',
  'base',
  'meta',
  'link',
  'animate',
  'set',
  'animateTransform',
  'animateMotion',
  'handler',
]

const SAFE_RASTER_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i
const SAFE_LOCAL_FRAGMENT_RE = /^#[A-Za-z0-9_-]+$/

function decodeCssEscapesAndComments(rawCss: string): string {
  const withoutComments = rawCss.replace(/\/\*[\s\S]*?\*\//g, '')
  return withoutComments
    .replace(/\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?/g, (_match, hex: string) => {
      const codePoint = Number.parseInt(hex, 16)
      if (
        !Number.isFinite(codePoint)
        || codePoint <= 0
        || codePoint > 0x10ffff
        || (codePoint >= 0xd800 && codePoint <= 0xdfff)
      ) {
        return '\uFFFD'
      }
      return String.fromCodePoint(codePoint)
    })
    .replace(/\\([^\r\n\f])/g, '$1')
    .replaceAll('\\', '')
}

function sanitizeSvgUrlReferences(rawValue: string): string {
  return rawValue
    .replace(
      /url\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi,
      (_match, dq: string | undefined, sq: string | undefined, bare: string | undefined) => {
        const target = (dq ?? sq ?? bare ?? '').trim()
        return SAFE_LOCAL_FRAGMENT_RE.test(target) ? `url(${target})` : 'none'
      },
    )
    .replace(/url\s*\((?!#[A-Za-z0-9_-]+\))/gi, 'invalid(')
}

function sanitizeSvgStyleText(rawCss: string): string {
  const decoded = decodeCssEscapesAndComments(rawCss)
  return sanitizeSvgUrlReferences(
    decoded
      .replace(/@(?:import|namespace)\b[^;{}]*(?:;|$)/gi, '')
      .replace(/\b(?:expression|image-set|-webkit-image-set)\s*\(/gi, 'invalid(')
      .replace(/\b(?:-moz-binding|behavior)\s*:/gi, 'invalid:'),
  )
}

export function sanitizeSvgForStandaloneExport(rawSvg: string): string {
  const fragment = DOMPurify.sanitize(rawSvg, {
    RETURN_DOM_FRAGMENT: true,
    USE_PROFILES: { svg: true, svgFilters: true },
    FORBID_TAGS: SVG_EXPORT_FORBIDDEN_TAGS,
    FORBID_ATTR: ['formaction', 'srcdoc'],
    ALLOW_UNKNOWN_PROTOCOLS: false,
  })
  const wrapper = document.createElement('div')
  wrapper.appendChild(fragment)

  for (const el of wrapper.querySelectorAll('*')) {
    const tag = el.tagName.toLowerCase()
    for (const attrName of ['src', 'poster']) {
      if (el.hasAttribute(attrName)) {
        el.removeAttribute(attrName)
      }
    }
    for (const attrName of ['href', 'xlink:href']) {
      const value = el.getAttribute(attrName)?.trim()
      if (!value) continue
      const allowed = SAFE_LOCAL_FRAGMENT_RE.test(value)
        || (tag === 'image' && SAFE_RASTER_DATA_IMAGE_RE.test(value))
      if (!allowed) {
        el.removeAttribute(attrName)
      }
    }
    const inlineStyle = el.getAttribute('style')
    if (inlineStyle !== null) {
      el.setAttribute('style', sanitizeSvgStyleText(inlineStyle))
    }
    for (const attr of Array.from(el.attributes)) {
      const lowerName = attr.name.toLowerCase()
      if (lowerName === 'style' || lowerName === 'href' || lowerName === 'xlink:href') continue
      const decodedAttr = decodeCssEscapesAndComments(attr.value)
      if (/(?:url|image-set|-webkit-image-set|expression)\s*\(/i.test(decodedAttr)) {
        el.setAttribute(attr.name, sanitizeSvgStyleText(attr.value))
      }
    }
  }
  for (const styleEl of wrapper.querySelectorAll('style')) {
    styleEl.textContent = sanitizeSvgStyleText(styleEl.textContent ?? '')
  }

  const rootSvg = wrapper.querySelector('svg')
  if (rootSvg !== null) {
    if (!rootSvg.getAttribute('xmlns')) {
      rootSvg.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
    }
    if (typeof XMLSerializer !== 'undefined') {
      return new XMLSerializer().serializeToString(rootSvg)
    }
    return rootSvg.outerHTML
  }
  return wrapper.innerHTML
}

function stripExternalNetworkTags(html: string): string {
  return html
    .replace(/<script\b[^>]*\bsrc\s*=\s*(?:['"][^'"]+['"]|[^\s>]+)[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<meta\b[^>]*>/gi, '')
    .replace(/<link\b[^>]*>/gi, '')
    .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, '')
    .replace(/<object\b[^>]*>[\s\S]*?<\/object>/gi, '')
    .replace(/<embed\b[^>]*>/gi, '')
    .replace(/<base\b[^>]*>/gi, '')
    .replace(/@import\b[^;]*;?/gi, '')
}

function sanitizeExportFilename(title: string, ext: string): string {
  const slug = title
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return `${slug || 'clinmesh-artifact'}.${ext}`
}

function buildSourcesFooterHtml(sources: readonly ArtifactSource[]): string {
  if (sources.length === 0) return ''
  const items = sources
    .map((source) => {
      const meta = [source.observedAt, source.refId, source.note].filter(Boolean).join(' · ')
      return `<li><span class="cm-exp-badge">${escapeHtml(source.kind)}</span> <strong>${escapeHtml(source.label)}</strong>${meta ? ` <span class="cm-exp-muted">(${escapeHtml(meta)})</span>` : ''}</li>`
    })
    .join('')
  return `
    <footer class="cm-exp-footer" aria-label="数据来源与假设说明">
      <div class="cm-exp-footer-title">临床数据来源与假设标注（共 ${sources.length} 项）</div>
      <ul class="cm-exp-sources">${items}</ul>
    </footer>
  `
}

export function buildOfflineStandaloneHtml(input: {
  title: string
  html: string
  sources?: readonly ArtifactSource[] | undefined
  revision?: number | undefined
  artifactId?: string | undefined
  exportedAt?: string | undefined
  chartUmdCode?: string | null | undefined
}): string {
  const theme = readHostWidgetThemeSnapshot()
  const cssVars = ALLOWED_WIDGET_THEME_VARS
    .map((key) => {
      const val = theme.vars[key]
      return val ? `  ${key}: ${val};` : null
    })
    .filter((line): line is string => line !== null)
    .join('\n')

  const cleanedBody = stripExternalNetworkTags(input.html)
  const exportedAt = input.exportedAt ?? new Date().toISOString()
  const metaParts = [
    input.artifactId ? `ID: ${input.artifactId}` : null,
    input.revision !== undefined ? `版本: v${input.revision}` : null,
    `导出时间: ${exportedAt}`,
  ].filter(Boolean).join(' · ')

  const chartScriptTag = input.chartUmdCode
    ? `<script>${escapeInlineScript(input.chartUmdCode)}</script>`
    : ''

  return `<!doctype html>
<html lang="zh-CN"${theme.dark ? ' class="dark"' : ''}>
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="${WIDGET_SANDBOX_CSP_POLICY.replaceAll('"', '&quot;')}" />
  <title>${escapeHtml(input.title)} — ClinMesh 离线临床分析产物</title>
  <style>
    :root {
      color-scheme: ${theme.dark ? 'dark' : 'light'};
      --background: ${theme.dark ? '#0f172a' : '#ffffff'};
      --foreground: ${theme.dark ? '#f8fafc' : '#0f172a'};
      --card: ${theme.dark ? '#111827' : '#ffffff'};
      --muted: ${theme.dark ? '#1e293b' : '#f1f5f9'};
      --muted-foreground: ${theme.dark ? '#94a3b8' : '#475569'};
      --border: ${theme.dark ? '#334155' : '#e2e8f0'};
      --primary: #0f766e;
      --info: #0284c7;
      --success: #059669;
      --warning: #d97706;
      --destructive: #dc2626;
      --chart-1: #0f766e;
      --chart-2: #0284c7;
      --chart-3: #d97706;
      --chart-4: #7c3aed;
      --chart-5: #dc2626;
      --radius: 0.5rem;
      --font-sans: ui-sans-serif, system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
      --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
${cssVars}
    }
    *, *::before, *::after { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px 16px 40px;
      background: var(--muted);
      color: var(--foreground);
      font-family: var(--font-sans);
      font-size: 14px;
      line-height: 1.6;
    }
    .cm-exp-shell {
      max-width: 960px;
      margin: 0 auto;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      overflow: hidden;
      box-shadow: 0 2px 12px rgba(15, 23, 42, 0.06);
    }
    .cm-exp-banner {
      padding: 12px 18px;
      border-bottom: 1px solid var(--border);
      background: var(--muted);
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .cm-exp-banner-title { font-weight: 600; font-size: 15px; }
    .cm-exp-banner-disclaimer {
      font-size: 12px;
      color: var(--muted-foreground);
    }
    .cm-exp-body {
      padding: 18px;
      background: var(--background);
    }
    .cm-exp-body table { width: 100%; border-collapse: collapse; font-size: 13px; font-variant-numeric: tabular-nums; }
    .cm-exp-body th, .cm-exp-body td { padding: 6px 10px; text-align: left; border-bottom: 1px solid var(--border); }
    .cm-exp-body th { background: var(--muted); color: var(--muted-foreground); font-weight: 600; }
    .cm-exp-footer {
      padding: 14px 18px;
      border-top: 1px solid var(--border);
      background: var(--muted);
      font-size: 12px;
    }
    .cm-exp-footer-title { font-weight: 600; margin-bottom: 6px; }
    .cm-exp-sources { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 4px; }
    .cm-exp-badge {
      display: inline-block;
      padding: 1px 6px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--card);
      font-family: var(--font-mono);
      font-size: 11px;
    }
    .cm-exp-muted { color: var(--muted-foreground); }
  </style>
  ${chartScriptTag}
</head>
<body>
  <article class="cm-exp-shell">
    <header class="cm-exp-banner">
      <div>
        <div class="cm-exp-banner-title">${escapeHtml(input.title)}</div>
        <div class="cm-exp-banner-disclaimer">${escapeHtml(metaParts)}</div>
      </div>
      <div class="cm-exp-banner-disclaimer">ClinMesh 临床只读分析产物 · 合成演示数据，非正式临床医嘱</div>
    </header>
    <section class="cm-exp-body">
      ${cleanedBody}
    </section>
    ${buildSourcesFooterHtml(input.sources ?? [])}
  </article>
</body>
</html>
`
}

export function triggerTrustedFileDownload(
  filename: string,
  content: string,
  mimeType: string,
): void {
  const blob = new Blob([content], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.rel = 'noopener'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => {
    URL.revokeObjectURL(url)
  }, 1_000)
}

async function loadChartUmdIfNeeded(html: string): Promise<string | null> {
  if (!/\bChart\b/.test(html)) return null
  try {
    const mod = await import('virtual:clinmesh-chart-umd-raw')
    return typeof mod.default === 'string' ? mod.default : null
  } catch {
    return null
  }
}

export async function exportArtifactToOfflineFile(input: {
  title: string
  kind: ArtifactKind
  content: string
  language?: string | null
  sources?: readonly ArtifactSource[]
  revision?: number
  artifactId?: string
}): Promise<void> {
  if (input.kind === 'html') {
    const chartUmdCode = await loadChartUmdIfNeeded(input.content)
    const html = buildOfflineStandaloneHtml({
      title: input.title,
      html: input.content,
      sources: input.sources,
      revision: input.revision,
      artifactId: input.artifactId,
      chartUmdCode,
    })
    triggerTrustedFileDownload(
      sanitizeExportFilename(input.title, 'html'),
      html,
      'text/html;charset=utf-8',
    )
    return
  }

  if (input.kind === 'svg') {
    const safeSvg = sanitizeSvgForStandaloneExport(input.content)
    triggerTrustedFileDownload(
      sanitizeExportFilename(input.title, 'svg'),
      safeSvg,
      'image/svg+xml;charset=utf-8',
    )
    return
  }

  if (input.kind === 'markdown') {
    const disclaimer = `<!-- ClinMesh 临床只读分析产物 · 合成演示数据，非正式临床医嘱 -->\n\n`
    const sourcesBlock = (input.sources ?? []).length > 0
      ? `\n\n---\n\n### 数据来源与假设标注\n${(input.sources ?? []).map(s => `- \`${s.kind}\` ${s.label}${s.observedAt ? ` (${s.observedAt})` : ''}${s.note ? ` — ${s.note}` : ''}`).join('\n')}\n`
      : ''
    triggerTrustedFileDownload(
      sanitizeExportFilename(input.title, 'md'),
      `${disclaimer}${input.content}${sourcesBlock}`,
      'text/markdown;charset=utf-8',
    )
    return
  }

  const ext = (input.language ?? 'txt').replace(/[^a-z0-9]/gi, '').slice(0, 12) || 'txt'
  triggerTrustedFileDownload(
    sanitizeExportFilename(input.title, ext),
    input.content,
    'text/plain;charset=utf-8',
  )
}
