export const SAFE_LOCAL_FRAGMENT_RE = /^#[A-Za-z0-9_-]+$/
export const SAFE_RASTER_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/i
const SAFE_BLOB_URL_RE = /^blob:/i

export function decodeCssEscapesAndComments(rawCss: string): string {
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

export function sanitizeCssUrlReferences(
  rawValue: string,
  options: { allowRasterData?: boolean } = {},
): string {
  const allowRasterData = options.allowRasterData === true
  const rewritten = rawValue.replace(
    /url\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi,
    (_match, dq: string | undefined, sq: string | undefined, bare: string | undefined) => {
      const target = (dq ?? sq ?? bare ?? '').trim()
      if (SAFE_LOCAL_FRAGMENT_RE.test(target)) {
        return `url(${target})`
      }
      if (allowRasterData && SAFE_RASTER_DATA_IMAGE_RE.test(target)) {
        return `url("${target}")`
      }
      return 'none'
    },
  )
  return rewritten.replace(
    allowRasterData
      ? /url\s*\((?!(?:#[A-Za-z0-9_-]+\)|"data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}"\)))/gi
      : /url\s*\((?!#[A-Za-z0-9_-]+\))/gi,
    'invalid(',
  )
}

export function sanitizeWidgetCssText(
  rawCss: string,
  options: { allowRasterData?: boolean } = {},
): string {
  const decoded = decodeCssEscapesAndComments(rawCss)
  return sanitizeCssUrlReferences(
    decoded
      .replace(/@(?:import|namespace)\b[^;{}]*(?:;|$)/gi, '')
      .replace(/(?<![a-z0-9_-])(?:expression|image-set|-webkit-image-set)\s*\(/gi, 'invalid(')
      .replace(/(?<![a-z0-9_-])(?:-moz-binding|behavior)\s*:/gi, 'invalid:'),
    options,
  ).replace(/<\/(style)/gi, '<\\/$1')
}

export function sanitizeWidgetContainerTree(
  container: Element,
  options: { mode: 'svg-export' | 'html-export' | 'live-runtime' },
): void {
  const allowRasterData = options.mode !== 'svg-export'
  const allowBlobMedia = options.mode === 'live-runtime'

  for (const el of container.querySelectorAll('*')) {
    const tag = el.tagName.toLowerCase()
    for (const attrName of ['src', 'poster']) {
      if (!el.hasAttribute(attrName)) continue
      if (options.mode === 'svg-export') {
        el.removeAttribute(attrName)
        continue
      }
      const value = el.getAttribute(attrName)?.trim() ?? ''
      const isAllowedRaster = tag === 'img' && SAFE_RASTER_DATA_IMAGE_RE.test(value)
      const isAllowedBlob = allowBlobMedia
        && (tag === 'img' || tag === 'video' || tag === 'audio' || tag === 'source')
        && SAFE_BLOB_URL_RE.test(value)
      if (!isAllowedRaster && !isAllowedBlob) {
        el.removeAttribute(attrName)
      }
    }

    for (const attrName of ['href', 'xlink:href']) {
      const rawVal = el.getAttribute(attrName)
      if (rawVal === null) continue
      const value = rawVal.trim()
      if (tag === 'a' && options.mode !== 'svg-export') {
        el.removeAttribute('target')
        if (value !== '#' && !SAFE_LOCAL_FRAGMENT_RE.test(value)) {
          el.setAttribute(attrName, '#')
          el.setAttribute('data-cm-blocked-href', 'true')
        }
        continue
      }
      const allowed = SAFE_LOCAL_FRAGMENT_RE.test(value)
        || (tag === 'image' && SAFE_RASTER_DATA_IMAGE_RE.test(value))
      if (!allowed) {
        el.removeAttribute(attrName)
      }
    }

    const inlineStyle = el.getAttribute('style')
    if (inlineStyle !== null) {
      el.setAttribute('style', sanitizeWidgetCssText(inlineStyle, { allowRasterData }))
    }

    for (const attr of Array.from(el.attributes)) {
      const lowerName = attr.name.toLowerCase()
      if (lowerName === 'style' || lowerName === 'href' || lowerName === 'xlink:href' || lowerName === 'src' || lowerName === 'poster') {
        continue
      }
      const decodedAttr = decodeCssEscapesAndComments(attr.value)
      if (
        /(?:url|expression)\s*\(/i.test(decodedAttr)
        || /(?<![a-z0-9_-])(?:-webkit-)?image-set\s*\(/i.test(decodedAttr)
        || /(?<![a-z0-9_-])(?:-moz-binding|behavior)\s*:/i.test(decodedAttr)
      ) {
        el.setAttribute(attr.name, sanitizeWidgetCssText(attr.value, { allowRasterData }))
      }
    }
  }

  for (const styleEl of container.querySelectorAll('style')) {
    styleEl.textContent = sanitizeWidgetCssText(styleEl.textContent ?? '', { allowRasterData })
  }
}
