import assert from "node:assert/strict";
import { test } from "vitest";

import { ALLOWLIST, RULES, scanIcons, scanRepository, scanSource, scanStylesheet } from "./check-design-tokens.mjs";

const UNLISTED = "src/web/pages/example/example.tsx";

test("rejects forced uppercase while preserving technical acronyms and machine values", () => {
    for (const source of [
        '<div className="uppercase">Builds today</div>',
        '<div style={{ textTransform: "uppercase" }}>Builds today</div>',
    ]) {
        assert.ok(ruleIds(scanSource(UNLISTED, source)).includes("forced-uppercase"));
    }
    assert.deepEqual(scanSource(UNLISTED, "<label>CPU usage</label>"), []);
    assert.deepEqual(scanSource(UNLISTED, "const state = value.toUpperCase();"), []);
});

function ruleIds(violations) {
    return violations.map((violation) => violation.rule).sort();
}

test("flags literal hex colours", () => {
    const violations = scanSource(UNLISTED, `<div className="p-2" style={{ color: "#ff7a1a" }} />`);
    assert.deepEqual(ruleIds(violations), ["raw-hex"]);
});

test("flags stock Tailwind palette colours", () => {
    const violations = scanSource(UNLISTED, `<div className="bg-zinc-800 text-emerald-500" />`);
    assert.deepEqual(ruleIds(violations), ["raw-palette", "raw-palette"]);
});

test("flags arbitrary colour values", () => {
    const violations = scanSource(UNLISTED, `<div className="bg-[hsl(var(--background))]" />`);
    assert.deepEqual(ruleIds(violations), ["arbitrary-color"]);
});

test("flags off-scale font sizes", () => {
    const violations = scanSource(UNLISTED, `<span className="text-[13px]" />`);
    assert.deepEqual(ruleIds(violations), ["arbitrary-font-size"]);
});

test("flags hand-rolled shadows", () => {
    const violations = scanSource(UNLISTED, `<div className="shadow-[0_0_0_3px_hsl(var(--brand)/0.16)]" />`);
    assert.deepEqual(ruleIds(violations), ["arbitrary-shadow"]);
});

test("flags unnamed transition durations", () => {
    const violations = scanSource(UNLISTED, `<div className="transition-colors duration-150" />`);
    assert.deepEqual(ruleIds(violations), ["bare-duration"]);
});

test("accepts the named motion utilities", () => {
    const violations = scanSource(UNLISTED, `<div className="transition-colors duration-fast" />`);
    assert.deepEqual(violations, []);
});

test("accepts rounded-[inherit] because it is a keyword, not an off-scale value", () => {
    const violations = scanSource(UNLISTED, `<div className="rounded-[inherit]" />`);
    assert.deepEqual(violations, []);
});

test("flags off-scale numeric radii", () => {
    const violations = scanSource(UNLISTED, `<div className="rounded-[3px]" />`);
    assert.deepEqual(ruleIds(violations), ["arbitrary-radius"]);
});

test("accepts token-only markup", () => {
    const source = `<div className="rounded-field bg-surface-hover text-copy-13 text-muted-foreground shadow-hairline" />`;
    assert.deepEqual(scanSource(UNLISTED, source), []);
});

test("flags the retired role tokens", () => {
    for (const token of ["text-title", "text-control", "text-meta", "text-micro"]) {
        assert.deepEqual(ruleIds(scanSource(UNLISTED, `<span className="${token}" />`)), ["legacy-type-token"]);
    }
});

test("flags headings that set their own size", () => {
    assert.deepEqual(ruleIds(scanSource(UNLISTED, `<h3 className="text-sm font-semibold">Password</h3>`)), [
        "heading-size-override",
    ]);
    assert.deepEqual(ruleIds(scanSource(UNLISTED, `<h1 className="text-2xl font-bold tracking-tight">Profile</h1>`)), [
        "heading-size-override",
    ]);
});

test("flags weight and tracking added on top of a heading token", () => {
    // The token already sets 600 and -0.32px; overriding defeats the scale.
    assert.deepEqual(ruleIds(scanSource(UNLISTED, `<h3 className="text-heading-16 font-medium">Password</h3>`)), [
        "heading-size-override",
    ]);
    assert.deepEqual(ruleIds(scanSource(UNLISTED, `<h1 className="text-heading-24 tracking-tight">Profile</h1>`)), [
        "heading-size-override",
    ]);
});

test("accepts the three canonical heading levels", () => {
    assert.deepEqual(scanSource(UNLISTED, `<h1 className="text-heading-24">Profile</h1>`), []);
    assert.deepEqual(scanSource(UNLISTED, `<h2 className="text-heading-16">Password</h2>`), []);
    assert.deepEqual(scanSource(UNLISTED, `<h4 className="text-heading-14">Backup operations</h4>`), []);
    // Colour and layout remain fine.
    assert.deepEqual(scanSource(UNLISTED, `<h2 className="text-heading-16 text-destructive">Danger zone</h2>`), []);
    assert.deepEqual(scanSource(UNLISTED, `<h3 className="truncate text-heading-16">{name}</h3>`), []);
});

test("flags title primitives whose size is set at the call site", () => {
    for (const tag of ["CardTitle", "DialogTitle", "AlertDialogTitle", "SheetTitle"]) {
        assert.deepEqual(ruleIds(scanSource(UNLISTED, `<${tag} className="text-sm">Password</${tag}>`)), [
            "title-size-override",
        ]);
    }
});

test("accepts layout-only classes on title primitives", () => {
    assert.deepEqual(scanSource(UNLISTED, `<CardTitle className="flex items-center gap-2">Health</CardTitle>`), []);
    assert.deepEqual(scanSource(UNLISTED, `<CardTitle className="truncate">{project.name}</CardTitle>`), []);
    assert.deepEqual(scanSource(UNLISTED, `<CardTitle variant="overline">CPU</CardTitle>`), []);
});

test("flags hand-rolled card header rows", () => {
    const source = `<CardHeader className="flex-row items-start justify-between gap-4">`;
    assert.deepEqual(ruleIds(scanSource(UNLISTED, source)), ["card-header-layout"]);
});

test("accepts the CardHeader leading and actions slots", () => {
    assert.deepEqual(scanSource(UNLISTED, `<CardHeader actions={<Button />}>`), []);
    assert.deepEqual(scanSource(UNLISTED, `<CardHeader leading={<Icon />} actions={<Badge />}>`), []);
    assert.deepEqual(scanSource(UNLISTED, `<CardHeader className="pb-2">`), []);
});

test("flags hand-rolled empty states", () => {
    const source = `<div className="rounded-xl border border-dashed p-12 text-center text-sm" />`;
    assert.deepEqual(ruleIds(scanSource(UNLISTED, source)), ["hand-rolled-empty-state"]);
});

test("flags a list that scrolls inside a capped height", () => {
    for (const source of [
        '<CardContent className="max-h-80 overflow-auto">',
        'const listScrollClassName = "max-h-80 overflow-y-auto overscroll-contain pr-2";',
        '<div className="overflow-y-scroll rounded-lg max-h-[min(420px,60vh)]">',
    ]) {
        assert.ok(ruleIds(scanSource(UNLISTED, source)).includes("capped-scroll"), source);
    }
    assert.deepEqual(scanSource(UNLISTED, '<div className="max-h-80">'), []);
    assert.deepEqual(scanSource(UNLISTED, '<div className="overflow-x-auto">'), []);
});

test("flags ad-hoc modal widths", () => {
    const source = `<DialogContent className="md:max-w-[425px]">`;
    assert.deepEqual(ruleIds(scanSource(UNLISTED, source)), ["dialog-width-override"]);
});

test("accepts the modal size scale", () => {
    assert.deepEqual(scanSource(UNLISTED, `<DialogContent size="sm">`), []);
    assert.deepEqual(scanSource(UNLISTED, `<DialogContent size="xl" className="max-h-[80vh]">`), []);
});

test("honours the allowlist per file and per rule", () => {
    const source = `<path fill="#336791" />`;
    assert.deepEqual(scanSource("src/web/components/custom/console-terminal.ts", source), []);
    assert.deepEqual(ruleIds(scanSource(UNLISTED, source)), ["raw-hex"]);
});

test("allowlist entries are well formed", () => {
    const knownRules = new Set(RULES.map((rule) => rule.id));
    for (const entry of ALLOWLIST) {
        assert.ok(entry.reason && entry.reason.length > 20, `${entry.file} needs a real reason`);
        assert.ok(entry.rules.length > 0, `${entry.file} allowlists no rules`);
        for (const rule of entry.rules) {
            assert.ok(knownRules.has(rule), `${entry.file} allowlists unknown rule ${rule}`);
        }
    }
});

test("the repository is free of design token violations", () => {
    const violations = scanRepository();
    const rendered = violations.map((v) => `${v.file}:${v.line} ${v.rule} ${v.match}`).join("\n");
    assert.deepEqual(violations, [], `unexpected design token violations:\n${rendered}`);
});

test("flags title-case action labels but keeps product terms capitalised", () => {
    for (const source of [
        'okButton: "Delete Port",',
        "<Button><Plus /> Add Auth Credential</Button>",
        "                    Copy Connection String",
    ]) {
        assert.ok(ruleIds(scanSource(UNLISTED, source)).includes("title-case-action"), source);
    }
    for (const source of [
        'okButton: "Delete Volume",',
        "<Button><Plus /> Add port</Button>",
        "                    Create Project",
        'title: "Delete PostgreSQL data",',
    ]) {
        assert.deepEqual(scanSource(UNLISTED, source), [], source);
    }
});

test("flags arbitrary and off-scale spacing", () => {
    const source = `<div className="p-[13px] md:gap-1.5 -mt-0.5 [&_li]:px-2.5 space-y-5 my-10 gap-x-[3px]" />`;
    assert.deepEqual(ruleIds(scanSource(UNLISTED, source)), [
        "arbitrary-spacing",
        "arbitrary-spacing",
        "off-scale-spacing",
        "off-scale-spacing",
        "off-scale-spacing",
        "off-scale-spacing",
        "off-scale-spacing",
    ]);
});

test("accepts the spacing scale, its named steps, and sizes and offsets off the scale", () => {
    const source = `<div className="p-1 gap-2 px-3 py-4 m-6 mt-8 space-y-12 px-page-gutter gap-section-gap w-[200px] h-2.5 size-5 top-0.5 gap-px item-5" />`;
    assert.deepEqual(scanSource(UNLISTED, source), []);
});

test("flags numeric z-index and accepts the named layers", () => {
    const source = `<div className="z-10 md:z-50 z-[45] -z-1" />`;
    assert.deepEqual(ruleIds(scanSource(UNLISTED, source)), Array(4).fill("numeric-z-index"));
    assert.deepEqual(scanSource(UNLISTED, `<div className="z-raised max-md:z-dialog z-tooltip" />`), []);
});

test("flags stock and arbitrary easing and accepts the named curves", () => {
    const source = `<div className="ease-in-out ease-out ease-in ease-[cubic-bezier(0,0,1,1)]" />`;
    assert.deepEqual(ruleIds(scanSource(UNLISTED, source)), Array(4).fill("stock-easing"));
    assert.deepEqual(scanSource(UNLISTED, `<div className="ease-standard ease-enter ease-exit ease-linear" />`), []);
});

test("flags the sm and xl breakpoints and accepts md, lg and desktop", () => {
    const source = `<div className="sm:flex max-sm:hidden xl:grid 2xl:block" />`;
    assert.deepEqual(ruleIds(scanSource(UNLISTED, source)), Array(4).fill("off-scale-breakpoint"));
    assert.deepEqual(scanSource(UNLISTED, `<div className="md:flex max-md:hidden lg:grid desktop:block" />`), []);
    // A size variant named sm or xl is an object key, not a breakpoint.
    assert.deepEqual(scanSource(UNLISTED, `const SIZES = { sm: "max-w-[420px]", xl: "max-w-[1000px]" };`), []);
});

test("flags dates and numbers formatted outside src/shared/format", () => {
    for (const source of [
        "const label = count.toLocaleString();",
        'const day = date.toLocaleDateString("en-US");',
        "const time = date.toLocaleTimeString();",
        'const format = new Intl.DateTimeFormat("en-US", { timeZone });',
    ]) {
        assert.deepEqual(ruleIds(scanSource(UNLISTED, source)), ["intl-outside-format"], source);
    }
    assert.deepEqual(scanSource("src/shared/format/date.ts", 'new Intl.DateTimeFormat("en-US");'), []);
    assert.deepEqual(scanSource(UNLISTED, 'const grouped = new Intl.NumberFormat("en-US");'), []);
});

test("flags hand-rolled focus rings and accepts the focus-ring utilities and the fields' outline", () => {
    const source = `<button className="focus-visible:ring-2 focus-visible:ring-offset-1 has-[:focus-visible]:ring-2 focus-visible:ring-inset" />`;
    assert.deepEqual(ruleIds(scanSource(UNLISTED, source)), Array(4).fill("hand-rolled-focus-ring"));
    const accepted = `<input className="focus-visible:focus-ring focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring" />`;
    assert.deepEqual(scanSource(UNLISTED, accepted), []);
});

test("wants the prefixed backdrop-filter line first, which the build keeps both of", () => {
    const sheet = "src/web/example.css";
    const reversed =
        ".menu {\n    backdrop-filter: var(--glass-blur);\n    -webkit-backdrop-filter: var(--glass-blur);\n}";
    assert.deepEqual(ruleIds(scanStylesheet(sheet, reversed)), ["backdrop-filter-order"]);
    const ordered =
        ".menu {\n    -webkit-backdrop-filter: var(--glass-blur);\n    backdrop-filter: var(--glass-blur);\n}";
    assert.deepEqual(scanStylesheet(sheet, ordered), []);
});

test("asks for the filled variant of an outline Tabler icon, except the design's linear glyphs", () => {
    const filled = (name) => ["IconTrash", "IconPlus", "IconCheck"].includes(name);
    const source =
        'import {\n    IconTrash as Trash,\n    IconCheck,\n    IconSparkle,\n    IconPlus,\n} from "@tabler/icons-react";';
    assert.deepEqual(
        scanIcons(UNLISTED, source, filled).map((violation) => violation.match),
        ["IconTrash", "IconPlus"],
    );
    assert.deepEqual(
        scanIcons(
            "src/web/components/custom/graph-controls.tsx",
            'import { IconPlus } from "@tabler/icons-react";',
            filled,
        ),
        [],
    );
    assert.deepEqual(scanIcons(UNLISTED, 'import { IconTrashFilled } from "@tabler/icons-react";', filled), []);
});
