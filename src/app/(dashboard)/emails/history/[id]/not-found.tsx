import { ArrowLeft } from "lucide-react";
import Link from "next/link";

import { LinkPending } from "@/components/navigation-progress";
import { Button } from "@/components/ui/button";

export default function CampaignNotFound() {
  return (
    <div className="flex flex-col items-start gap-3 py-12">
      <h1 className="text-2xl font-semibold tracking-tight">Campaign not found</h1>
      <p className="text-sm text-muted-foreground">
        This link does not point at a campaign that exists. It may have been mistyped.
      </p>
      <Button variant="outline" nativeButton={false} render={<Link href="/emails/history" />}>
        <ArrowLeft data-icon="inline-start" />
        All campaigns
        <LinkPending />
      </Button>
    </div>
  );
}
