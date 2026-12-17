"use client";

import Image from "next/image";
import Link, { useLinkStatus } from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import {
  ChevronRight,
  LayoutDashboard,
  Users,
  CreditCard,
  History,
  Inbox,
  Mail,
  Mic,
  Monitor,
  PenLine,
  ScrollText,
  ShieldCheck,
  UserRound,
} from "lucide-react";

import { usePendingNavigation } from "@/components/navigation-progress";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { useSession } from "@/components/session-context";
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
} from "@/components/ui/sidebar";
import { Spinner } from "@/components/ui/spinner";
import { canAccessPath } from "@/lib/rbac";

interface NavEntry {
  href: string;
  label: string;
  icon: React.ComponentType;
  /** Pages of one section, listed under it. `exact` stops the section's own page staying lit on its siblings. */
  children?: (NavEntry & { exact?: boolean })[];
}

const NAV_ITEMS: NavEntry[] = [
  { href: "/", label: "Dashboard", icon: LayoutDashboard },
  { href: "/users", label: "Users", icon: Users },
  { href: "/interviews", label: "Interviews", icon: Mic },
  { href: "/payments", label: "Payments", icon: CreditCard },
  { href: "/sessions", label: "Sessions", icon: Monitor },
  {
    href: "/emails",
    label: "Email",
    icon: Mail,
    children: [
      { href: "/emails", label: "Compose", icon: PenLine, exact: true },
      { href: "/emails/history", label: "Campaigns", icon: History },
      { href: "/emails/log", label: "Sent emails", icon: Inbox },
    ],
  },
  { href: "/audit-logs", label: "Audit Logs", icon: ScrollText },
];

/**
 * Separated from the entity routes because these are about this dashboard rather than about the
 * product: every item above reads backend's data, and these two read who is allowed to.
 */
const ADMIN_NAV_ITEMS: NavEntry[] = [
  { href: "/access", label: "Access", icon: ShieldCheck },
  { href: "/account", label: "Your account", icon: UserRound },
];

export function AppSidebar({ pendingCount = 0 }: { pendingCount?: number }) {
  const pathname = usePathname();
  const { role } = useSession();

  // No entry for a page the gate would refuse. Listing them disabled was the other option and it
  // reads worse: the sidebar is a map of where you can go, not a list of where you cannot.
  const visible = (item: NavEntry) => canAccessPath(role, item.href);
  const overview = NAV_ITEMS.filter(visible);
  const dashboard = ADMIN_NAV_ITEMS.filter(visible);

  return (
    <Sidebar collapsible="icon">
      <SidebarHeader className="px-4 py-3 transition-[padding] duration-200 ease-linear group-data-[collapsible=icon]:px-2">
        <div className="flex items-center gap-2">
          <Image
            src="/logo.png"
            alt=""
            width={32}
            height={32}
            loading="eager"
            className="size-8 shrink-0"
          />
          <div className="flex flex-col leading-tight group-data-[collapsible=icon]:hidden">
            <span className="text-sm font-semibold">Power Interview AI</span>
            <span className="text-xs text-muted-foreground">Admin</span>
          </div>
        </div>
      </SidebarHeader>
      <SidebarContent>
        {/* A role with no product-wide pages would otherwise get an empty "Overview" heading
            promising content that is not there. */}
        {overview.length > 0 && (
          <SidebarGroup>
            <SidebarGroupLabel>Overview</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                {overview.map((item) => (
                  <NavItem key={item.href} item={item} pathname={pathname} />
                ))}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        )}

        <SidebarGroup>
          <SidebarGroupLabel>This dashboard</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu>
              {dashboard.map((item) => (
                <NavItem
                  key={item.href}
                  item={item}
                  pathname={pathname}
                  // Sign-ups wait on a human, and nothing else in the app would ever mention them.
                  // The badge is the only thing that turns "somebody requested access" into
                  // something an admin finds without going looking for it.
                  badge={item.href === "/access" && pendingCount > 0 ? pendingCount : undefined}
                />
              ))}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
    </Sidebar>
  );
}

/**
 * The clicked entry's icon turns into a spinner until the route answers. It has to be its own
 * component: `useLinkStatus` reports for the `<Link>` it is rendered inside, and `NavItem` is
 * outside it. The spinner takes the icon's place and size, so nothing in the row moves.
 */
function NavIcon({ icon: Icon }: { icon: React.ComponentType }) {
  const { pending } = useLinkStatus();
  usePendingNavigation(pending);

  return pending ? <Spinner /> : <Icon />;
}

function NavItem({
  item,
  pathname,
  badge,
}: {
  item: NavEntry;
  pathname: string;
  badge?: number;
}) {
  // "/" would otherwise prefix-match every route and stay lit on all of them.
  const isActive = item.href === "/" ? pathname === "/" : pathname.startsWith(item.href);

  if (item.children) return <NavSection item={item} pathname={pathname} isActive={isActive} />;

  return (
    <SidebarMenuItem>
      <NavButton item={item} isActive={isActive} />
      {badge !== undefined && <SidebarMenuBadge>{badge}</SidebarMenuBadge>}
    </SidebarMenuItem>
  );
}

function NavButton({ item, isActive }: { item: NavEntry; isActive: boolean }) {
  return (
    <SidebarMenuButton render={<Link href={item.href} />} isActive={isActive} tooltip={item.label}>
      <NavIcon icon={item.icon} />
      <span>{item.label}</span>
    </SidebarMenuButton>
  );
}

/**
 * The row stays a link to the section's first page and the chevron beside it folds the sub-pages,
 * so collapsing never costs a click to get somewhere. Entering the section from elsewhere unfolds
 * it: a sub-menu hiding the page you are on would leave nothing in the sidebar lit.
 */
function NavSection({
  item,
  pathname,
  isActive,
}: {
  item: NavEntry;
  pathname: string;
  isActive: boolean;
}) {
  const [open, setOpen] = useState(isActive);
  const [wasActive, setWasActive] = useState(isActive);
  if (isActive !== wasActive) {
    setWasActive(isActive);
    if (isActive) setOpen(true);
  }

  return (
    <Collapsible open={open} onOpenChange={setOpen} render={<SidebarMenuItem />}>
      <NavButton item={item} isActive={isActive} />
      <CollapsibleTrigger
        render={<SidebarMenuAction className="data-panel-open:rotate-90" />}
        aria-label={`${open ? "Collapse" : "Expand"} ${item.label}`}
      >
        <ChevronRight />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <SidebarMenuSub>
          {item.children?.map((child) => {
            const childActive = child.exact
              ? pathname === child.href
              : pathname === child.href || pathname.startsWith(`${child.href}/`);
            return (
              <SidebarMenuSubItem key={child.href}>
                <SidebarMenuSubButton render={<Link href={child.href} />} isActive={childActive}>
                  <NavIcon icon={child.icon} />
                  <span>{child.label}</span>
                </SidebarMenuSubButton>
              </SidebarMenuSubItem>
            );
          })}
        </SidebarMenuSub>
      </CollapsibleContent>
    </Collapsible>
  );
}
