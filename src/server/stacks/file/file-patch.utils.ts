import { isDeepStrictEqual } from "node:util";
import { isMap, isScalar, parseDocument } from "yaml";
import type { FastployService } from "@/shared/model/fastploy-file.model";
import type { FileOverride } from "@/shared/model/file-stack.model";
import { isCredentialLiteral } from "@/shared/utils/fastploy-file.utils";
import { fileKeysOf } from "../../apps/app-source-ownership.service";

/** `secret` marks a variable leaving env for the service's secrets: its value stays in Fastploy. */
export type FilePatch = { service: string; key: string; path: string[]; value?: unknown; secret?: boolean };

const ENVIRONMENT_KEYS = new Set([
    "domains",
    "expose",
    "public",
    "protection",
    "traffic",
    "replicas",
    "autoscale",
    "resources",
    "env",
    "backup",
]);

type PatchTarget = { service: string; slug: string; shared: boolean };

/** So the round trip keeps each line where it was. */
const FORMAT = { lineWidth: 0 } as const;

/** Only the lines a patch changes are written again, so comments and formatting survive. */
export function patchFile(text: string, patches: FilePatch[]): string {
    return patches.reduce(applyPatch, text);
}

function applyPatch(text: string, { path, value }: FilePatch): string {
    const document = parseDocument(text);
    const before = document.toString(FORMAT);
    if (value === undefined) {
        document.deleteIn(path);
        pruneEmpty(document, path);
    } else {
        const node = document.getIn(path, true);
        if (isScalar(node) && (value === null || typeof value !== "object")) node.value = value;
        else document.setIn(path, document.createNode(value));
    }
    const after = document.toString(FORMAT);
    const spliced = splice(text.split("\n"), before.split("\n"), after.split("\n"));
    // Otherwise the whole round trip.
    return spliced !== undefined && isDeepStrictEqual(parseDocument(spliced).toJS(), document.toJS()) ? spliced : after;
}

function splice(source: string[], before: string[], after: string[]) {
    if (source.length !== before.length) return undefined;
    let start = 0;
    while (start < before.length && start < after.length && before[start] === after[start]) start++;
    let end = 0;
    const same = () => before[before.length - 1 - end] === after[after.length - 1 - end];
    while (end < before.length - start && end < after.length - start && same()) end++;
    return [
        ...source.slice(0, start),
        ...after.slice(start, after.length - end),
        ...source.slice(source.length - end),
    ].join("\n");
}

function pruneEmpty(document: ReturnType<typeof parseDocument>, path: string[]) {
    // The service's own map stays, even empty; an Environment's map for it may go.
    const floor = path[0] === "environments" ? 4 : 3;
    for (let length = path.length - 1; length >= floor; length--) {
        const parent = document.getIn(path.slice(0, length), true);
        if (!isMap(parent) || parent.items.length) return;
        document.deleteIn(path.slice(0, length));
    }
}

/**
 * A key an Environment can set goes to that Environment's section when the file already sets it there, or when other
 * Environments follow the file.
 */
export function writePatches(
    text: string,
    target: PatchTarget,
    fields: string[],
    exported: FastployService,
    variables: Record<string, string>,
): FilePatch[] {
    const document = parseDocument(text);
    const where = (key: string, below: string[] = []) =>
        ENVIRONMENT_KEYS.has(key) && (target.shared || document.hasIn([...scopedRoot(target), key, ...below]))
            ? scopedRoot(target)
            : ["services", target.service];
    const keys = uniqueKeys(fields);
    const patches = keys
        .filter((key) => !key.startsWith("extensions.") && !key.startsWith("env."))
        .map(
            (key): FilePatch => ({
                service: target.service,
                key,
                path: [...where(key), ...key.split(".")],
                value: exportedValue(exported, key),
            }),
        )
        // Removing what the file does not have changes nothing, and reads as noise in the pull request.
        .filter(({ path, value }) => value !== undefined || document.hasIn(path));
    const names = keys.filter((key) => key.startsWith("env.")).map((key) => key.slice("env.".length));
    return [
        ...patches,
        ...variablePatches(document, target, names, variables, (name) => [...where("env", [name]), "env", name]),
        ...extensionPatches(document, target.service, keys),
    ];
}

const scopedRoot = ({ slug, service }: PatchTarget) => ["environments", slug, "services", service];

/**
 * A secret never enters the file or the pull request: its name moves from env to the service's secrets, and the value
 * stays in Fastploy.
 */
function variablePatches(
    document: ReturnType<typeof parseDocument>,
    target: PatchTarget,
    names: string[],
    variables: Record<string, string>,
    envPath: (name: string) => string[],
): FilePatch[] {
    const { service } = target;
    const secretsPath = ["services", service, "secrets"];
    const listed = (document.getIn(secretsPath) as { toJSON(): string[] } | undefined)?.toJSON() ?? [];
    const listedSecret = new Set(listed);
    // A name the file already keeps secret stays so until its value becomes a reference.
    const secret = (name: string) => {
        const value = variables[name];
        if (value === undefined || value.includes("${{")) return false;
        return listedSecret.has(name) || isCredentialLiteral(name, value);
    };
    const envPatches = names.flatMap((name): FilePatch[] => {
        const value = variables[name];
        if (value !== undefined && !secret(name)) return [{ service, key: name, path: envPath(name), value }];
        return [["services", service], scopedRoot(target)]
            .map((root) => [...root, "env", name])
            .filter((path) => document.hasIn(path))
            .map((path) => ({ service, key: name, path, ...(secret(name) && { secret: true }) }));
    });
    const named = new Set(names);
    const known = new Set(listed);
    const kept = listed.filter((name) => !named.has(name) || secret(name));
    const added = names.filter((name) => secret(name) && !known.has(name));
    if (kept.length === listed.length && !added.length) return envPatches;
    const secrets = [...kept, ...added];
    return [...envPatches, { service, key: "secrets", path: secretsPath, value: secrets.length ? secrets : undefined }];
}

export function removePatches(text: string, target: PatchTarget, fields: string[]): FilePatch[] {
    const document = parseDocument(text);
    const keys = uniqueKeys(fields);
    const roots = [
        ["services", target.service],
        ["environments", target.slug, "services", target.service],
    ];
    const removals = keys
        .filter((key) => !key.startsWith("extensions."))
        .flatMap((key) => {
            const below = key.split(".");
            return roots
                .filter((root) => document.hasIn([...root, ...below]))
                .map((root) => ({
                    service: target.service,
                    key: key.replace(/^env\./, ""),
                    path: [...root, ...below],
                }));
        });
    return [...removals, ...extensionPatches(document, target.service, keys)];
}

function uniqueKeys(fields: string[]) {
    return [...new Set(fields.flatMap(fileKeysOf))];
}

const shownValue = (value: unknown) => {
    if (value === undefined) return "not set";
    return typeof value === "object" ? JSON.stringify(value) : String(value);
};

/** Variables and extensions show no values: a variable may be a secret. */
export function overrideValues(
    fields: string[],
    dashboard: FastployService | undefined,
    file: FastployService | undefined,
): FileOverride[] {
    const value = (key: string, service?: FastployService) =>
        service ? shownValue(exportedValue(service, key)) : undefined;
    return (
        uniqueKeys(fields)
            .map((key) =>
                key.startsWith("env.") || key.startsWith("extensions.")
                    ? { key }
                    : { key, dashboard: value(key, dashboard), file: value(key, file) },
            )
            // A field held by several keys, such as replicas with autoscale, differs in only some of them.
            .filter(({ dashboard: here, file: there }) => here === undefined || here !== there)
    );
}

function exportedValue(exported: FastployService, key: string): unknown {
    if (key === "replicas" && !exported.autoscale) return exported.replicas ?? 1;
    if (key === "protection") return exported.protection ?? "none";
    // No public ports is a list too: removing the key would hand them back to the dashboard.
    if (key === "expose") return exported.expose ?? [];
    return key
        .split(".")
        .reduce<unknown>((value, part) => (value as Record<string, unknown> | undefined)?.[part], exported);
}

/** Removing an extension in the dashboard is the only change this takes. */
function extensionPatches(document: ReturnType<typeof parseDocument>, service: string, keys: string[]): FilePatch[] {
    const removed = new Set(
        keys.filter((key) => key.startsWith("extensions.")).map((key) => key.slice("extensions.".length)),
    );
    const path = ["services", service, "extensions"];
    if (!removed.size || !document.hasIn(path)) return [];
    const listed = (document.getIn(path) as { toJSON(): string[] } | undefined)?.toJSON() ?? [];
    const kept = listed.filter((name) => !removed.has(name));
    return [{ service, key: "extensions", path, value: kept.length ? kept : undefined }];
}

const listed = (items: string[]) =>
    items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : (items[0] ?? "");

const titleValue = (value: unknown) =>
    value !== null && typeof value !== "object" && String(value).length <= 40 ? String(value) : undefined;

export function proposalTitle(patches: FilePatch[]): string {
    const services = [...new Set(patches.map(({ service }) => service))];
    if (services.length !== 1) return `Update ${listed(services)} in fastploy.yaml`;
    const [only] = patches;
    const named = titleValue(only?.value);
    if (patches.length === 1 && only.value === undefined)
        return `Remove ${only.service}'s ${only.key} from fastploy.yaml`;
    if (patches.length === 1 && named !== undefined)
        return `Set ${only.service}'s ${only.key} to ${named} in fastploy.yaml`;
    return `Update ${services[0]}'s ${listed([...new Set(patches.map(({ key }) => key))])} in fastploy.yaml`;
}

/** A secret's value is never named. */
export function patchLines(patches: FilePatch[]): string[] {
    return patches.map(({ key, path, value, secret }) => {
        if (secret) return `${key} moved to secrets; its value stays in Fastploy`;
        return value === undefined ? `remove ${path.join(".")}` : `set ${path.join(".")} to ${JSON.stringify(value)}`;
    });
}
