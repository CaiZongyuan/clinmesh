/**
 * Named egress call sites for the `collaboration-canvas` optional plugin.
 *
 * W2-8 (#751) wires deployment policy checks (`allowPluginWriteOutOfBusinessDb`,
 * `allowLocalExport`) into these single call sites without touching plugin internals.
 */

export interface CollaborationCanvasWriteOutContext {
  readonly operation:
    | 'daemon.start'
    | 'daemon.restart'
    | 'config.enable'
    | 'tool.call'
    | 'artifact.write-file'
    | 'artifact.update-metadata'
    | 'artifact.delete'
  readonly sessionId?: string | undefined
  readonly artifactId?: string | undefined
  readonly toolName?: string | undefined
}

export interface CollaborationCanvasExportContext {
  readonly operation:
    | 'artifact.open'
    | 'artifact.thumbnail'
    | 'tool.export'
  readonly artifactId?: string | undefined
  readonly sessionId?: string | undefined
}

/**
 * Single egress call site for canvas operations that write data outside the
 * ClinMesh business database (local Open Artifact workspace / daemon state).
 */
export function assertCollaborationCanvasWriteOutAllowed(
  _context: CollaborationCanvasWriteOutContext,
): void {
  // W2-8 (#751): add one-line deploymentPolicy check for plugin write-out of business DB here.
}

/**
 * Single egress call site for canvas export / view extraction operations.
 */
export function assertCollaborationCanvasExportAllowed(
  _context: CollaborationCanvasExportContext,
): void {
  // W2-8 (#751): add one-line deploymentPolicy check for canvas export here.
}
