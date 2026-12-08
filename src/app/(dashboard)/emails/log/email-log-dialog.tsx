"use client";

import Link from "next/link";

import { LinkPending } from "@/components/navigation-progress";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { formatDate, formatNumber, titleCase } from "@/lib/format";
import {
  EMAIL_LOG_SOURCE_LABELS,
  EMAIL_LOG_STATUS_LABELS,
  type EmailLog,
  type EmailLogRow,
  type EmailLogRowStatus,
  isWithheldBody,
} from "@/lib/schemas/email-log";

import { PreviewFrame } from "../email-preview";

const STATUS_VARIANTS = {
  sent: "secondary",
  failed: "destructive",
  unconfirmed: "outline",
  unknown: "outline",
} as const satisfies Record<EmailLogRowStatus, "secondary" | "destructive" | "outline">;

export function EmailLogStatusBadge({ status }: { status: EmailLogRowStatus }) {
  return <Badge variant={STATUS_VARIANTS[status]}>{EMAIL_LOG_STATUS_LABELS[status]}</Badge>;
}

interface EmailLogDialogProps {
  /** Row data, available the moment the row is clicked. */
  log: EmailLogRow | null;
  /** The same email with its body, once the round trip finishes. */
  detail: EmailLog | null;
  isLoading: boolean;
  /** Why the body could not be loaded, for the row that is open. */
  error: string | null;
  onRetry: () => void;
  onClose: () => void;
}

export function EmailLogDialog({
  log,
  detail,
  isLoading,
  error,
  onRetry,
  onClose,
}: EmailLogDialogProps) {
  return (
    <Dialog open={!!log} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-2xl">
        {log && (
          <div className="-m-4 flex max-h-[calc(100dvh-2rem)] min-w-0 flex-col gap-4 overflow-y-auto p-4">
            <DialogHeader>
              <DialogTitle className="pr-8">{log.subject || "(No subject)"}</DialogTitle>
              <DialogDescription>
                {formatDate(log.created_at)} - {EMAIL_LOG_SOURCE_LABELS[log.source]}
                {log.email_type && ` - ${titleCase(log.email_type)} style`}
              </DialogDescription>
            </DialogHeader>

            <div className="flex flex-wrap items-center gap-2">
              <EmailLogStatusBadge status={log.status} />
              {log.source === "campaign" && log.campaign_id && log.status !== "failed" && (
                <Link
                  href={`/emails/history/${log.campaign_id}`}
                  className="text-sm text-muted-foreground underline underline-offset-4 hover:text-foreground"
                >
                  Open the campaign
                  <LinkPending />
                </Link>
              )}
            </div>

            <div className="grid min-w-0 grid-cols-1 gap-3 text-sm sm:grid-cols-2">
              <Party label="From" name={log.from_name} email={log.from_email} />
              <Party label="To" name={log.to_name} email={log.to_email} />
            </div>

            {log.status === "unconfirmed" && (
              <p className="rounded-md bg-muted p-3 text-sm text-muted-foreground">
                The connection was interrupted after the message started going out, so the mail
                server may have accepted it. Check with the user before sending it again.
              </p>
            )}

            {log.status === "failed" && log.source === "campaign" && (
              <p className="rounded-md bg-muted p-3 text-sm text-muted-foreground">
                A later Retry may have reached this recipient. Check{" "}
                <Link
                  href={
                    log.campaign_id ? `/emails/history/${log.campaign_id}` : "/emails/history"
                  }
                  className="underline underline-offset-4"
                >
                  {log.campaign_id ? "the campaign" : "Campaigns"}
                  <LinkPending />
                </Link>
                {" "}before sending it again.
              </p>
            )}

            {log.error && (
              <p
                className={
                  log.status === "failed"
                    ? "rounded-md bg-destructive/10 p-3 text-sm break-words text-destructive"
                    : "text-sm break-words text-muted-foreground"
                }
              >
                {log.error}
              </p>
            )}

            {error && !isLoading ? (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border p-3 text-sm">
                <span className="text-destructive">{error}</span>
                <Button variant="outline" size="sm" onClick={onRetry}>
                  Try again
                </Button>
              </div>
            ) : (
              <EmailBody key={log._id} detail={detail} isLoading={isLoading} />
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function Party({ label, name, email }: { label: string; name: string | null; email: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="text-xs text-muted-foreground">{label}</span>
      {name && (
        <span className="truncate" title={name}>
          {name}
        </span>
      )}
      <span className="truncate font-mono text-xs" title={email}>
        {email}
      </span>
    </div>
  );
}

function EmailBody({ detail, isLoading }: { detail: EmailLog | null; isLoading: boolean }) {
  if (isLoading || !detail) {
    return (
      <div className="flex flex-col gap-2">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-64 w-full rounded-lg" />
      </div>
    );
  }

  if (isWithheldBody(detail)) {
    return (
      <p className="rounded-md bg-muted p-3 text-sm text-muted-foreground">
        The body of this email is not stored because it contained a one-time code that could not
        be safely hidden.
      </p>
    );
  }

  // Backend stores no body when its template failed to render, since nothing was sent.
  if (detail.content === "") {
    return (
      <p className="rounded-md bg-muted p-3 text-sm text-muted-foreground">
        No body was stored for this email: nothing was rendered or sent.
      </p>
    );
  }

  return (
    <Tabs defaultValue="preview" className="min-w-0">
      <TabsList>
        <TabsTrigger value="preview">Preview</TabsTrigger>
        <TabsTrigger value="content">HTML</TabsTrigger>
      </TabsList>

      {detail.content_truncated && (
        <p className="pt-3 text-xs text-muted-foreground">
          Only the first {formatNumber(Array.from(detail.content).length)}
          {detail.content_length > 0 && ` of ${formatNumber(detail.content_length)}`} characters were
          kept, so the end of this email is missing.
        </p>
      )}

      <TabsContent value="preview" className="pt-3">
        <div className="flex justify-center overflow-x-auto rounded-lg border bg-muted/40 p-3">
          {/* The stored document, exactly as it left. Scripts stay off in the frame, so a body that
              carries one cannot run it here. */}
          <PreviewFrame html={detail.content} width={640} className="h-96" blockRemote />
        </div>
        <p className="pt-2 text-xs text-muted-foreground">
          Remote images and links are turned off, so viewing this email does not trigger its tracking.
        </p>
      </TabsContent>

      <TabsContent value="content" className="pt-3">
        <pre className="max-h-80 overflow-auto rounded-lg bg-muted p-3 text-xs whitespace-pre-wrap break-words">
          {detail.content}
        </pre>
      </TabsContent>
    </Tabs>
  );
}
