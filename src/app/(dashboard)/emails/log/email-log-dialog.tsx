"use client";

import { Badge } from "@/components/ui/badge";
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
  type EmailLog,
  type EmailLogRow,
  type EmailLogStatus,
} from "@/lib/schemas/email-log";

import { PreviewFrame } from "../email-preview";

export function EmailLogStatusBadge({ status }: { status: EmailLogStatus }) {
  return (
    <Badge variant={status === "sent" ? "secondary" : "destructive"}>
      {status === "sent" ? "Delivered" : "Failed"}
    </Badge>
  );
}

interface EmailLogDialogProps {
  /** Row data, available the moment the row is clicked. */
  log: EmailLogRow | null;
  /** The same email with its body, once the round trip finishes. */
  detail: EmailLog | null;
  isLoading: boolean;
  onClose: () => void;
}

export function EmailLogDialog({ log, detail, isLoading, onClose }: EmailLogDialogProps) {
  return (
    <Dialog open={!!log} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-2xl">
        {log && (
          <>
            <DialogHeader>
              <DialogTitle className="pr-8">{log.subject}</DialogTitle>
              <DialogDescription>
                {formatDate(log.created_at)} - {EMAIL_LOG_SOURCE_LABELS[log.source]}
                {log.email_type && ` - ${titleCase(log.email_type)} style`}
              </DialogDescription>
            </DialogHeader>

            <div className="flex flex-wrap items-center gap-2">
              <EmailLogStatusBadge status={log.status} />
            </div>

            <div className="grid min-w-0 grid-cols-1 gap-3 text-sm sm:grid-cols-2">
              <Party label="From" name={log.from_name} email={log.from_email} />
              <Party label="To" name={log.to_name} email={log.to_email} />
            </div>

            {log.error && (
              <p className="rounded-md bg-destructive/10 p-3 text-sm break-words text-destructive">
                {log.error}
              </p>
            )}

            <EmailBody key={log._id} detail={detail} isLoading={isLoading} />
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function Party({ label, name, email }: { label: string; name: string | null; email: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="text-xs text-muted-foreground">{label}</span>
      {name && <span className="truncate">{name}</span>}
      <span className="truncate font-mono text-xs">{email}</span>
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

  return (
    <Tabs defaultValue="preview" className="min-w-0">
      <TabsList>
        <TabsTrigger value="preview">Preview</TabsTrigger>
        <TabsTrigger value="content">HTML</TabsTrigger>
      </TabsList>

      {detail.content_truncated && (
        <p className="pt-3 text-xs text-muted-foreground">
          Only the first {formatNumber(detail.content.length)} of{" "}
          {formatNumber(detail.content_length)} characters were kept, so the end of this email is
          missing.
        </p>
      )}

      <TabsContent value="preview" className="pt-3">
        <div className="flex justify-center overflow-x-auto rounded-lg border bg-muted/40 p-3">
          {/* The stored document, exactly as it left. Scripts stay off in the frame, so a body that
              carries one cannot run it here. */}
          <PreviewFrame html={detail.content} width={640} className="h-96" />
        </div>
      </TabsContent>

      <TabsContent value="content" className="pt-3">
        <pre className="max-h-80 overflow-auto rounded-lg bg-muted p-3 text-xs whitespace-pre-wrap break-words">
          {detail.content}
        </pre>
      </TabsContent>
    </Tabs>
  );
}
