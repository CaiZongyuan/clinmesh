export const SAFE_LOCAL_FRAGMENT_RE = /^#[A-Za-z0-9_-]+$/
export const SAFE_RASTER_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/i
export const SAFE_DATA_AUDIO_RE = /^data:audio\/(?:mpeg|mp3|wav|x-wav|ogg|webm|aac|flac|mp4)(?:;\s*codecs=[A-Za-z0-9._,-]+)?;base64,[A-Za-z0-9+/]+={0,2}$/i
export const SAFE_DATA_VIDEO_RE = /^data:video\/(?:mp4|webm|ogg)(?:;\s*codecs=[A-Za-z0-9._,-]+)?;base64,[A-Za-z0-9+/]+={0,2}$/i
const SAFE_BLOB_URL_RE = /^blob:/i
const SRCSET_DESCRIPTOR_RE = /^\d+(?:\.\d+)?[wx]$/i

export function decodeCssEscapesAndComments(rawCss: string): string {
  let current = rawCss
  for (let iter = 0; iter < 4; iter += 1) {
    const next = current
      .replace(/\/\*[\s\S]*?\*\//g, '')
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
      .replace(/\/\*[\s\S]*?\*\//g, '')
    if (next === current) break
    current = next
  }
  return current
}

export function isSafeWidgetAssetUrl(
  rawUrl: string,
  options: {
    tag: string
    attrName?: 'src' | 'poster' | 'srcset'
    parentTag?: string | null
    allowRasterData: boolean
    allowBlobMedia: boolean
  },
): boolean {
  const value = rawUrl.trim()
  if (value.length === 0) return false
  const attrName = options.attrName ?? 'src'

  if (attrName === 'poster') {
    if (options.tag !== 'video') return false
    return (options.allowRasterData && SAFE_RASTER_DATA_IMAGE_RE.test(value))
      || (options.allowBlobMedia && SAFE_BLOB_URL_RE.test(value))
  }

  if (attrName === 'srcset') {
    if (options.tag !== 'img' && options.tag !== 'source') return false
    return (options.allowRasterData && SAFE_RASTER_DATA_IMAGE_RE.test(value))
      || (options.allowBlobMedia && SAFE_BLOB_URL_RE.test(value))
  }

  const isAllowedBlob = options.allowBlobMedia
    && (options.tag === 'img' || options.tag === 'video' || options.tag === 'audio' || options.tag === 'source')
    && SAFE_BLOB_URL_RE.test(value)
  if (isAllowedBlob) return true

  if (!options.allowRasterData) return false

  if (options.tag === 'img') {
    return SAFE_RASTER_DATA_IMAGE_RE.test(value)
  }
  if (options.tag === 'audio') {
    return SAFE_DATA_AUDIO_RE.test(value)
  }
  if (options.tag === 'video') {
    return SAFE_DATA_VIDEO_RE.test(value)
  }
  if (options.tag === 'source') {
    if (options.parentTag === 'audio') {
      return SAFE_DATA_AUDIO_RE.test(value)
    }
    if (options.parentTag === 'video') {
      return SAFE_DATA_VIDEO_RE.test(value) || SAFE_DATA_AUDIO_RE.test(value)
    }
    if (options.parentTag === 'picture') {
      return SAFE_RASTER_DATA_IMAGE_RE.test(value)
    }
    return (
      SAFE_RASTER_DATA_IMAGE_RE.test(value)
      || SAFE_DATA_AUDIO_RE.test(value)
      || SAFE_DATA_VIDEO_RE.test(value)
    )
  }
  return false
}

function sanitizeSrcsetValue(
  rawSrcset: string,
  options: { tag: string; allowRasterData: boolean; allowBlobMedia: boolean },
): string | null {
  const sanitizedCandidates: string[] = []
  let pos = 0
  const len = rawSrcset.length

  while (pos < len) {
    while (pos < len && /[\s,]/.test(rawSrcset[pos]!)) pos += 1
    if (pos >= len) break

    let urlEnd = pos
    if (rawSrcset.slice(pos, pos + 5).toLowerCase() === 'data:') {
      let seenComma = false
      while (urlEnd < len) {
        const ch = rawSrcset[urlEnd]!
        if (/\s/.test(ch)) break
        if (ch === ',') {
          if (seenComma) break
          seenComma = true
        }
        urlEnd += 1
      }
    } else {
      while (urlEnd < len && !/[\s,]/.test(rawSrcset[urlEnd]!)) urlEnd += 1
    }

    const candidateUrl = rawSrcset.slice(pos, urlEnd).trim()
    pos = urlEnd

    while (pos < len && /\s/.test(rawSrcset[pos]!)) pos += 1
    let descEnd = pos
    while (descEnd < len && rawSrcset[descEnd] !== ',') descEnd += 1
    const descriptor = rawSrcset.slice(pos, descEnd).trim()
    pos = descEnd < len ? descEnd + 1 : descEnd

    if (
      !isSafeWidgetAssetUrl(candidateUrl, { ...options, attrName: 'srcset' })
      || (descriptor.length > 0 && !SRCSET_DESCRIPTOR_RE.test(descriptor))
    ) {
      return null
    }
    sanitizedCandidates.push(descriptor.length > 0 ? `${candidateUrl} ${descriptor}` : candidateUrl)
  }

  return sanitizedCandidates.length > 0 ? sanitizedCandidates.join(', ') : null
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
    const parentTag = el.parentElement?.tagName.toLowerCase() ?? null
    for (const attrName of ['src', 'poster'] as const) {
      if (!el.hasAttribute(attrName)) continue
      if (options.mode === 'svg-export') {
        el.removeAttribute(attrName)
        continue
      }
      const value = el.getAttribute(attrName)?.trim() ?? ''
      if (!isSafeWidgetAssetUrl(value, { tag, attrName, parentTag, allowRasterData, allowBlobMedia })) {
        el.removeAttribute(attrName)
      }
    }

    if (el.hasAttribute('srcset')) {
      if (options.mode === 'svg-export') {
        el.removeAttribute('srcset')
      } else {
        const sanitizedSrcset = sanitizeSrcsetValue(el.getAttribute('srcset') ?? '', {
          tag,
          allowRasterData,
          allowBlobMedia,
        })
        if (sanitizedSrcset === null) {
          el.removeAttribute('srcset')
        } else {
          el.setAttribute('srcset', sanitizedSrcset)
        }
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
      if (
        lowerName === 'style'
        || lowerName === 'href'
        || lowerName === 'xlink:href'
        || lowerName === 'src'
        || lowerName === 'poster'
        || lowerName === 'srcset'
      ) {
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
