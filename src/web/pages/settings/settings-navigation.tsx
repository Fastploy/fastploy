import {
    IconApi as Api,
    IconBell as Bell,
    IconBuilding as Building,
    IconPlug as Plug,
    IconTerminal2 as Terminal,
    IconUserShield as UserShield,
    IconUsers as Users,
} from "@tabler/icons-react";
import { useLocation } from "@tanstack/react-router";
import { Link } from "@/web/components/ui/link";
import { cn } from "@/web/lib/utils/utils";

export default function SettingsNavigation({ isAdmin }: { isAdmin: boolean }) {
    const path = useLocation({ select: (location) => location.pathname });
    const groups = [
        {
            label: "Account",
            items: [
                { label: "Account and security", href: "/settings/account", icon: UserShield, visible: true },
                { label: "API keys", href: "/settings/api-keys", icon: Api, visible: true },
                { label: "CLI", href: "/settings/cli", icon: Terminal, visible: true },
            ],
        },
        {
            label: "Organization",
            items: [
                { label: "General", href: "/settings/general", icon: Building, visible: isAdmin },
                { label: "Team", href: "/settings/team", icon: Users, visible: isAdmin },
                { label: "Integrations", href: "/settings/integrations", icon: Plug, visible: isAdmin },
                { label: "Notifications", href: "/settings/notifications", icon: Bell, visible: isAdmin },
            ],
        },
    ];

    return (
        <aside className="lg:sticky lg:top-20 lg:h-fit">
            <nav className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-2 lg:mx-0 lg:flex-col lg:gap-6 lg:px-0 lg:pb-0">
                {groups.map((group) => {
                    const items = group.items.filter((item) => item.visible);
                    if (items.length === 0) return null;
                    return (
                        <div key={group.label} className="flex shrink-0 gap-1 lg:flex-col">
                            <p className="hidden px-3 pb-1 text-label-12 text-tertiary lg:block">{group.label}</p>
                            {items.map((item) => {
                                const Icon = item.icon;
                                const active = path === item.href || path.startsWith(`${item.href}/`);
                                return (
                                    <Link
                                        key={item.href}
                                        href={item.href}
                                        aria-current={active ? "page" : undefined}
                                        className={cn(
                                            "flex h-8 shrink-0 items-center gap-2 whitespace-nowrap rounded-control px-3 text-label-14 transition-colors duration-fast",
                                            active
                                                ? "bg-surface-hover text-foreground"
                                                : "text-muted-foreground hover:bg-surface-hover/60 hover:text-foreground",
                                        )}
                                    >
                                        <Icon
                                            className={cn(
                                                "size-4 shrink-0",
                                                active ? "text-foreground" : "text-tertiary",
                                            )}
                                        />
                                        {item.label}
                                    </Link>
                                );
                            })}
                        </div>
                    );
                })}
            </nav>
        </aside>
    );
}
