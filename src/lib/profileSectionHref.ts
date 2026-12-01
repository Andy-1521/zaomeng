export type ProfileSection = "info" | "security" | "transactions" | "recharge";

const PROFILE_SECTION_PATHS: Record<ProfileSection, string> = {
  info: "/profile",
  security: "/profile/security",
  transactions: "/profile/transactions",
  recharge: "/profile/recharge",
};

export function getProfileSectionHref(section: ProfileSection) {
  return PROFILE_SECTION_PATHS[section];
}

export function getProfileSectionFromLegacyTab(tab: string | null): ProfileSection | null {
  if (tab === "info" || tab === "security" || tab === "transactions" || tab === "recharge") {
    return tab;
  }
  return null;
}
