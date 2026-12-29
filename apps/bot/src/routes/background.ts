export function queueBackgroundTask(
  context: { executionCtx: ExecutionContext },
  run: () => Promise<void>,
  errorMessage: string,
): void {
  const task = (async () => {
    try {
      await run()
    } catch (error) {
      console.error(errorMessage, error)
    }
  })()

  try {
    context.executionCtx.waitUntil(task)
  } catch {
    void task
  }
}
