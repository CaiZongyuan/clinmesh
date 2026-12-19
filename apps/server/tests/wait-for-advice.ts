import { clinicalPromptBundleSchema } from '@clinmesh/contracts/clinical-prompt-cards'

export async function waitForAdvice(read: () => Promise<unknown>) {
  let snapshot = clinicalPromptBundleSchema.parse(await read())
  while (snapshot.adviceRun?.status === 'running') {
    await new Promise(resolve => setTimeout(resolve, 20))
    snapshot = clinicalPromptBundleSchema.parse(await read())
  }
  return snapshot
}
