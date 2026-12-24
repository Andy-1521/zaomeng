export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs' && process.env.NEXT_PHASE !== 'phase-production-build' && process.env.DISPATCH_PUSH_ORIGIN) {
    const { startDispatchPush } = await import('./storage/database/dispatchPushWorker');
    startDispatchPush();
  }
}
