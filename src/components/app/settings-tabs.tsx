"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { MessageCircle, Settings2 } from "lucide-react";
import { cn } from "@/lib/utils";

const TABS = [
  { href: "/settings", label: "General", Icon: Settings2 },
  { href: "/settings/whatsapp", label: "WhatsApp settings", Icon: MessageCircle },
];

export function SettingsTabs() {
  const pathname = usePathname();
  const active = pathname.startsWith("/settings/whatsapp") ? "/settings/whatsapp" : "/settings";
  return (
    <nav aria-label="Settings" className="grid grid-cols-2 gap-1 rounded-xl bg-muted p-1 sm:inline-flex sm:gap-0">
      {TABS.map(({ href, label, Icon }) => (
        <Link
          key={href}
          href={href}
          aria-current={href === active ? "page" : undefined}
          className={cn("inline-flex min-h-10 items-center justify-center gap-2 rounded-lg px-2 text-sm font-medium transition-colors sm:px-4", href === active ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground")}
        >
          <Icon className="size-4" /> {label}
        </Link>
      ))}
    </nav>
  );
}
