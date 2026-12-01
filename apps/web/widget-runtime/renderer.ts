import DOMPurify from 'dompurify'
import morphdom from 'morphdom'
import { Chart, registerables } from 'chart.js'
import '@ui-sdk/web/accordion'
import '@ui-sdk/web/collapsible'
import '@ui-sdk/web/meter'
import '@ui-sdk/web/progress'
import '@ui-sdk/web/segmented-control'
import '@ui-sdk/web/select'
import '@ui-sdk/web/slider'
import '@ui-sdk/web/switch'
import '@ui-sdk/web/tabs'
import '@ui-sdk/web/timeline'
import '@ui-sdk/web/toggle'

Chart.register(...registerables)

declare global {
  interface Window {
    Chart?: typeof Chart
  }
}

window.Chart = Chart

// Only hard-refuse embedded frames, plugins, and declarative Shadow DOM smuggling.
// Benign document boilerplate (<meta charset>, <meta name="viewport">, <title>) is stripped safely during parsing;
// active external tags (<link href>, <meta http-equiv="refresh">, <base>, <script src>) are also stripped safely.
const HARD_REFUSED_MARKUP_RE = /<\s*(?:iframe|frame|frameset|object|embed|portal|fencedframe)\b|shadowrootmode/i

const ALLOWED_SVG_AND_WIDGET_TAGS = [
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

const FORBIDDEN_TAGS = [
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

const activeTimeouts = new Set<number>()
const activeIntervals = new Set<number>()
const nativeSetTimeout = window.setTimeout.bind(window)
const nativeClearTimeout = window.clearTimeout.bind(window)
const nativeSetInterval = window.setInterval.bind(window)
const nativeClearInterval = window.clearInterval.bind(window)

let timersWrapped = false

export function installTrackedTimers(): void {
  if (timersWrapped) return
  timersWrapped = true

  window.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
    const id = nativeSetTimeout((...cbArgs: unknown[]) => {
      activeTimeouts.delete(id)
      if (typeof handler === 'function') {
        handler(...cbArgs)
      }
    }, timeout, ...args)
    activeTimeouts.add(id)
    return id
  }) as typeof window.setTimeout

  window.clearTimeout = ((id?: number) => {
    if (typeof id === 'number') {
      activeTimeouts.delete(id)
      nativeClearTimeout(id)
    }
  }) as typeof window.clearTimeout

  window.setInterval = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
    const id = nativeSetInterval((...cbArgs: unknown[]) => {
      if (typeof handler === 'function') {
        handler(...cbArgs)
      }
    }, timeout, ...args)
    activeIntervals.add(id)
    return id
  }) as typeof window.setInterval

  window.clearInterval = ((id?: number) => {
    if (typeof id === 'number') {
      activeIntervals.delete(id)
      nativeClearInterval(id)
    }
  }) as typeof window.clearInterval
}

export function cleanupWidgetRuntimeResources(): void {
  for (const id of activeTimeouts) {
    nativeClearTimeout(id)
  }
  activeTimeouts.clear()
  for (const id of activeIntervals) {
    nativeClearInterval(id)
  }
  activeIntervals.clear()

  const chartInstances = Chart.instances as Record<string, Chart | undefined> | undefined
  if (chartInstances !== undefined) {
    for (const instance of Object.values(chartInstances)) {
      try {
        instance?.destroy()
      } catch {
        // Ignore already-destroyed chart instances
      }
    }
  }
}

function sanitizeStyleText(rawCss: string): string {
  return rawCss
    .replace(/@import\b[^;]*;?/gi, '')
    .replace(/url\s*\(\s*['"]?\s*(?:https?:|\/\/)/gi, 'url(about:invalid#')
    .replace(/expression\s*\(/gi, 'invalid(')
}

function stripExternalResourceAttributes(container: Element): void {
  const elements = container.querySelectorAll('[src], [href], [xlink\\:href], [poster]')
  for (const el of elements) {
    for (const attrName of ['src', 'poster']) {
      const value = el.getAttribute(attrName)?.trim()
      if (value && /^(?:https?:|\/\/|ftp:)/i.test(value)) {
        el.removeAttribute(attrName)
      }
    }
    for (const attrName of ['href', 'xlink:href']) {
      const value = el.getAttribute(attrName)?.trim()
      if (!value) continue
      if (el.tagName.toLowerCase() === 'a') {
        if (!value.startsWith('#')) {
          el.setAttribute('href', '#')
          el.setAttribute('data-cm-blocked-href', 'true')
        }
      } else if (!value.startsWith('#') && !value.startsWith('data:')) {
        el.removeAttribute(attrName)
      }
    }
  }
  for (const styleEl of container.querySelectorAll('style')) {
    styleEl.textContent = sanitizeStyleText(styleEl.textContent ?? '')
  }
}

function sanitizeMarkupToFragment(rawHtml: string, isSvg: boolean): DocumentFragment {
  const clean = DOMPurify.sanitize(rawHtml, {
    RETURN_DOM_FRAGMENT: true,
    FORCE_BODY: !isSvg,
    USE_PROFILES: isSvg ? { svg: true, svgFilters: true } : { html: true, svg: true, svgFilters: true },
    FORBID_TAGS: FORBIDDEN_TAGS,
    FORBID_ATTR: ['formaction', 'srcdoc'],
    ADD_TAGS: ALLOWED_SVG_AND_WIDGET_TAGS,
    ADD_ATTR: ['data-value', 'data-state', 'data-orientation', 'role', 'aria-label', 'aria-labelledby', 'aria-describedby', 'aria-expanded', 'aria-selected', 'aria-controls', 'tabindex'],
    ALLOW_UNKNOWN_PROTOCOLS: false,
    CUSTOM_ELEMENT_HANDLING: {
      tagNameCheck: /^ui-[a-z0-9-]+$/,
      attributeNameCheck: /^[a-z0-9-]+$/,
      allowCustomizedBuiltInElements: false,
    },
  })
  const wrapper = document.createElement('div')
  wrapper.appendChild(clean)
  stripExternalResourceAttributes(wrapper)
  const out = document.createDocumentFragment()
  while (wrapper.firstChild) {
    out.appendChild(wrapper.firstChild)
  }
  return out
}

function stripIncompleteTrailingTag(rawHtml: string): string {
  let out = rawHtml
  // Trim any unclosed <style> or <script> block still streaming at the tail so partial CSS/JS never leaks into body.
  for (const tag of ['style', 'script'] as const) {
    const openRe = new RegExp(`<${tag}\\b[^>]*>`, 'gi')
    const closeRe = new RegExp(`</${tag}\\s*>`, 'gi')
    let lastOpenIdx = -1
    let m: RegExpExecArray | null
    while ((m = openRe.exec(out)) !== null) {
      lastOpenIdx = m.index
    }
    if (lastOpenIdx >= 0) {
      closeRe.lastIndex = lastOpenIdx
      if (closeRe.exec(out) === null) {
        out = out.slice(0, lastOpenIdx)
      }
    }
  }
  // Trim an incomplete opening tag stub like `<div cla` at the very tail.
  const lastLt = out.lastIndexOf('<')
  const lastGt = out.lastIndexOf('>')
  if (lastLt > lastGt) {
    out = out.slice(0, lastLt)
  }
  return out
}

function extractInlineScripts(rawHtml: string): {
  markupWithoutScripts: string
  scripts: string[]
  blockedExternalScript: boolean
  strippedActiveHeadTags: boolean
} {
  const parser = new DOMParser()
  const doc = parser.parseFromString(rawHtml, 'text/html')
  const scripts: string[] = []
  let blockedExternalScript = false
  let strippedActiveHeadTags = false

  // Remove head/document boilerplate safely without false-positive rejection on full HTML documents
  // (e.g. <!DOCTYPE html><head><meta charset="UTF-8"><meta name="viewport"...>).
  for (const metaEl of Array.from(doc.querySelectorAll('meta'))) {
    const httpEquiv = metaEl.getAttribute('http-equiv')?.trim().toLowerCase() ?? ''
    if (httpEquiv === 'refresh' || httpEquiv === 'content-security-policy') {
      strippedActiveHeadTags = true
    }
    metaEl.remove()
  }
  for (const linkEl of Array.from(doc.querySelectorAll('link, base'))) {
    const href = linkEl.getAttribute('href')?.trim() ?? ''
    if (href.length > 0) {
      strippedActiveHeadTags = true
    }
    linkEl.remove()
  }
  for (const noscriptEl of Array.from(doc.querySelectorAll('noscript'))) {
    noscriptEl.remove()
  }

  for (const scriptEl of Array.from(doc.querySelectorAll('script'))) {
    const src = scriptEl.getAttribute('src')?.trim()
    if (src && src.length > 0) {
      blockedExternalScript = true
      scriptEl.remove()
      continue
    }
    const type = scriptEl.getAttribute('type')?.trim().toLowerCase()
    if (!type || type === 'text/javascript' || type === 'application/javascript' || type === 'module') {
      const body = scriptEl.textContent?.trim() ?? ''
      if (body.length > 0) {
        scripts.push(body)
      }
    }
    scriptEl.remove()
  }

  const stylesInHead = Array.from(doc.head.querySelectorAll('style'))
    .map(el => `<style>${sanitizeStyleText(el.textContent ?? '')}</style>`)
    .join('\n')

  return {
    markupWithoutScripts: `${stylesInHead}${doc.body.innerHTML}`,
    scripts,
    blockedExternalScript,
    strippedActiveHeadTags,
  }
}

export function renderPreviewMarkup(
  root: HTMLElement,
  rawHtml: string,
  onError: (message: string, phase: 'sanitize' | 'script' | 'runtime') => void,
): void {
  if (HARD_REFUSED_MARKUP_RE.test(rawHtml)) {
    onError('小组件包含被禁止的嵌套框架或插件标签（如 iframe / object / embed），已拦截。', 'sanitize')
    return
  }

  const stableHtml = stripIncompleteTrailingTag(rawHtml)
  const { markupWithoutScripts } = extractInlineScripts(stableHtml)
  const nextContainer = document.createElement('main')
  nextContainer.id = root.id
  nextContainer.setAttribute('aria-live', 'polite')
  nextContainer.appendChild(sanitizeMarkupToFragment(markupWithoutScripts, false))

  // While streaming <head><style>...</style> before any visible body nodes arrive, avoid wiping existing content.
  const hasVisibleBodyNode = Array.from(nextContainer.childNodes).some((node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      return (node.textContent?.trim().length ?? 0) > 0
    }
    if (node.nodeType === Node.ELEMENT_NODE) {
      return (node as Element).tagName.toLowerCase() !== 'style'
    }
    return false
  })
  if (!hasVisibleBodyNode) {
    return
  }

  for (const canvas of nextContainer.querySelectorAll('canvas')) {
    canvas.setAttribute('data-cm-chart-pending', 'true')
  }

  morphdom(root, nextContainer, {
    onBeforeElUpdated: (fromEl, toEl) => {
      // Skip identical elements (especially <style> blocks and completed cards/SVGs) to prevent repaint flicker.
      if (fromEl.isEqualNode(toEl)) return false
      return true
    },
  })
}

export function renderFinalMarkup(
  root: HTMLElement,
  rawHtml: string,
  kind: 'html' | 'svg',
  onError: (message: string, phase: 'sanitize' | 'script' | 'runtime') => void,
): void {
  cleanupWidgetRuntimeResources()

  if (HARD_REFUSED_MARKUP_RE.test(rawHtml)) {
    root.replaceChildren()
    onError('内容包含被沙箱禁止的嵌套框架或插件标签（如 iframe / object / embed），已拒绝渲染。', 'sanitize')
    return
  }

  if (kind === 'svg') {
    const fragment = sanitizeMarkupToFragment(rawHtml, true)
    root.replaceChildren(fragment)
    return
  }

  const { markupWithoutScripts, scripts, blockedExternalScript } = extractInlineScripts(rawHtml)
  const fragment = sanitizeMarkupToFragment(markupWithoutScripts, false)
  root.replaceChildren(fragment)

  if (blockedExternalScript) {
    onError('已拦截外部脚本引用（沙箱禁止加载外部 CDN 脚本）。', 'sanitize')
  }

  if (scripts.length > 0) {
    const combined = scripts.join('\n;\n').replace(/<\/script/gi, '<\\/script')
    const scriptEl = document.createElement('script')
    scriptEl.dataset.cmWidgetScript = 'true'
    scriptEl.textContent = `(function(){\n${combined}\n})();`
    try {
      root.appendChild(scriptEl)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      onError(`小组件脚本执行失败：${message}`, 'script')
    }
  }
}
