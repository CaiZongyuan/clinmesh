import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@clinmesh/ui/components/dialog'
import { Button } from '@clinmesh/ui/components/button'
import { formatFileSize } from '@clinmesh/ui/components/file-input'
import { DownloadIcon, ExternalLinkIcon } from 'lucide-react'

export interface LightboxImageTarget {
  readonly name: string
  readonly url: string
  readonly sizeBytes?: number | undefined
  readonly width?: number | undefined
  readonly height?: number | undefined
}

export function AttachmentLightboxDialog({
  image,
  onClose,
  zh,
}: {
  readonly image: LightboxImageTarget | null
  readonly onClose: () => void
  readonly zh: boolean
}): React.JSX.Element {
  const downloadHref = image
    ? (image.url.startsWith('blob:')
        ? image.url
        : `${image.url}${image.url.includes('?') ? '&' : '?'}download=1`)
    : undefined

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      open={image !== null}
    >
      <DialogContent className="max-w-4xl gap-3 p-4">
        <DialogHeader className="pr-8">
          <DialogTitle className="truncate text-sm font-semibold">
            {image?.name ?? (zh ? '图片预览' : 'Image preview')}
          </DialogTitle>
          <DialogDescription className="text-xs">
            {[
              image?.width && image?.height ? `${image.width} × ${image.height}` : null,
              image?.sizeBytes !== undefined ? formatFileSize(image.sizeBytes) : null,
            ].filter(Boolean).join(' · ') || (zh ? '点击外部区域或按 Esc 关闭预览' : 'Click outside or press Esc to close')}
          </DialogDescription>
        </DialogHeader>

        {image !== null ? (
          <div className="flex max-h-[72vh] items-center justify-center overflow-auto rounded-lg border border-border/70 bg-muted/30 p-2">
            <img
              alt={image.name}
              className="max-h-[68vh] w-auto max-w-full rounded object-contain"
              src={image.url}
            />
          </div>
        ) : null}

        {image !== null && downloadHref !== undefined ? (
          <div className="flex items-center justify-end gap-2">
            <Button
              render={<a href={image.url} rel="noopener noreferrer" target="_blank" />}
              size="xs"
              variant="outline"
            >
              <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
              <span>{zh ? '新标签页打开' : 'Open in new tab'}</span>
            </Button>
            <Button
              render={<a download={image.name} href={downloadHref} />}
              size="xs"
              variant="secondary"
            >
              <DownloadIcon aria-hidden="true" className="size-3.5" />
              <span>{zh ? '下载原图' : 'Download'}</span>
            </Button>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  )
}
