interface Recording { sessionId: string; revision: number; status: string }

export async function pauseRecording(
  stop: () => void,
  session: Recording,
  pending: Promise<Recording> | undefined,
  pause: (revision: number) => Promise<unknown>,
  read: () => Promise<Recording | null>,
) {
  stop()
  const latest = pending ? await pending.catch(read) : session
  if (latest?.sessionId !== session.sessionId || latest.status !== 'recording') return
  try { await pause(latest.revision) }
  catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'AMBIENT_SCRIBE_CONFLICT')) throw error
    const current = await read()
    if (current?.sessionId === session.sessionId && current.status === 'recording') await pause(current.revision)
  }
}
