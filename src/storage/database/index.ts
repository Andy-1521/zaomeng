// 导出Manager实例
export { userManager } from "./userManager";
export { transactionManager } from "./transactionManager";
export { capturedImageManager } from "./capturedImageManager";
export { materialFolderManager } from "./materialFolderManager";
export { rechargeCodeManager } from "./rechargeCodeManager";
export { marketManager } from "./marketManager";
export { supportTicketManager } from "./supportTicketManager";
export { dispatchOrderManager } from "./dispatchOrderManager";
export { getDb, getMysqlPool } from "./client";

// 导出类型和schema（从schema.ts）
export * from "./shared/schema";
