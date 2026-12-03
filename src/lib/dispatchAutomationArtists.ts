export function automationArtistIds() {
  const configured = process.env.DISPATCH_AUTOMATION_DESIGNER_IDS || process.env.DISPATCH_AUTOMATION_DESIGNER_ID || "";
  return [...new Set(configured.split(",").map(id => id.trim()).filter(Boolean))];
}

export const maxProductionSlots = 10;
