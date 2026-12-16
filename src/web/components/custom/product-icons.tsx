import {
    createReactComponent,
    IconArchiveFilled,
    IconBellFilled,
    IconBoxFilled,
    IconChartAreaFilled,
    IconDatabaseFilled,
    IconFolderFilled,
    IconLayoutDashboardFilled,
    IconPackageFilled,
    IconPuzzleFilled,
    IconServer2Filled,
    IconServerFilled,
    IconSettingsFilled,
    IconShieldCheckFilled,
    IconStack2Filled,
    IconTerminal2Filled,
    IconTrafficLightsFilled,
    IconWorldFilled,
} from "@tabler/icons-react";

/*
 * The redesign's own filled glyphs (its tools/build-icons.mjs), drawn on Tabler's 24px grid to sit with the filled
 * set, for concepts Tabler has no filled icon of.
 */
const IconRocketGlyph = createReactComponent("filled", "fp-rocket", "FpRocket", [
    [
        "path",
        {
            fillRule: "evenodd",
            d: "M4 13a8 8 0 0 1 7 7a6 6 0 0 0 3 -5a9 9 0 0 0 6 -8a3 3 0 0 0 -3 -3a9 9 0 0 0 -8 6a6 6 0 0 0 -5 3zm11 -5.5a1.5 1.5 0 1 0 0 3a1.5 1.5 0 0 0 0 -3z",
            key: "svg-0",
        },
    ],
    ["path", { d: "M6.6 14.6a6.5 6.5 0 0 0 -3.1 5.9a6.5 6.5 0 0 0 5.9 -3.1a9.4 9.4 0 0 0 -2.8 -2.8z", key: "svg-1" }],
]);

const IconLogsGlyph = createReactComponent("filled", "fp-logs", "FpLogs", [
    [
        "path",
        {
            fillRule: "evenodd",
            d: "M6 3h12a3 3 0 0 1 3 3v12a3 3 0 0 1 -3 3h-12a3 3 0 0 1 -3 -3v-12a3 3 0 0 1 3 -3zm1 5a1 1 0 0 0 0 2h2a1 1 0 0 0 0 -2zm5 0a1 1 0 0 0 0 2h5a1 1 0 0 0 0 -2zm-5 4a1 1 0 0 0 0 2h2a1 1 0 0 0 0 -2zm5 0a1 1 0 0 0 0 2h3a1 1 0 0 0 0 -2zm-5 4a1 1 0 0 0 0 2h2a1 1 0 0 0 0 -2zm5 0a1 1 0 0 0 0 2h4a1 1 0 0 0 0 -2z",
            key: "svg-0",
        },
    ],
]);

const IconVariableGlyph = createReactComponent("filled", "fp-variable", "FpVariable", [
    [
        "path",
        {
            fillRule: "evenodd",
            d: "M6 3h12a3 3 0 0 1 3 3v12a3 3 0 0 1 -3 3h-12a3 3 0 0 1 -3 -3v-12a3 3 0 0 1 3 -3zm2.6 5.2a1 1 0 0 0 -1.4 .2c-1.6 2.2 -1.6 5 0 7.2a1 1 0 1 0 1.6 -1.2c-1.1 -1.5 -1.1 -3.3 0 -4.8a1 1 0 0 0 -.2 -1.4zm6.8 0a1 1 0 0 0 -.2 1.4c1.1 1.5 1.1 3.3 0 4.8a1 1 0 1 0 1.6 1.2c1.6 -2.2 1.6 -5 0 -7.2a1 1 0 0 0 -1.4 -.2zm-4.7 1.1a1 1 0 0 0 -1.4 1.4l1.3 1.3l-1.3 1.3a1 1 0 1 0 1.4 1.4l1.3 -1.3l1.3 1.3a1 1 0 0 0 1.4 -1.4l-1.3 -1.3l1.3 -1.3a1 1 0 0 0 -1.4 -1.4l-1.3 1.3z",
            key: "svg-0",
        },
    ],
]);

const IconVolumeGlyph = createReactComponent("filled", "fp-volume", "FpVolume", [
    ["path", { d: "M12 2c4.4 0 8 1.3 8 3v2c0 1.7 -3.6 3 -8 3s-8 -1.3 -8 -3v-2c0 -1.7 3.6 -3 8 -3z", key: "svg-0" }],
    ["path", { d: "M4 10.2c1.8 1.1 4.8 1.8 8 1.8s6.2 -.7 8 -1.8v3.8c0 1.7 -3.6 3 -8 3s-8 -1.3 -8 -3z", key: "svg-1" }],
    [
        "path",
        {
            d: "M4 17.2c1.8 1.1 4.8 1.8 8 1.8s6.2 -.7 8 -1.8v1.8c0 1.7 -3.6 3 -8 3s-8 -1.3 -8 -3z",
            opacity: ".55",
            key: "svg-2",
        },
    ],
]);

/**
 * The one icon of each product concept, so the sidebar, the command palette, page sections and empty states draw it
 * the same way: the redesign's icon for it, Tabler filled or the redesign's own glyph.
 */
export const ProductIcon = {
    overview: IconLayoutDashboardFilled,
    project: IconFolderFilled,
    app: IconBoxFilled,
    stack: IconStack2Filled,
    deployment: IconRocketGlyph,
    build: IconPackageFilled,
    logs: IconLogsGlyph,
    terminal: IconTerminal2Filled,
    variables: IconVariableGlyph,
    healthCheck: IconTrafficLightsFilled,
    backup: IconArchiveFilled,
    volume: IconVolumeGlyph,
    database: IconDatabaseFilled,
    compute: IconServer2Filled,
    server: IconServerFilled,
    firewall: IconShieldCheckFilled,
    domain: IconWorldFilled,
    monitoring: IconChartAreaFilled,
    alert: IconBellFilled,
    settings: IconSettingsFilled,
    storageConnection: IconPuzzleFilled,
    containerRegistry: IconPackageFilled,
    containerImage: IconBoxFilled,
} as const;
