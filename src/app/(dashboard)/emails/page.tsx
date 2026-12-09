import type { Metadata } from "next";
import { connection } from "next/server";

import { PageHeader } from "@/components/page-header";
import { describeEmailSetup } from "@/server/email/transport";
import { countMailableUsers, searchMailableUsers } from "@/server/queries/email-recipients";

import { EmailComposer } from "./email-composer";

export const metadata: Metadata = { title: "Compose email" };

export default async function EmailsPage() {
  // Like the dashboard, this route reads no search params, so without an explicit request
  // dependency Next prerenders it at build time - against a database that is not running then, and
  // baking in an email configuration read from whatever environment the build happened to have.
  await connection();

  const setup = describeEmailSetup();

  const [mailableCount, initialRecipients] = await Promise.all([
    countMailableUsers(),
    searchMailableUsers(""),
  ]);

  return (
    <div className="flex flex-col">
      <PageHeader
        title="Compose email"
        description="Write a message, check the preview, and send it to one user, a few, or everyone active."
        // The composer holds an unsent campaign in client state, and its progress card polls for
        // itself.
        autoRefresh={false}
      />

      <EmailComposer
        setup={setup}
        mailableCount={mailableCount}
        initialRecipients={initialRecipients}
        year={new Date().getFullYear()}
      />
    </div>
  );
}
