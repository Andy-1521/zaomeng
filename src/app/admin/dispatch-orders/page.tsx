import { redirect } from "next/navigation";
import { DISPATCH_HALL_HREF } from "@/lib/dispatchView";

export default function LegacyAdminDispatchOrdersPage() {
  redirect(DISPATCH_HALL_HREF);
}
