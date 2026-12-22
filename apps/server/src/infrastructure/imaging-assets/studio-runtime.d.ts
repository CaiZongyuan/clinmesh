// Optional development integration. A clean ClinMesh checkout can run without the local SDK.
declare module '*/.medical-spatial/runtime.js' {
  export function createStudioRuntime(options: { root: string; projectId: string }): {
    release(workspaceDir: string, leaseId: string): void
    acquire(options: { workspaceDir: string; parentOrigin: string }): Promise<unknown>
    shutdown(): Promise<void>
  }
}
