import {
    createReactComponent,
    IconAlertTriangle,
    IconArchive,
    IconBoxMultiple,
    IconBucket,
    IconChartAreaLine,
    IconCpu,
    IconDatabase,
    IconDeviceSdCard,
    IconFirewallFlame,
    IconFolder,
    IconHammer,
    IconHeartbeat,
    IconLayoutGrid,
    IconLogs,
    IconPackage,
    IconRocket,
    IconServer2,
    IconSettings,
    IconStack2,
    IconTerminal2,
    IconVariable,
    IconWorld,
} from "@tabler/icons-react";

/**
 * A shipping container on Tabler's 24px grid and 2px stroke. Tabler has none: its `IconContainer` is a
 * layout container, a box with dotted sides.
 */
const IconShippingContainer = createReactComponent("outline", "shipping-container", "ShippingContainer", [
    ["path", { d: "M3 7a1 1 0 0 1 1 -1h16a1 1 0 0 1 1 1v10a1 1 0 0 1 -1 1h-16a1 1 0 0 1 -1 -1z", key: "svg-0" }],
    ["path", { d: "M8 9v6", key: "svg-1" }],
    ["path", { d: "M12 9v6", key: "svg-2" }],
    ["path", { d: "M16 9v6", key: "svg-3" }],
]);

/**
 * The one icon of each product concept, so the sidebar, the command palette, page sections and empty states
 * draw it the same way. All outline: filled icons are kept for state marks such as a failed check.
 */
export const ProductIcon = {
    overview: IconLayoutGrid,
    project: IconFolder,
    app: IconBoxMultiple,
    stack: IconStack2,
    deployment: IconRocket,
    build: IconHammer,
    logs: IconLogs,
    terminal: IconTerminal2,
    variables: IconVariable,
    healthCheck: IconHeartbeat,
    backup: IconArchive,
    volume: IconDeviceSdCard,
    database: IconDatabase,
    compute: IconCpu,
    server: IconServer2,
    firewall: IconFirewallFlame,
    domain: IconWorld,
    monitoring: IconChartAreaLine,
    alert: IconAlertTriangle,
    settings: IconSettings,
    storageConnection: IconBucket,
    containerRegistry: IconShippingContainer,
    containerImage: IconPackage,
} as const;
