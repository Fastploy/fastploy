import {
    IconBellRingingFilled as BellRinging,
    IconKeyFilled as Key,
    IconPuzzleFilled as Puzzle,
    IconSettingsFilled as Settings,
    IconTerminal2Filled as Terminal,
    IconUserFilled as User,
} from "@tabler/icons-react";
import { useEffect, useRef } from "react";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { Link } from "@/web/components/ui/link";
import { usePageLocation } from "@/web/lib/hooks/use-page-location";

/** The design's settings sub-nav: Account, then the Organization's pages for those who manage it. */
export default function SettingsNavigation({ isAdmin }: { isAdmin: boolean }) {
    const path = usePageLocation((location) => location.pathname);
    const nav = useRef<HTMLElement>(null);
    const groups = [
        {
            label: "Account",
            items: [
                { label: "Account and security", href: "/settings/account", icon: User, visible: true },
                { label: "API keys", href: "/settings/api-keys", icon: Key, visible: true },
                { label: "CLI", href: "/settings/cli", icon: Terminal, visible: true },
            ],
        },
        {
            label: "Organization",
            items: [
                { label: "General", href: "/settings/general", icon: Settings, visible: isAdmin },
                { label: "Team", href: "/settings/team", icon: ProductIcon.team, visible: isAdmin },
                { label: "Integrations", href: "/settings/integrations", icon: Puzzle, visible: isAdmin },
                { label: "Notifications", href: "/settings/notifications", icon: BellRinging, visible: isAdmin },
            ],
        },
    ];

    // On a narrow screen the sub-nav scrolls sideways: centre the current page in it, as the design does. Only the
    // sub-nav scrolls, so the page keeps the scroll position the browser gave it.
    useEffect(() => {
        const list = nav.current;
        const current = list?.querySelector<HTMLElement>("[aria-current]");
        if (!path || !list || !current) return;
        const offset = current.getBoundingClientRect().left - list.getBoundingClientRect().left;
        list.scrollLeft += offset - (list.clientWidth - current.offsetWidth) / 2;
    }, [path]);

    return (
        <nav ref={nav} className="settings-nav" aria-label="Settings">
            {groups.map((group) => {
                const items = group.items.filter((item) => item.visible);
                if (items.length === 0) return null;
                return [
                    <p key={group.label} className="nav-label" aria-hidden>
                        {group.label}
                    </p>,
                    ...items.map((item) => {
                        const Icon = item.icon;
                        const active = path === item.href || path.startsWith(`${item.href}/`);
                        return (
                            <Link
                                key={item.href}
                                href={item.href}
                                aria-current={active ? "page" : undefined}
                                className="nav-item focus-visible:focus-ring"
                            >
                                <Icon aria-hidden />
                                <span className="label">{item.label}</span>
                            </Link>
                        );
                    }),
                ];
            })}
        </nav>
    );
}
