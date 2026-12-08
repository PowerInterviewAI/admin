import type { Metadata } from "next";
import { connection } from "next/server";

import { PageHeader } from "@/components/page-header";
import { describeEmailSetup } from "@/server/email/transport";
import { listRecentEmailCampaigns } from "@/server/queries/email-campaigns";
import { countMailableUsers, searchMailableUsers } from "@/server/queries/email-recipients";

import { EmailComposer } from "./email-composer";
import { RecentCampaigns } from "./recent-campaigns";

export const metadata: Metadata = { title: "Compose email" };

export default async function EmailsPage() {
  // Like the dashboard, this route reads no search params, so without an explicit request
  // dependency Next prerenders it at build time - against a database that is not running then, and
  // baking in an SMTP configuration read from whatever environment the build happened to have.
  await connection();

  const setup = describeEmailSetup();

  const [mailableCount, initialRecipients, recent] = await Promise.all([
    countMailableUsers(),
    searchMailableUsers(""),
    listRecentEmailCampaigns(),
  ]);

  return (
    <div className="flex flex-col">
      <PageHeader
        title="Compose email"
        description="Write a message, check the preview, and send it to one user, a few, or everyone active."
        // The composer holds an unsent campaign in client state, and the campaign counters below
        // it already poll for themselves.
        autoRefresh={false}
      />

      <EmailComposer
        setup={setup}
        mailableCount={mailableCount}
        initialRecipients={initialRecipients}
        year={new Date().getFullYear()}
      />

      <RecentCampaigns campaigns={recent} />
    </div>
  );
}
