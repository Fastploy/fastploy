import { IconBookFilled, IconMoonFilled, IconShieldFilled } from "@tabler/icons-react";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { toggleTheme } from "@/web/lib/theme";
import { type NavigationCommand, registerCommands } from "../registry";

type Destination = Omit<NavigationCommand, "kind" | "group">;

/** The sidebar's destinations, each behind the permission that shows it there. */
const destinations: Destination[] = [
    { id: "go:overview", label: "Overview", href: "/", icon: ProductIcon.overview, shortcut: "o" },
    { id: "go:projects", label: "Projects", href: "/projects", icon: ProductIcon.projects, shortcut: "p" },
    { id: "go:deployments", label: "Deployments", href: "/deployments", icon: ProductIcon.deployment, shortcut: "d" },
    { id: "go:builds", label: "Builds", href: "/deployments?view=builds", icon: ProductIcon.build },
    {
        id: "go:backups",
        label: "Backups",
        href: "/backups",
        icon: ProductIcon.backup,
        shortcut: "b",
        allowed: ({ can }) => can.accessBackups,
    },
    {
        id: "go:compute",
        label: "Compute",
        href: "/compute",
        icon: ProductIcon.compute,
        shortcut: "c",
        allowed: ({ can }) => can.manageCompute,
    },
    {
        id: "go:domains",
        label: "Domains",
        href: "/domains",
        icon: ProductIcon.domain,
        shortcut: "n",
        allowed: ({ can }) => can.manageDomains,
    },
    { id: "go:monitoring", label: "Monitoring", href: "/monitoring", icon: ProductIcon.monitoring, shortcut: "m" },
    {
        id: "go:alerts",
        label: "Alerts",
        href: "/alerts",
        icon: ProductIcon.alert,
        shortcut: "a",
    },
    { id: "go:settings", label: "Settings", href: "/settings", icon: ProductIcon.settings, shortcut: "s" },
    { id: "go:docs", label: "Documentation", href: "/docs", icon: IconBookFilled, keywords: ["docs", "help"] },
    {
        id: "go:operator",
        label: "Platform console",
        href: "/operator",
        icon: IconShieldFilled,
        keywords: ["operator"],
        allowed: ({ operator }) => operator !== null,
    },
];

/** The pages of Settings, for the people who may open each, listed with the other pages under "Settings". */
const settingsPages: Destination[] = [
    { id: "settings:account", label: "Account and security", href: "/settings/account", icon: ProductIcon.settings },
    {
        id: "settings:api-keys",
        label: "API keys",
        href: "/settings/account#api-keys",
        icon: ProductIcon.settings,
        keywords: ["token", "access key", "CLI", "CI"],
    },
    {
        id: "settings:cli",
        label: "CLI",
        href: "/settings/cli",
        icon: ProductIcon.settings,
        keywords: ["command line", "terminal", "install", "fastploy login"],
    },
    {
        id: "settings:general",
        label: "General",
        href: "/settings/general",
        icon: ProductIcon.settings,
        allowed: ({ can }) => can.manageOrganization,
    },
    {
        id: "settings:team",
        label: "Team",
        href: "/settings/team",
        icon: ProductIcon.settings,
        allowed: ({ can }) => can.manageTeam,
    },
    {
        id: "settings:integrations",
        label: "Integrations",
        href: "/settings/integrations",
        icon: ProductIcon.settings,
        allowed: ({ can }) => can.manageIntegrations,
    },
    {
        id: "settings:notifications",
        label: "Notifications",
        href: "/settings/notifications",
        icon: ProductIcon.settings,
        allowed: ({ can }) => can.manageOrganization,
    },
];

registerCommands("shell", {
    listed: () => [
        {
            kind: "action",
            id: "shell:theme",
            label: "Switch theme",
            group: "Actions",
            icon: IconMoonFilled,
            keywords: ["dark", "light", "appearance"],
            run: async () => toggleTheme(),
        },
    ],
    destinations: [
        ...destinations.map((command): NavigationCommand => ({ ...command, kind: "navigation", group: "Pages" })),
        ...settingsPages.map(
            (command): NavigationCommand => ({
                ...command,
                kind: "navigation",
                group: "Pages",
                detail: "Settings",
                keywords: ["settings", ...(command.keywords ?? [])],
            }),
        ),
    ],
});
