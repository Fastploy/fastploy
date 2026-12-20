/**
 * No Kubernetes words in the product: users never read Kubernetes, k3s, Longhorn, Traefik, pod, node (for a machine),
 * namespace, NodePort, manifest or CronJob in the dashboard, the REST API v1 schema, the CLI's output,
 * `/schema/v1.json`, the agent skill or `public/docs`, outside the operator console and "Technical details".
 *
 * What it reads, by kind of file:
 * - TypeScript under the dashboard, the CLI and `src/shared`: the text users can see, parsed with Vite's parser:
 *   string literals, template literal text and JSX text. Comments, identifiers and import paths are code, not copy.
 *   In the CLI and the contracts it also reads object keys, which become `--json` and response fields. The operator
 *   console (`src/web/pages/operator`) and anything inside a `<TechnicalDetails>` element, or a `<details>` whose
 *   summary says "Technical details", may name the runtime.
 * - Markdown (`public/docs`, the agent skill): every line, but a `<details>` block whose summary says
 *   "Technical details".
 * - The REST API v1 document and the fastploy.yaml JSON Schema: every line, keys included.
 *
 * The word rule. Kubernetes, k8s, k3s, Longhorn and Traefik are refused anywhere, in any case, even inside a longer
 * word; NodePort also as "node port"; CronJob only as that exact word, so the product's "Cron job" and the `cronJobs`
 * key stay allowed. pod, namespace and manifest, singular or plural, are refused as whole words once the text is cut at
 * anything but a letter or digit and at camelCase humps (`podName` and `/pod-terminal` name a pod). "node" names a
 * machine only as a word of its own: not joined to another by a letter, digit, `_`, `-`, `/`, `@`, or a `.` or `:`
 * that a letter follows. So `Node.js`, `nodejs`, `node_modules`, `node:22`, `node:fs`, `setup-node`, `NODE_ENV` and
 * the dashboard's `appNode` are allowed. It is also allowed where it names the JavaScript runtime or a part of a tree:
 * "Node 26", "Node v26", the command `node script.js`, a string that is only "node" (a program or path name), and
 * "DOM node", "tree node", "graph node" or "canvas node". In fields (object keys of the CLI and the contracts, and
 * every line of the API document and the JSON Schema) a camelCase hump also cuts a word, so `nodeName` names a node.
 *
 * The engine rule: Servers run Fastploy's own runtime, so no file the repository tracks names Kubernetes or
 * the tools that ran on it, in code, comments, tests, configuration or docs, but the history: the changelog, the ADRs,
 * the archive, the drills' results, the migrations, and this guard's own word lists. The docs still to rewrite are
 * listed until each is clean; one that no longer names an engine must leave the list, so it only shrinks.
 */
import { execFileSync } from "node:child_process";
import { globSync, lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseSync } from "vite";

const ROOT = path.resolve(import.meta.dirname, "..");

/** Refused anywhere in the text, in any case, even inside a longer word. */
const ANYWHERE = [
    ["Kubernetes", /kubernetes|k8s/i],
    ["k3s", /k3s/i],
    ["Longhorn", /longhorn/i],
    ["Traefik", /traefik/i],
    ["NodePort", /node[\s_-]?ports?/i],
    ["CronJob", /\bCronJobs?\b/],
];
/** Refused as a whole word, in any case, singular or plural, after cutting at punctuation and camelCase humps. */
const WORDS = new Map([
    ["pod", "pod"],
    ["pods", "pod"],
    ["namespace", "namespace"],
    ["namespaces", "namespace"],
    ["manifest", "manifest"],
    ["manifests", "manifest"],
]);
/** "node" as a word of its own: nothing but spaces and sentence punctuation joins it to the text around it. */
const NODE = /(?<![\w./:@-])nodes?(?![\w/@-]|[.:]\w)/i;
/** "node" that is not a machine: the JavaScript runtime and its command, a program name, and parts of a tree. */
const NOT_A_MACHINE =
    /\bnode\s+v?\d|\bnode\s+[\w./-]+\.[cm]?[jt]s\b|\b(dom|tree|graph|canvas)\s+nodes?\b|^\s*node\s*$/gi;

const camelCaseWords = (text) => text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");

/**
 * The banned terms one piece of copy names, each once. `fields` reads it as field names, where a camelCase hump
 * also starts a word.
 */
export function bannedTerms(text, { fields = false } = {}) {
    const found = new Set();
    let rest = fields ? camelCaseWords(text) : text;
    for (const [term, pattern] of ANYWHERE) {
        if (!pattern.test(rest)) continue;
        found.add(term);
        rest = rest.replace(new RegExp(pattern.source, `${pattern.flags}g`), " ");
    }
    for (const word of camelCaseWords(rest).split(/[^A-Za-z0-9]+/)) {
        const term = WORDS.get(word.toLowerCase());
        if (term) found.add(term);
    }
    if (NODE.test(rest.replace(NOT_A_MACHINE, " "))) found.add("node");
    return [...found];
}

const lineOf = (source, offset) => source.slice(0, offset).split("\n").length;

/** Every line of a text file, keys and values alike. */
export function scanLines(file, source) {
    return source.split("\n").flatMap((line, index) => findings(file, index + 1, line, true));
}

function findings(file, line, text, fields = false) {
    return bannedTerms(text, { fields }).map((term) => ({ file, line, term, text: text.trim().slice(0, 160) }));
}

const TECHNICAL_DETAILS = /<summary>\s*Technical details\s*<\/summary>/i;

/** Markdown, without the `<details>` blocks whose summary says "Technical details". */
function scanMarkdown(file, source) {
    const lines = source.split("\n");
    const kept = [];
    let technical = false;
    for (const [index, line] of lines.entries()) {
        if (/<details\b/i.test(line)) technical = TECHNICAL_DETAILS.test(lines.slice(index, index + 3).join("\n"));
        if (!technical) kept.push(...findings(file, index + 1, line));
        if (/<\/details>/i.test(line)) technical = false;
    }
    return kept;
}

/** A module path, not copy. */
const MODULE_SOURCE = new Set([
    "ImportDeclaration",
    "ExportNamedDeclaration",
    "ExportAllDeclaration",
    "ImportExpression",
]);

function jsxName(element) {
    const name = element.openingElement?.name;
    return name?.type === "JSXIdentifier" ? name.name : undefined;
}

function jsxText(node) {
    if (node.type === "JSXText") return node.value;
    return (node.children ?? []).map(jsxText).join("");
}

/** A `<TechnicalDetails>` element, or a `<details>` whose `<summary>` says "Technical details". */
function isTechnicalDetails(node) {
    if (node.type !== "JSXElement") return false;
    const name = jsxName(node);
    if (name === "TechnicalDetails") return true;
    return (
        name === "details" &&
        node.children.some((child) => jsxName(child) === "summary" && /technical details/i.test(jsxText(child)))
    );
}

/** Object keys become `--json` fields in the CLI and response fields in the REST API's contracts. */
const READS_KEYS = /^src\/(cli|shared\/contracts\/v1)\//;

/** The text of each kind of AST node that shows it to users, by node type. */
const TEXT_OF = {
    Literal: (node) => (typeof node.value === "string" ? node.value : undefined),
    TemplateElement: (node) => node.value.cooked ?? node.value.raw,
    JSXText: (node) => node.value,
};
const keyOf = (node) => (!node.computed && node.key.type === "Identifier" ? node.key : undefined);

/** What one AST node shows users: `[offset, text, fields]`, or nothing. */
function pieceOf(node, keys) {
    const text = TEXT_OF[node.type]?.(node);
    if (text !== undefined) return [node.start, text, false];
    const key = keys && node.type === "Property" ? keyOf(node) : undefined;
    return key && [key.start, key.name, true];
}

/** The children of a node that may hold copy: not a module path, and not a type's property by name (`Model["nodes"]`). */
function childrenOf(node) {
    return Object.entries(node).flatMap(([key, child]) => {
        if (key === "type" || !child || typeof child !== "object") return [];
        if (key === "source" && MODULE_SOURCE.has(node.type)) return [];
        if (key === "indexType" && node.type === "TSIndexedAccessType") return [];
        return Array.isArray(child) ? child : [child];
    });
}

/** The text users can see in a TypeScript file: string literals, template text, JSX text, and keys where they show. */
function copyOf(file, source) {
    const { program, errors } = parseSync(file, source, { lang: file.endsWith(".tsx") ? "tsx" : "ts" });
    if (errors.length) throw new Error(`${file} does not parse: ${errors[0].message}`);
    const keys = READS_KEYS.test(file);
    const pieces = [];
    const pending = [program];
    while (pending.length) {
        const node = pending.pop();
        if (typeof node?.type !== "string" || isTechnicalDetails(node)) continue;
        const piece = pieceOf(node, keys);
        if (piece) pieces.push(piece);
        pending.push(...childrenOf(node));
    }
    return pieces.sort(([a], [b]) => a - b);
}

/** The findings of one file, by its kind. */
export function scanFile(file, source) {
    if (file.endsWith(".md")) return scanMarkdown(file, source);
    if (/\.tsx?$/.test(file)) {
        return copyOf(file, source).flatMap(([offset, text, fields]) =>
            findings(file, lineOf(source, offset), text, fields),
        );
    }
    return scanLines(file, source);
}

/** The product's copy: what the invariant covers, without tests and the operator console. */
export const SCANNED = [
    "src/web/**/*.{ts,tsx}",
    "src/cli/**/*.{ts,md,yaml}",
    "src/shared/**/*.ts",
    "src/api/v1/openapi.yaml",
    "public/docs/**/*.md",
];
export const NOT_SCANNED = [
    "**/*.spec.{ts,tsx}",
    "**/*.fixture.ts",
    "**/__tests__/**",
    // The operator console, and the models and contracts only it reads.
    "src/web/pages/operator/**",
    "src/shared/contracts/app/operator*.ts",
    "src/shared/model/operator-*.ts",
    "src/shared/model/platform-task.model.ts",
];

/** The findings in the product's files. */
export function scanRepository() {
    const files = globSync(SCANNED, { cwd: ROOT, exclude: NOT_SCANNED }).sort();
    return files.flatMap((file) => scanFile(file, readFileSync(path.join(ROOT, file), "utf8")));
}

/** Kubernetes, its distributions and kubeconfig, and the tools Fastploy ran on it, in any case. */
const ENGINE_NAMES =
    /k3s|k8s|kubernetes|kubectl|kubelet|kubeconfig|kube-config|longhorn|traefik|cert-manager|netmaker|netclient|cloudnativepg|\bcsi\b/i;

/** What may keep the names: history, and this guard's own word lists and fixtures. */
const HISTORY = [
    "CHANGELOG.md",
    "docs/adr/",
    "docs/archive/",
    "docs/drills/results/",
    "prisma/migrations/",
    "tools/no-engine-words.mjs",
    "tools/no-engine-words.test.mjs",
];

/** The docs still to rewrite. Remove a file once it names no engine. */
const DOCS_TO_CLEAN = ["CONTEXT.md"];

/** The files git tracks, as they are on disk: binary files, links and files deleted from the work tree are left out. */
function trackedTextFiles() {
    const files = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 << 20 });
    return files
        .split("\0")
        .filter((file) => file && lstatSync(path.join(ROOT, file), { throwIfNoEntry: false })?.isFile())
        .map((file) => [file, readFileSync(path.join(ROOT, file))])
        .filter(([, bytes]) => !bytes.subarray(0, 8000).includes(0))
        .map(([file, bytes]) => [file, bytes.toString("utf8")]);
}

/** The lines of `source` that name an engine. */
export function engineLines(file, source) {
    return source
        .split("\n")
        .flatMap((text, index) =>
            ENGINE_NAMES.test(text) ? [{ file, line: index + 1, text: text.trim().slice(0, 160) }] : [],
        );
}

/** The tracked files that name an engine, by whether the rule allows them for now. */
export function engineFindings() {
    // go.sum holds only checksums beside module paths that go.mod names too, and a base64 checksum can spell `k8s`.
    const kept = (file) =>
        path.basename(file) === "go.sum" ||
        HISTORY.some((prefix) => file === prefix || (prefix.endsWith("/") && file.startsWith(prefix)));
    const named = trackedTextFiles()
        .filter(([file]) => !kept(file))
        .map(([file, source]) => engineLines(file, source));
    const files = new Set(named.flatMap((lines) => lines.map(({ file }) => file)));
    return {
        refused: named.flat().filter(({ file }) => !DOCS_TO_CLEAN.includes(file)),
        cleanDocs: DOCS_TO_CLEAN.filter((file) => !files.has(file)),
    };
}
