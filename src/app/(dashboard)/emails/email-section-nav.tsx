"use client";

import { History, Inbox, PenLine } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";

import { LinkPending } from "@/components/navigation-progress";
import { cn } from "@/lib/utils";

const SECTIONS = [
  { href: "/emails", label: "Compose", icon: PenLine, exact: true },
  { href: "/emails/history", label: "Campaigns", icon: History, exact: false },
  { href: "/emails/log", label: "Sent emails", icon: Inbox, exact: false },
] as const;

/**
 * One strip for the three email pages, in the same place and order on each, so moving between
 * writing a campaign, checking how it went and looking up a single email is one click from anywhere
 * in the section.
 */
export function EmailSectionNav() {
  const pathname = usePathname();

  return (
    <nav aria-label="Email" className="mb-6 flex gap-1 overflow-x-auto border-b">
      {SECTIONS.map(({ href, label, icon: Icon, exact }) => {
        const active = exact ? pathname === href : pathname === href || pathname.startsWith(`${href}/`);
        return (
          <Link
            key={href}
            href={href}
            aria-current={active ? "page" : undefined}
            className={cn(
              "-mb-px flex shrink-0 items-center gap-2 border-b-2 px-3 py-2 text-sm font-medium transition-colors",
              active
                ? "border-primary text-foreground"
                : "border-transparent text-muted-foreground hover:border-border hover:text-foreground",
            )}
          >
            <Icon className="size-4" />
            {label}
            <LinkPending />
          </Link>
        );
      })}
    </nav>
  );
}
