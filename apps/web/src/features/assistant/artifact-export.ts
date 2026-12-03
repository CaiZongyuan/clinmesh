import DOMPurify from 'dompurify'
import type { ArtifactKind, ArtifactSource } from '@clinmesh/contracts/artifacts'
import {
  sanitizeWidgetContainerTree,
  sanitizeWidgetCssText,
} from './widget-markup-sanitize.ts'
import {
  ALLOWED_WIDGET_THEME_VARS,
  WIDGET_SANDBOX_CSP_POLICY,
  isSafeWidgetThemeVarValue,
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

function escapeStyleValue(value: string): string {
  return value.replace(/<\/(style)/gi, '<\\/$1')
}

function escapeSrcdocAttribute(html: string): string {
  return html
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

const OFFLINE_EXPORT_CSP_POLICY = `${WIDGET_SANDBOX_CSP_POLICY}; child-src 'none'`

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

const HTML_EXPORT_ALLOWED_TAGS = [
  'style',
  'canvas',
  'details',
  'summary',
  'svg',
  'path',
  'g',
  'circle',
  'ellipse',
  'rect',
  'line',
  'polyline',
  'polygon',
  'text',
  'tspan',
  'defs',
  'linearGradient',
  'radialGradient',
  'stop',
  'clipPath',
  'marker',
  'title',
  'desc',
]

const HTML_EXPORT_FORBIDDEN_TAGS = [
  'script',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'portal',
  'fencedframe',
  'link',
  'meta',
  'base',
  'form',
  'noscript',
]

const HTML_EXPORT_ALLOWED_ATTRS = [
  'data-value',
  'data-state',
  'data-orientation',
  'role',
  'aria-label',
  'aria-labelledby',
  'aria-describedby',
  'aria-expanded',
  'aria-selected',
  'aria-controls',
  'tabindex',
]

/**
 * Defense-in-depth runtime lockdown embedded inside the sandboxed `srcdoc` iframe before user scripts.
 * Primary isolation is enforced by the browser itself via `<iframe sandbox="allow-scripts" srcdoc="...">`
 * (opaque origin, no `allow-top-navigation`, no `allow-popups`, no `allow-forms`, no `allow-same-origin`)
 * combined with the trusted outer document's `<meta http-equiv="Content-Security-Policy">` carrying
 * `frame-src 'none'; child-src 'none'; connect-src 'none'; form-action 'none'; base-uri 'none'` —
 * which hard-blocks top-level navigation, iframe self-navigation (`location.href`, `<meta refresh>`,
 * `<a href>` clicks), popups, and network requests even when opened directly over `file://`.
 */
const OFFLINE_LOCK_SANDBOX_ENVIRONMENT_SCRIPT = `(function lockSandboxEnvironment() {
  var nativeApply = Reflect.apply;
  var nativePreventDefault = Event.prototype.preventDefault;
  var nativeStopImmediatePropagation = Event.prototype.stopImmediatePropagation;
  var nativeComposedPath = Event.prototype.composedPath;
  var nativeMatches = Element.prototype.matches;
  var nativeGetAttribute = Element.prototype.getAttribute;
  var nativeRemoveAttribute = Element.prototype.removeAttribute;
  var nativeGetElementById = Document.prototype.getElementById;
  var nativeScrollIntoView = Element.prototype.scrollIntoView;

  var blockedNetwork = function () {
    throw new DOMException('Network access is disabled inside offline ClinMesh artifacts.', 'SecurityError');
  };
  var blockedFetch = function () {
    return Promise.reject(
      new DOMException('Network fetch is disabled inside offline ClinMesh artifacts.', 'SecurityError')
    );
  };
  var blockedNavigation = function () {
    throw new DOMException('Programmatic navigation is disabled inside offline ClinMesh artifacts.', 'SecurityError');
  };
  var defineLocked = function (target, prop, value) {
    if (!target) return;
    try {
      Object.defineProperty(target, prop, {
        value: value,
        writable: false,
        configurable: false
      });
    } catch (_err) {
      // Property may be non-configurable in this browser environment (e.g. window.location on file://)
    }
  };

  defineLocked(window, 'fetch', blockedFetch);
  defineLocked(window, 'XMLHttpRequest', blockedNetwork);
  defineLocked(window, 'WebSocket', blockedNetwork);
  defineLocked(window, 'EventSource', blockedNetwork);
  defineLocked(window, 'open', function () { return null; });
  if (typeof navigator !== 'undefined') {
    defineLocked(navigator, 'sendBeacon', function () { return false; });
    if (typeof Navigator !== 'undefined' && Navigator.prototype) {
      defineLocked(Navigator.prototype, 'sendBeacon', function () { return false; });
    }
  }
  if (typeof Location !== 'undefined' && Location.prototype) {
    defineLocked(Location.prototype, 'assign', blockedNavigation);
    defineLocked(Location.prototype, 'replace', blockedNavigation);
    defineLocked(Location.prototype, 'reload', blockedNavigation);
  }
  defineLocked(window, 'location', Object.freeze({
    href: 'about:blank',
    assign: blockedNavigation,
    replace: blockedNavigation,
    reload: blockedNavigation
  }));

  var findTarget = function (event, selector) {
    var path = nativeApply(nativeComposedPath, event, []);
    for (var i = 0; i < path.length; i += 1) {
      var node = path[i];
      if (node instanceof Element && nativeApply(nativeMatches, node, [selector])) {
        return node;
      }
    }
    return null;
  };

  var handleLinkNavigation = function (event) {
    var link = findTarget(event, 'a[href], area[href]');
    if (!link) return;
    nativeApply(nativeRemoveAttribute, link, ['target']);
    nativeApply(nativePreventDefault, event, []);
    nativeApply(nativeStopImmediatePropagation, event, []);
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) {
      return;
    }
    var href = nativeApply(nativeGetAttribute, link, ['href']) || '';
    if (href.charAt(0) === '#' && href.length > 1) {
      var id = href.slice(1);
      try {
        id = decodeURIComponent(id);
      } catch (_err) {
        // Keep raw fragment
      }
      var el = nativeApply(nativeGetElementById, document, [id]);
      if (el) {
        nativeApply(nativeScrollIntoView, el, [{ behavior: 'smooth', block: 'nearest' }]);
      }
    }
  };

  window.addEventListener('click', handleLinkNavigation, true);
  window.addEventListener('auxclick', handleLinkNavigation, true);
  window.addEventListener('submit', function (event) {
    nativeApply(nativePreventDefault, event, []);
    nativeApply(nativeStopImmediatePropagation, event, []);
  }, true);
})();`

const OFFLINE_INNER_RESIZE_REPORTER_SCRIPT = `(function installOfflineHeightReporter() {
  var parentWin = window.parent;
  var post = parentWin && parentWin !== window ? parentWin.postMessage.bind(parentWin) : null;
  if (!post) return;
  var root = document.getElementById('cm-exp-root');
  var lastHeight = 0;
  var report = function () {
    var rootHeight = root ? Math.max(root.scrollHeight, root.getBoundingClientRect().height) : 0;
    var bodyHeight = document.body ? document.body.getBoundingClientRect().height : 0;
    var next = Math.ceil(Math.max(rootHeight, bodyHeight));
    if (!Number.isFinite(next) || next <= 0 || next === lastHeight) return;
    lastHeight = next;
    try {
      post({ type: 'cm-export-height', height: next }, '*');
    } catch (_err) {
      // Ignore postMessage errors
    }
  };
  if (typeof ResizeObserver === 'function' && root) {
    var ro = new ResizeObserver(report);
    ro.observe(root);
  }
  window.addEventListener('load', report);
  report();
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(report);
  }
})();`

const OFFLINE_OUTER_RESIZE_LISTENER_SCRIPT = `(function installOfflineFrameResizeListener() {
  var frame = document.getElementById('cm-export-frame');
  if (!frame) return;
  window.addEventListener('message', function (event) {
    if (event.source !== frame.contentWindow || event.origin !== 'null') return;
    var data = event.data;
    if (!data || typeof data !== 'object' || data.type !== 'cm-export-height') return;
    var height = Number(data.height);
    if (!Number.isFinite(height)) return;
    var clamped = Math.max(160, Math.min(12000, Math.ceil(height)));
    frame.style.height = clamped + 'px';
  });
})();`

export function sanitizeSvgForStandaloneExport(rawSvg: string): string {
  const fragment = DOMPurify.sanitize(rawSvg, {
    RETURN_DOM_FRAGMENT: true,
    USE_PROFILES: { svg: true, svgFilters: true },
    FORBID_TAGS: SVG_EXPORT_FORBIDDEN_TAGS,
    FORBID_ATTR: ['formaction', 'srcdoc', 'shadowrootmode'],
    ALLOW_UNKNOWN_PROTOCOLS: false,
  })
  const wrapper = document.createElement('div')
  wrapper.appendChild(fragment)
  sanitizeWidgetContainerTree(wrapper, { mode: 'svg-export' })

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

function sanitizeHtmlForOfflineExport(rawHtml: string): {
  bodyHtml: string
  inlineScripts: string[]
} {
  const parser = new DOMParser()
  const doc = parser.parseFromString(rawHtml, 'text/html')
  const inlineScripts: string[] = []

  for (const el of Array.from(doc.querySelectorAll('meta, link, base, noscript, iframe, frame, frameset, object, embed, portal, fencedframe'))) {
    el.remove()
  }

  for (const scriptEl of Array.from(doc.querySelectorAll('script'))) {
    const src = scriptEl.getAttribute('src')?.trim()
    if (src && src.length > 0) {
      scriptEl.remove()
      continue
    }
    const type = scriptEl.getAttribute('type')?.trim().toLowerCase()
    if (!type || type === 'text/javascript' || type === 'application/javascript') {
      const body = scriptEl.textContent?.trim() ?? ''
      if (body.length > 0) {
        inlineScripts.push(body)
      }
    }
    scriptEl.remove()
  }

  const headStyles = Array.from(doc.head.querySelectorAll('style'))
    .map(el => `<style>${sanitizeWidgetCssText(el.textContent ?? '', { allowRasterData: true })}</style>`)
    .join('\n')

  const clean = DOMPurify.sanitize(`${headStyles}${doc.body.innerHTML}`, {
    RETURN_DOM_FRAGMENT: true,
    FORCE_BODY: true,
    USE_PROFILES: { html: true, svg: true, svgFilters: true },
    FORBID_TAGS: HTML_EXPORT_FORBIDDEN_TAGS,
    FORBID_ATTR: ['formaction', 'srcdoc', 'shadowrootmode'],
    ADD_TAGS: HTML_EXPORT_ALLOWED_TAGS,
    ADD_ATTR: HTML_EXPORT_ALLOWED_ATTRS,
    ADD_URI_SAFE_ATTR: ['poster'],
    ALLOW_UNKNOWN_PROTOCOLS: false,
    CUSTOM_ELEMENT_HANDLING: {
      tagNameCheck: /^ui-[a-z0-9-]+$/,
      attributeNameCheck: /^[a-z0-9-]+$/,
      allowCustomizedBuiltInElements: false,
    },
  })

  const wrapper = document.createElement('div')
  wrapper.appendChild(clean)
  sanitizeWidgetContainerTree(wrapper, { mode: 'html-export' })

  return {
    bodyHtml: wrapper.innerHTML,
    inlineScripts,
  }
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

function buildOfflineThemeRootCss(dark: boolean, cssVars: string): string {
  return `    :root {
      color-scheme: ${dark ? 'dark' : 'light'};
      --background: ${dark ? '#0f172a' : '#ffffff'};
      --foreground: ${dark ? '#f8fafc' : '#0f172a'};
      --card: ${dark ? '#111827' : '#ffffff'};
      --muted: ${dark ? '#1e293b' : '#f1f5f9'};
      --muted-foreground: ${dark ? '#94a3b8' : '#475569'};
      --border: ${dark ? '#334155' : '#e2e8f0'};
      --primary: #0f766e;
      --primary-foreground: #ffffff;
      --secondary: ${dark ? '#1e293b' : '#f1f5f9'};
      --ring: #0f766e;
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
      --ui-bg: var(--background);
      --ui-bg-subtle: var(--muted);
      --ui-bg-muted: var(--secondary);
      --ui-bg-elevated: var(--card);
      --ui-fg: var(--foreground);
      --ui-fg-muted: var(--muted-foreground);
      --ui-border: var(--border);
      --ui-accent: var(--primary);
      --ui-accent-fg: var(--primary-foreground);
      --ui-ring: var(--ring);
      --ui-radius: var(--radius);
    }`
}

export function buildOfflineStandaloneHtml(input: {
  title: string
  html: string
  sources?: readonly ArtifactSource[] | undefined
  revision?: number | undefined
  artifactId?: string | undefined
  exportedAt?: string | undefined
  chartUmdCode?: string | null | undefined
  uiSdkWebCode?: string | null | undefined
}): string {
  const theme = readHostWidgetThemeSnapshot()
  const cssVars = ALLOWED_WIDGET_THEME_VARS
    .map((key) => {
      const val = theme.vars[key]
      if (typeof val !== 'string' || !isSafeWidgetThemeVarValue(val)) return null
      return `      ${key}: ${escapeStyleValue(val.trim())};`
    })
    .filter((line): line is string => line !== null)
    .join('\n')
  const themeRootCss = buildOfflineThemeRootCss(theme.dark, cssVars)

  const { bodyHtml: cleanedBody, inlineScripts } = sanitizeHtmlForOfflineExport(input.html)
  const exportedAt = input.exportedAt ?? new Date().toISOString()
  const metaParts = [
    input.artifactId ? `ID: ${input.artifactId}` : null,
    input.revision !== undefined ? `版本: v${input.revision}` : null,
    `导出时间: ${exportedAt}`,
  ].filter(Boolean).join(' · ')

  const chartScriptTag = input.chartUmdCode
    ? `<script>${escapeInlineScript(input.chartUmdCode)}</script>`
    : ''
  const uiSdkWebScriptTag = input.uiSdkWebCode
    ? `<script>${escapeInlineScript(input.uiSdkWebCode)}</script>`
    : ''
  const lockdownScriptTag = `<script>${escapeInlineScript(OFFLINE_LOCK_SANDBOX_ENVIRONMENT_SCRIPT)}</script>`
  const resizeReporterScriptTag = `<script>${escapeInlineScript(OFFLINE_INNER_RESIZE_REPORTER_SCRIPT)}</script>`
  const userScriptTag = inlineScripts.length > 0
    ? `\n  <script>(function(){\n${escapeInlineScript(inlineScripts.join('\n;\n'))}\n})();</script>`
    : ''
  const cspAttr = OFFLINE_EXPORT_CSP_POLICY.replaceAll('"', '&quot;')

  const innerDocumentHtml = `<!doctype html>
<html lang="zh-CN"${theme.dark ? ' class="dark"' : ''}>
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="${cspAttr}" />
  <style>
${themeRootCss}
    *, *::before, *::after { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 0;
      background: var(--background);
      color: var(--foreground);
      font-family: var(--font-sans);
      font-size: 14px;
      line-height: 1.6;
      overflow-x: auto;
    }
    .cm-exp-body {
      padding: 18px;
      background: var(--background);
    }
    .cm-exp-body table { width: 100%; border-collapse: collapse; font-size: 13px; font-variant-numeric: tabular-nums; }
    .cm-exp-body th, .cm-exp-body td { padding: 6px 10px; text-align: left; border-bottom: 1px solid var(--border); }
    .cm-exp-body th { background: var(--muted); color: var(--muted-foreground); font-weight: 600; }
  </style>
  ${chartScriptTag}
  ${uiSdkWebScriptTag}
  ${lockdownScriptTag}
</head>
<body>
  <div id="cm-exp-root" class="cm-exp-body">
    ${cleanedBody}
  </div>
  ${resizeReporterScriptTag}${userScriptTag}
</body>
</html>`

  const outerResizeScriptTag = `<script>${escapeInlineScript(OFFLINE_OUTER_RESIZE_LISTENER_SCRIPT)}</script>`

  return `<!doctype html>
<html lang="zh-CN"${theme.dark ? ' class="dark"' : ''}>
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="${cspAttr}" />
  <title>${escapeHtml(input.title)} — ClinMesh 离线临床分析产物</title>
  <style>
${themeRootCss}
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
    .cm-exp-frame-wrap {
      background: var(--background);
    }
    .cm-exp-frame {
      display: block;
      width: 100%;
      min-height: 240px;
      height: 480px;
      border: 0;
      background: var(--background);
    }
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
    <div class="cm-exp-frame-wrap">
      <iframe
        id="cm-export-frame"
        class="cm-exp-frame"
        sandbox="allow-scripts"
        referrerpolicy="no-referrer"
        title="${escapeHtml(input.title)}"
        srcdoc="${escapeSrcdocAttribute(innerDocumentHtml)}"
      ></iframe>
    </div>
    ${buildSourcesFooterHtml(input.sources ?? [])}
  </article>
  ${outerResizeScriptTag}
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

async function loadUiSdkWebIfNeeded(html: string): Promise<string | null> {
  if (!/<ui-[a-z0-9-]+\b/i.test(html)) return null
  try {
    const mod = await import('virtual:clinmesh-ui-sdk-web-raw')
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
    const [chartUmdCode, uiSdkWebCode] = await Promise.all([
      loadChartUmdIfNeeded(input.content),
      loadUiSdkWebIfNeeded(input.content),
    ])
    const html = buildOfflineStandaloneHtml({
      title: input.title,
      html: input.content,
      sources: input.sources,
      revision: input.revision,
      artifactId: input.artifactId,
      chartUmdCode,
      uiSdkWebCode,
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
