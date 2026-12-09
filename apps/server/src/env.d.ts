declare const __CLINMESH_PRODUCTION_BUILD__: boolean | undefined
declare const __CLINMESH_PLATFORM_VERSION__: string | undefined

interface ImportMeta {
  readonly glob: (
    pattern: string | readonly string[],
  ) => Record<string, () => Promise<Record<string, unknown>>>
}
