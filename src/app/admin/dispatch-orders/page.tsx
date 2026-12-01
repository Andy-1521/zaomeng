import { redirect } from "next/navigation";

export default function AdminDispatchOrdersPage() {
  redirect("/admin/generations?tab=dispatch");
}
