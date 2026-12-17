#!/usr/bin/env node
/**
 * Design system enforcement.
 *
 * The token contract lives in `src/web/globals.css`. This check keeps product
 * code from reaching past it: no literal colours, no off-scale type, no
 * hand-rolled shadows or durations. Every exception is listed in ALLOWLIST
 * with a reason, so drift has to be argued for rather than merged quietly.
 *
 * Run with `yarn lint:design`.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
// The rules govern what the dashboard renders: its pages, components and client code, and the shared models whose
// labels it shows. The server, worker, CLI and specs render nothing.
const SCAN_ROOTS = ["src/web", "src/shared"];
const SCANNED_FILE = /(?<!\.spec)\.tsx?$/;
const STYLESHEET = /\.css$/;

// The build's CSS minifier keeps only the `-webkit-` line when it follows the standard one, and Chrome ignores that
// prefixed alias, so the glass loses its blur. The prefixed line goes first.
const BACKDROP_ORDER = {
    id: "backdrop-filter-order",
    message:
        "`backdrop-filter` without `-webkit-backdrop-filter` on the line before it. Put the prefixed line first, or the build drops the standard one.",
};

const PALETTE =
    "slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose";
const COLOR_PREFIX =
    "bg|text|border|ring|fill|stroke|from|via|to|shadow|outline|decoration|caret|accent|divide|placeholder";

// Capitalised on purpose in copy, and acronyms. Any other word after an action verb is written in sentence case: "Add
// port", not "Add Port".
const PRODUCT_TERMS =
    "Organization|Organizations|Project|Projects|Environment|Environments|App|Apps|Deployment|Deployments|Build|Builds|Backup|Backups|Domain|Domains|Volume|Volumes|Compute|Server|Servers|Replica|Replicas|Stack|Stacks|Compose|Webhook|Storage|Git|GitHub|Container|Network|Health|Monitoring|Autoscaling|Integrations|Let|PostgreSQL|Postgres|MySQL|MariaDB|MongoDB|ClickHouse|Redis|Docker|DB|QR|HTTP|HTTPS|TCP|UDP|CPU|SSH|REST|API|S3|TLS|DNS|2FA|Zeeli|Cloudflare|R2";
const ACTION_VERBS =
    "Add|Create|Delete|Edit|Remove|Open|View|Stop|Restart|Save|Change|New|Generate|Export|Show|Connect|Detach|Forget|Reset|Turn|Download|Copy|Enable|Disable|Suspend|Resume|Restore|Revoke|Invite|Assign|Rename|Verify|Mark|Start|Pause";
const TITLE_CASE_WORD = `(?!(?:${PRODUCT_TERMS})\\b)[A-Z][a-z]+`;

// Padding, margin, gap and space utilities, optionally negative. Not preceded by a word character or a
// hyphen, so `item-5` or `max-sm` never reads as one.
const SPACING_UTILITY =
    "(?<![\\w-])-?(?:p|px|py|pt|pb|pl|pr|ps|pe|m|mx|my|mt|mb|ml|mr|ms|me|gap|gap-x|gap-y|space-x|space-y)";

export const RULES = [
    {
        id: "title-case-action",
        pattern: new RegExp(
            `(?:(?:okButton|title|label):\\s*["'\`]|>\\s*|/>\\s+|^\\s+)(?:${ACTION_VERBS})\\s${TITLE_CASE_WORD}`,
            "g",
        ),
        message:
            "Title-case action label. Use sentence case; only product terms from docs/product-language.md stay capitalised.",
    },
    {
        id: "forced-uppercase",
        pattern: /["'`][^"'`]*\buppercase\b[^"'`]*["'`]/g,
        message: "Use sentence-case labels. Keep technical acronyms in the copy; do not force uppercase with styling.",
    },
    {
        id: "raw-hex",
        pattern: /#[0-9a-fA-F]{3,8}\b/g,
        message:
            "Literal hex colour. Use a semantic token utility (bg-*, text-*, border-*) or a --token in globals.css.",
    },
    {
        id: "raw-palette",
        pattern: new RegExp(`\\b(?:${COLOR_PREFIX})-(?:${PALETTE})-(?:50|\\d{3})\\b`, "g"),
        message:
            "Stock Tailwind palette colour. Use the product's semantic colours (brand, success, warning, danger, info, muted...).",
    },
    {
        id: "arbitrary-color",
        pattern: new RegExp(`\\b(?:${COLOR_PREFIX})-\\[(?:#|rgb|hsl|oklch|oklab|color-mix|var\\(--)`, "g"),
        message: "Arbitrary colour value. Add a token to globals.css and use the generated utility.",
    },
    {
        id: "arbitrary-font-size",
        pattern: /\btext-\[[0-9.]+(?:px|rem|em|pt)\]/g,
        message:
            "Off-scale font size. Use text-heading-14/16/20/24, text-copy-13/14/16, text-label-12/14, or the stock text-xs/sm/base ramp.",
    },
    {
        id: "arbitrary-shadow",
        pattern: /\bshadow-\[/g,
        message:
            "Hand-rolled shadow. Use shadow-sm/md/lg/xl for elevation, or shadow-ring-*/shadow-hairline-* for rings.",
    },
    {
        id: "arbitrary-radius",
        // Numeric values only. `rounded-[inherit]` is a CSS keyword, not an off-scale value.
        pattern: /\brounded-\[[0-9.]+(?:px|rem|em|%)?\]/g,
        message: "Off-scale corner radius. Use rounded-control, rounded-field, or the rounded-xs/sm/md/lg/xl scale.",
    },
    {
        id: "bare-duration",
        pattern: /\bduration-\d+\b/g,
        message: "Unnamed transition duration. Use duration-fast, duration-base, duration-slow, or duration-slower.",
    },
    {
        id: "arbitrary-spacing",
        pattern: new RegExp(`${SPACING_UTILITY}-\\[`, "g"),
        message:
            "Arbitrary spacing. Use the scale (steps 1, 2, 3, 4, 6, 8, 12: 4 to 48px) or a named step such as px-page-gutter.",
    },
    {
        id: "off-scale-spacing",
        // The stock steps between the scale's: 2, 6, 10, 20 and 40px.
        pattern: new RegExp(`${SPACING_UTILITY}-(?:0\\.5|1\\.5|2\\.5|5|10)(?![\\w.])`, "g"),
        message: "Off-scale spacing step. Use steps 1, 2, 3, 4, 6, 8 or 12 (4, 8, 12, 16, 24, 32 or 48px).",
    },
    {
        id: "numeric-z-index",
        pattern: /(?<![\w-])-?z-(?:\d+|\[)/g,
        message:
            "Numeric z-index. Use a layer: z-base, z-raised, z-sticky, z-overlay, z-dialog, z-popover, z-toast or z-tooltip.",
    },
    {
        id: "stock-easing",
        pattern: /(?<![\w-])ease-(?:(?:in-out|out|in)(?![\w-])|\[)/g,
        message: "Unnamed easing. Use ease-standard, ease-enter or ease-exit.",
    },
    {
        id: "off-scale-breakpoint",
        // A variant runs straight into its utility; an object key such as `sm: "..."` is followed by a space.
        pattern: /(?<![\w-])(?:max-)?(?:sm|xl|2xl):(?=[\w[!-])/g,
        message:
            "Off-scale breakpoint. The breakpoints are md (768px), lg (1024px) and desktop (1440px), mobile first.",
    },
    {
        id: "hand-rolled-focus-ring",
        pattern: /(?:focus-visible|has-\[:focus-visible\]):ring-(?:2|offset|inset)/g,
        message:
            "Hand-rolled focus ring. Use focus-visible:focus-ring, or focus-visible:focus-ring-inset on a full-width row.",
    },
    {
        id: "intl-outside-format",
        // src/shared/format is where dates and numbers are formatted; tools/ratchet.mjs counts the same files.
        pattern: /\.toLocale(?:Date|Time)?String\(|new\s+Intl\.DateTimeFormat\b/g,
        appliesTo: (file) => !file.startsWith("src/shared/format/"),
        message:
            "Date or number formatted in place. Use src/shared/format: dateFormat or useDateFormat for dates, formatNumber and the metric formatters for numbers, formatCron for schedules.",
    },
    {
        id: "legacy-type-token",
        // These names resolve to nothing: the size-named scale is the one to use.
        pattern: /\btext-(?:title|control|meta|micro)\b/g,
        message:
            "Retired type token. Use text-heading-14/16/20/24, text-copy-13/14/16, text-label-12/13/14, or text-button-14.",
    },
    {
        id: "heading-size-override",
        // Heading tokens carry size, line-height, letter-spacing, and weight.
        // Anything added here silently overrides the token.
        pattern:
            /<h[1-4][^>]*className="[^"]*\b(?:text-(?:xs|sm|base|lg|xl|2xl|3xl|4xl|5xl)|text-(?:copy|label|button)-\d+|font-(?:thin|light|normal|medium|semibold|bold|extrabold|black)|tracking-[a-z[]|leading-[a-z0-9[])/g,
        message:
            "Off-scale heading. Use text-heading-20 for application page titles (text-heading-24 on standalone pages), text-heading-16 for dialog and section titles, text-heading-14 for card and subsection titles. The token already sets weight, line-height, and tracking.",
    },
    {
        id: "card-header-layout",
        // CardHeader has an `actions` slot, so every header row aligns the same way.
        pattern: /<CardHeader[^>]*className="[^"]*\b(?:flex-row|justify-between|sm:flex-row)\b/g,
        message:
            "Hand-rolled card header row. Use <CardHeader actions={...}> — it owns the title block, the gap, and the action alignment.",
    },
    {
        id: "dialog-width-override",
        // DialogContent has a size scale (sm|md|lg|xl|full), so dialog widths stay on it.
        pattern: /<DialogContent[^=]*className="[^"]*(?:[a-z]+:)?max-w-/g,
        message: 'Ad-hoc modal width. Use <DialogContent size="sm|md|lg|xl|full"> instead.',
    },
    {
        id: "sheet-width-override",
        pattern: /<SheetContent[^=]*className="[^"]*(?:[a-z]+:)?max-w-/g,
        message: 'Ad-hoc panel width. Use <SheetContent size="sm|md|lg|xl"> instead.',
    },
    {
        id: "overlay-scrim-literal",
        pattern: /\bbg-(?:black|white)\/\d+/g,
        message: "Literal modal scrim. Use SCRIM_CLASS from @/web/components/ui/overlay.",
    },
    {
        id: "faked-modal-scroll",
        pattern: /<ScrollArea[^>]*className="[^"]*max-h-\[\d+vh\]/g,
        message: "Faked modal scroll region. Use <DialogBody> or <SheetBody> — it owns the scrolling.",
    },
    {
        id: "capped-scroll",
        // A list pages instead of scrolling inside its card; only floating layers, logs and code scroll in place.
        pattern:
            /["'`][^"'`]*\b(?:max-h-[^\s"'`]+[^"'`]*\boverflow-(?:y-)?(?:auto|scroll)|overflow-(?:y-)?(?:auto|scroll)[^"'`]*\bmax-h-[^\s"'`]+)[^"'`]*["'`]/g,
        message:
            "A list scrolling inside a capped height. Limit it with useShowAll or useLoadMore (list-limit.tsx); only menus, popovers, logs and code scroll in place (allowlist those with a reason).",
    },
    {
        id: "hand-rolled-empty-state",
        pattern: /className="[^"]*\bborder-dashed\b[^"]*\btext-center\b/g,
        message: "Hand-rolled empty state. Use the EmptyState component so every empty surface reads the same.",
    },
    {
        id: "title-size-override",
        // The primitive owns the size. Call sites may only add layout classes.
        pattern:
            /<(?:Card|Dialog|AlertDialog|Sheet)Title[^>]*className="[^"]*\b(?:text-(?:xs|sm|base|lg|xl|2xl|3xl)|text-(?:heading|copy|label|button)-\d+|font-(?:normal|medium|semibold|bold))\b/g,
        message:
            "Title size set at the call site. Remove the override; use the `muted` variant if you need the small muted label.",
    },
];

/**
 * Exceptions. Each entry needs a reason; an entry with no reason is a bug.
 */
export const ALLOWLIST = [
    {
        file: "src/web/components/custom/console-terminal.ts",
        rules: ["raw-hex"],
        reason: "xterm.js takes a JS theme object and cannot read CSS custom properties. Keep in sync with --console and --brand by hand.",
    },
    {
        file: "src/web/components/ui/chart.tsx",
        rules: ["raw-hex", "arbitrary-radius"],
        reason: "The hex values are Recharts' own default stroke colours, matched inside attribute selectors precisely so they can be overridden with our tokens. The 2px radii are legend swatches on an 8-10px box, below the smallest scale step.",
    },
    {
        file: "src/web/pages/project/app/$appId/general/app-source.tsx",
        rules: ["hand-rolled-empty-state"],
        reason: "Wizard step placeholder, not an empty list. It carries bespoke inline source pickers that EmptyState cannot express.",
    },
    {
        file: "src/web/pages/project/app/$appId/general/app-source-wizard/github-repository-step.tsx",
        rules: ["hand-rolled-empty-state"],
        reason: "Wizard step placeholder, not an empty list. It carries bespoke inline repository controls that EmptyState cannot express.",
    },
    {
        file: "src/web/components/custom/empty-state.tsx",
        rules: ["hand-rolled-empty-state"],
        reason: "This is the EmptyState component itself; it necessarily owns the dashed-border treatment.",
    },
    {
        file: "src/web/components/ui/command.tsx",
        rules: ["capped-scroll"],
        reason: "The command menu is a floating layer; its results scroll inside it.",
    },
    {
        file: "src/web/components/custom/deployment-activity-panel.tsx",
        rules: ["capped-scroll"],
        reason: "The deployment activity panel is a popover; its rows scroll inside it.",
    },
    {
        file: "src/web/pages/backups/new-backup-schedule.tsx",
        rules: ["capped-scroll"],
        reason: "The App picker is a dropdown menu; its options scroll inside it.",
    },
    {
        file: "src/web/pages/compute/$computeId/system-updates.tsx",
        rules: ["capped-scroll"],
        reason: "Command output in a pre block is a log, which scrolls in place.",
    },
];

function isAllowed(relativePath, ruleId) {
    return ALLOWLIST.some((entry) => entry.file === relativePath && entry.rules.includes(ruleId));
}

// The redesign draws every icon filled (its tools/build-icons.mjs). Only these linear glyphs stay outline, so an outline
// Tabler icon with a filled variant is drift. The zoom controls' plus is the one outline plus.
const OUTLINE_ICON = {
    id: "outline-icon",
    message:
        "Outline Tabler icon that has a filled variant. Import its `…Filled` variant; New, Add and Create buttons use IconCirclePlusFilled.",
};
const LINEAR_ICONS = new Set(
    "ChevronDown ChevronUp ChevronLeft ChevronRight Selector X Check Minus Menu2 Circle Refresh History Logout Upload Rotate RotateClockwise ArrowsMaximize ArrowsMinimize Maximize Webhook GitBranch GitPullRequest GitMerge"
        .split(" ")
        .map((name) => `Icon${name}`),
);
const ZOOM_CONTROLS = "src/web/components/custom/graph-controls.tsx";
const TABLER_ICONS = join(REPO_ROOT, "node_modules/@tabler/icons-react/dist/esm/icons");
const TABLER_IMPORT = /import\s*\{([^}]*)\}\s*from\s*"@tabler\/icons-react"/g;

function hasFilledVariant(name) {
    return existsSync(join(TABLER_ICONS, `${name}Filled.mjs`));
}

/** Scan one source file's Tabler imports: each icon is the filled variant unless the design draws it linear. */
export function scanIcons(relativePath, source, filled = hasFilledVariant) {
    const violations = [];
    for (const match of source.matchAll(TABLER_IMPORT)) {
        const line = source.slice(0, match.index).split("\n").length;
        for (const specifier of match[1].split(",")) {
            const name = specifier.trim().split(/\s+as\s+/)[0];
            if (!/^Icon[A-Z]/.test(name) || name.endsWith("Filled") || LINEAR_ICONS.has(name)) continue;
            if (name === "IconPlus" ? relativePath === ZOOM_CONTROLS : !filled(name)) continue;
            violations.push({
                file: relativePath,
                line,
                rule: OUTLINE_ICON.id,
                match: name,
                message: OUTLINE_ICON.message,
            });
        }
    }
    return violations;
}

function* sourceFiles(pattern) {
    for (const root of SCAN_ROOTS) {
        for (const entry of readdirSync(join(REPO_ROOT, root), { recursive: true, withFileTypes: true })) {
            if (entry.isFile() && pattern.test(entry.name)) yield join(entry.parentPath, entry.name);
        }
    }
}

/** Scan one stylesheet: each standard `backdrop-filter` comes right after its `-webkit-` line. */
export function scanStylesheet(relativePath, source) {
    const lines = source.split("\n");
    return lines.flatMap((line, index) => {
        const declaration = line.match(/(?<![\w-])backdrop-filter\s*:[^;]*/);
        if (!declaration || lines[index - 1]?.includes("-webkit-backdrop-filter")) return [];
        return [
            {
                file: relativePath,
                line: index + 1,
                rule: BACKDROP_ORDER.id,
                match: declaration[0].trim(),
                message: BACKDROP_ORDER.message,
            },
        ];
    });
}

// Each rule once more, run over a whole file with `^` matching at every line's start. A rule that matches some line
// also matches the whole file, so a rule that matches nowhere in it is not run line by line.
const WHOLE_FILE_PATTERNS = new Map(RULES.map((rule) => [rule.id, new RegExp(rule.pattern.source, "m")]));

/**
 * Scan a single file's contents. Exported so the test suite can drive it
 * without touching the filesystem.
 */
export function scanSource(relativePath, source) {
    const violations = [];
    const rules = RULES.filter(
        (rule) =>
            !isAllowed(relativePath, rule.id) &&
            rule.appliesTo?.(relativePath) !== false &&
            WHOLE_FILE_PATTERNS.get(rule.id).test(source),
    );
    if (rules.length === 0) return violations;
    const lines = source.split("\n");

    lines.forEach((line, index) => {
        for (const rule of rules) {
            rule.pattern.lastIndex = 0;
            const matches = line.match(rule.pattern);
            if (!matches) continue;
            for (const match of matches) {
                violations.push({
                    file: relativePath,
                    line: index + 1,
                    rule: rule.id,
                    match,
                    message: rule.message,
                });
            }
        }
    });

    return violations;
}

function repositoryPath(absolute) {
    return relative(REPO_ROOT, absolute).split(sep).join("/");
}

export function scanRepository() {
    const violations = [];
    for (const absolute of sourceFiles(SCANNED_FILE)) {
        const path = repositoryPath(absolute);
        const source = readFileSync(absolute, "utf8");
        violations.push(...scanSource(path, source), ...scanIcons(path, source));
    }
    for (const absolute of sourceFiles(STYLESHEET)) {
        violations.push(...scanStylesheet(repositoryPath(absolute), readFileSync(absolute, "utf8")));
    }
    return violations;
}

function main() {
    const violations = scanRepository();

    if (violations.length === 0) {
        console.log("design tokens: no violations");
        return 0;
    }

    for (const [ruleId, group] of Map.groupBy(violations, (violation) => violation.rule)) {
        console.error(`\n${ruleId} (${group.length})`);
        console.error(`  ${group[0].message}`);
        for (const violation of group) {
            console.error(`    ${violation.file}:${violation.line}  ${violation.match}`);
        }
    }

    console.error(
        `\n${violations.length} design token violation(s). Fix them, or add a reasoned entry to ALLOWLIST in tools/check-design-tokens.mjs.`,
    );
    return 1;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
    process.exit(main());
}
