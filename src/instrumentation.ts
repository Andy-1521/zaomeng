export async function register() {
  if (process.env.NEXT_RUNTIME==='nodejs' && process.env.NEXT_PHASE!=='phase-production-build' &&
      (process.env.DISPATCH_RECEPTION_FROM || process.env.DISPATCH_FIRST_REPAIR_FROM || process.env.SUPPORT_V2_ENABLED==='1')) {
    const {startReception}=await import('./storage/database/dispatchReception');
    startReception();
    if (process.env.SUPPORT_V2_ENABLED==='1' && process.env.SUPPORT_V2_BUYERS) {
      const {processSupport}=await import('./storage/database/supportPilot');
      let busy=false;
      setInterval(async()=>{
        if (busy) return;
        busy=true;
        try {for(let i=0;i<10 && await processSupport();i++) { /* drain due turns */ }}
        catch {console.warn('[ServiceV2] 在线接待暂不可用，留言已保留');}
        finally {busy=false;}
      },1000).unref();
    }
  }
  if (process.env.NEXT_RUNTIME === 'nodejs' && process.env.NEXT_PHASE !== 'phase-production-build' && process.env.DISPATCH_PUSH_ORIGIN) {
    const { startDispatchPush } = await import('./storage/database/dispatchPushWorker');
    startDispatchPush();
  }
}
