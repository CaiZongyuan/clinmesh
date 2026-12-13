export async function validDocument(bytes: Buffer, mediaType: string) {
  try {
    if (mediaType === 'image/jpeg') {
      if (bytes.length < 4 || bytes.readUInt16BE() !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return false
      const { default: jpeg } = await import('jpeg-js')
      const image = jpeg.decode(bytes, { tolerantDecoding: false, maxResolutionInMP: 8, maxMemoryUsageInMB: 128 })
      return image.width > 0 && image.height > 0 && !('exifBuffer' in image && image.exifBuffer) && !image.comments?.length
    }
    if (mediaType !== 'application/pdf' || !bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))
      || !/%%EOF\s*$/.test(bytes.subarray(-64).toString('latin1'))) return false
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
    const task = getDocument({ data: Uint8Array.from(bytes), useWorkerFetch: false, stopAtErrors: true, verbosity: 0 })
    try {
      const pdf = await task.promise
      if (!pdf.numPages || pdf.numPages > 200 || await pdf.hasJSActions() || await pdf.getAttachments()) return false
      for (let index = 1; index <= pdf.numPages; index++) await pdf.getPage(index)
      return true
    } finally { await task.destroy() }
  } catch { return false }
}
