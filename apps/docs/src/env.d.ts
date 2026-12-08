interface ImportMeta {
  readonly env: {
    readonly DEV: boolean
    readonly PROD: boolean
  }
  readonly hot?: {
    dispose(callback: () => void): void
  }
  readonly glob: <T = Record<string, unknown>>(
    pattern: string | readonly string[],
  ) => Record<string, () => Promise<T>>
}

declare module '*.webp' {
  const src: string
  export default src
}

declare module 'virtual:clinmesh-chart-umd-raw' {
  const chartUmdRaw: string
  export default chartUmdRaw
}

declare module 'virtual:clinmesh-ui-sdk-web-raw' {
  const uiSdkWebRaw: string
  export default uiSdkWebRaw
}

declare module 'openseadragon/build/openseadragon/openseadragon.min.js' {
  function OpenSeadragon(options: Record<string, unknown>): OpenSeadragon.Viewer

  namespace OpenSeadragon {
    export interface TileEvent {
      fullyLoaded?: boolean
    }

    export interface TiledImage {
      addHandler(eventName: string, handler: (event: TileEvent) => void): void
    }

    export interface Viewport {
      getZoom(current?: boolean): number
      viewportToImageZoom(zoom: number): number
      zoomBy(factor: number): void
      goHome(): void
      getMaxZoom(): number
      getMinZoom(): number
      zoomTo(zoom: number): void
      applyConstraints(): void
    }

    export interface Viewer {
      viewport: Viewport
      world: { getItemAt(index: number): TiledImage }
      addHandler(eventName: string, handler: (...args: unknown[]) => void): void
      open(tileSource: unknown): void
      destroy(): void
    }

    export class Point {
      x: number
      y: number
      constructor(x: number, y: number)
    }

    export class Rect {
      x: number
      y: number
      width: number
      height: number
      constructor(x: number, y: number, width: number, height: number)
    }

    export class TileSource {
      constructor(options: Record<string, unknown>)
    }

    export interface ImageJob {
      tile: { x: number; y: number; level: number }
      userData: Record<string, unknown>
      finish(data: unknown, request: unknown, dataType?: string): void
      fail(message: string, request: unknown): void
    }
  }

  export default OpenSeadragon
}
