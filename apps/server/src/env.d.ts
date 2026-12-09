declare const __CLINMESH_PRODUCTION_BUILD__: boolean | undefined

interface ImportMeta {
  readonly glob: (
    pattern: string | readonly string[],
  ) => Record<string, () => Promise<Record<string, unknown>>>
}
