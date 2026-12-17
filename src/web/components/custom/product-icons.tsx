import {
    createReactComponent,
    IconArchiveFilled,
    IconBellFilled,
    IconBook2Filled,
    IconBoxFilled,
    IconChartAreaFilled,
    IconDatabaseFilled,
    IconFolderFilled,
    IconFoldersFilled,
    IconLayoutDashboardFilled,
    IconPackageFilled,
    IconPuzzleFilled,
    IconServer2Filled,
    IconServerFilled,
    IconSettingsFilled,
    IconShieldCheckFilled,
    IconShieldLockFilled,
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

const IconUsersGlyph = createReactComponent("filled", "fp-users", "FpUsers", [
    ["path", { d: "M9 3a4 4 0 1 1 0 8a4 4 0 0 1 0 -8z", key: "svg-0" }],
    ["path", { d: "M7 13h4a5 5 0 0 1 5 5v1a2 2 0 0 1 -2 2h-10a2 2 0 0 1 -2 -2v-1a5 5 0 0 1 5 -5z", key: "svg-1" }],
    ["path", { d: "M16.1 3.1a4 4 0 0 1 0 7.8a5.97 5.97 0 0 0 0 -7.8z", key: "svg-2" }],
    [
        "path",
        {
            d: "M17.9 13.1a5 5 0 0 1 4.1 4.9v1a2 2 0 0 1 -2 2h-1.17c.11 -.31 .17 -.65 .17 -1v-1a6.98 6.98 0 0 0 -1.1 -5.9z",
            key: "svg-3",
        },
    ],
]);

const STROKE = { fill: "none", stroke: "currentColor", strokeWidth: "2", strokeLinecap: "round" } as const;

const IconCpuGlyph = createReactComponent("filled", "fp-cpu", "FpCpu", [
    [
        "path",
        {
            fillRule: "evenodd",
            d: "M7 5h10a2 2 0 0 1 2 2v10a2 2 0 0 1 -2 2h-10a2 2 0 0 1 -2 -2v-10a2 2 0 0 1 2 -2zm3 5v4h4v-4z",
            key: "svg-0",
        },
    ],
    ["path", { d: "M9 2v3m6 -3v3m-6 14v3m6 -3v3m-13 -13h3m-3 6h3m14 -6h3m-3 6h3", ...STROKE, key: "svg-1" }],
]);

const IconMemoryGlyph = createReactComponent("filled", "fp-memory", "FpMemory", [
    ["path", { d: "M4 6h16a2 2 0 0 1 2 2v7a1 1 0 0 1 -1 1h-18a1 1 0 0 1 -1 -1v-7a2 2 0 0 1 2 -2z", key: "svg-0" }],
    ["path", { d: "M5 18v2m4 -2v2m6 -2v2m4 -2v2", ...STROKE, key: "svg-1" }],
]);

const IconDiskGlyph = createReactComponent("filled", "fp-disk", "FpDisk", [
    [
        "path",
        {
            fillRule: "evenodd",
            d: "M6 3h12a3 3 0 0 1 3 3v12a3 3 0 0 1 -3 3h-12a3 3 0 0 1 -3 -3v-12a3 3 0 0 1 3 -3zm6 4a5 5 0 1 0 0 10a5 5 0 0 0 0 -10zm0 3.5a1.5 1.5 0 1 1 0 3a1.5 1.5 0 0 1 0 -3z",
            key: "svg-0",
        },
    ],
]);

const IconCommitGlyph = createReactComponent("filled", "fp-commit", "FpCommit", [
    ["circle", { cx: "12", cy: "12", r: "4", key: "svg-0" }],
    ["path", { d: "M3 12h4m10 0h4", ...STROKE, key: "svg-1" }],
]);

const IconCronGlyph = createReactComponent("filled", "fp-cron", "FpCron", [
    [
        "path",
        {
            fillRule: "evenodd",
            d: "M12 2a10 10 0 1 1 0 20a10 10 0 0 1 0 -20zm0 4a1 1 0 0 0 -1 1v5c0 .27 .1 .52 .3 .7l3 3a1 1 0 0 0 1.4 -1.4l-2.7 -2.7v-4.6a1 1 0 0 0 -1 -1z",
            key: "svg-0",
        },
    ],
]);

const IconRedisGlyph = createReactComponent("filled", "fp-redis", "FpRedis", [
    ["path", { d: "M12 3l9 3.6l-9 3.6l-9 -3.6z", key: "svg-0" }],
    ["path", { d: "M3 10.2l9 3.6l9 -3.6v2.4l-9 3.6l-9 -3.6z", opacity: ".8", key: "svg-1" }],
    ["path", { d: "M3 15.6l9 3.6l9 -3.6v2.4l-9 3.6l-9 -3.6z", opacity: ".6", key: "svg-2" }],
]);

/** An open padlock: Tabler's filled lock with its shackle lifted. */
export const IconLockOpenGlyph = createReactComponent("filled", "fp-lock-open", "FpLockOpen", [
    [
        "path",
        {
            fillRule: "evenodd",
            d: "M7 10h10a3 3 0 0 1 3 3v6a3 3 0 0 1 -3 3h-10a3 3 0 0 1 -3 -3v-6a3 3 0 0 1 3 -3zm5 4a2 2 0 1 0 0 4a2 2 0 0 0 0 -4z",
            key: "svg-0",
        },
    ],
    ["path", { d: "M8 10v-3a4 4 0 0 1 7.75 -1.4", ...STROKE, key: "svg-1" }],
]);

/** The Fastploy mark as the design draws it in the sidebar's tile and the palette's foot: the caret over its bar. */
export const FastployGlyph = createReactComponent("filled", "fp-fastploy", "FpFastploy", [
    [
        "path",
        {
            d: "M5.95 13.25l6.05 -6.05l6.05 6.05",
            fill: "none",
            stroke: "currentColor",
            strokeWidth: "2.8",
            strokeLinecap: "round",
            strokeLinejoin: "round",
            key: "svg-0",
        },
    ],
    [
        "path",
        {
            d: "M7.7 18.35h8.6",
            fill: "none",
            stroke: "currentColor",
            strokeWidth: "2.8",
            strokeLinecap: "round",
            opacity: ".5",
            key: "svg-1",
        },
    ],
]);

/**
 * The one icon of each product concept, so the sidebar, the command palette, page sections and empty states draw it
 * the same way: the redesign's icon for it, Tabler filled or the redesign's own glyph.
 */
export const ProductIcon = {
    overview: IconLayoutDashboardFilled,
    /** The Projects page; one Project is a folder. */
    projects: IconFoldersFilled,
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
    docs: IconBook2Filled,
    team: IconUsersGlyph,
    platformConsole: IconShieldLockFilled,
    cpu: IconCpuGlyph,
    memory: IconMemoryGlyph,
    disk: IconDiskGlyph,
    commit: IconCommitGlyph,
    cron: IconCronGlyph,
    redis: IconRedisGlyph,
} as const;
