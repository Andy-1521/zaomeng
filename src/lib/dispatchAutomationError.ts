export class DispatchAutomationError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
