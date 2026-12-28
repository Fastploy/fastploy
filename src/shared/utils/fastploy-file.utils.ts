import { LineCounter, type Node, parseDocument } from "yaml";
import * as z from "zod";
import {
    CREDENTIAL_NAME_SUFFIXES,
    type FastployFile,
    type FastployService,
    type FastployServiceOverride,
    fastployFileZodModel,
} from "../model/fastploy-file.model";

/** fastploy.yaml files larger than this are refused before parsing. */
export const MAX_FASTPLOY_FILE_BYTES = 256 * 1024;

/** A problem in fastploy.yaml, with where it is when the file says so. */
export type FastployFileIssue = { message: string; path: string; line?: number; column?: number };
type ParsedFastployFile = { file?: FastployFile; issues: FastployFileIssue[] };

/** Formats of credentials that must never be a literal in env; they belong under secrets. */
const credentialPatterns = [
    /^sk_(live|test)_/,
    /^rk_live_/,
    /^(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/,
    /^github_pat_/,
    /^glpat-/,
    /^AKIA[0-9A-Z]{16}$/,
    /^xox[abopr]-/,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    // A URL that carries a password, such as postgres://user:password@host/db.
    /^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i,
];
const credentialNames = new RegExp(`(${CREDENTIAL_NAME_SUFFIXES.join("|")})$`, "i");

/** Whether a literal value under this name is a credential, which belongs under secrets instead of env. */
export const isCredentialLiteral = (key: string, value: string) =>
    credentialPatterns.some((pattern) => pattern.test(value)) ||
    (credentialNames.test(key) && value !== "" && !value.includes("${{"));

/**
 * Reads fastploy.yaml strictly: unique keys, no merge keys, no custom tags, bounded aliases, only known keys,
 * and no literal that looks like a credential. Either the file or its issues comes back, never both.
 */
export function parseFastployFile(text: string): ParsedFastployFile {
    if (new TextEncoder().encode(text).length > MAX_FASTPLOY_FILE_BYTES)
        return { issues: [{ message: "fastploy.yaml must be smaller than 256 KB.", path: "" }] };
    const lineCounter = new LineCounter();
    const document = parseDocument(text, { lineCounter, uniqueKeys: true, merge: false, prettyErrors: false });
    const yamlIssues = [...document.errors, ...document.warnings].map((error) => {
        const position = lineCounter.linePos(error.pos[0]);
        return { message: error.message.split("\n")[0], path: "", line: position.line, column: position.col };
    });
    if (yamlIssues.length > 0) return { issues: yamlIssues };
    let value: unknown;
    try {
        value = document.toJS({ maxAliasCount: 50 });
    } catch {
        return { issues: [{ message: "Aliases in fastploy.yaml expand too far.", path: "" }] };
    }
    const locate = (path: PropertyKey[], message: string): FastployFileIssue => {
        const node = nearestNode(document, path);
        const position = node?.range ? lineCounter.linePos(node.range[0]) : undefined;
        return { message, path: formatPath(path), line: position?.line, column: position?.col };
    };
    const parsed = fastployFileZodModel.safeParse(value);
    if (!parsed.success) return { issues: parsed.error.issues.map((issue) => locate(issue.path, describe(issue))) };
    const credentials = credentialLiterals(parsed.data).map((path) =>
        locate(
            path,
            `${String(path.at(-1))} looks like a credential. List it under secrets and set its value with fastploy env request.`,
        ),
    );
    return credentials.length > 0 ? { issues: credentials } : { file: parsed.data, issues: [] };
}

/** The JSON Schema editors and agents validate fastploy.yaml with, generated from the same model. */
export function fastployFileJsonSchema(id: string) {
    return {
        ...z.toJSONSchema(fastployFileZodModel, { io: "input", unrepresentable: "any" }),
        $id: id,
        title: "fastploy.yaml",
        description: "Services, databases, domains, Volumes, cron jobs and backups of an application on Fastploy.",
    };
}

/**
 * The file's services as one Environment runs them, with that Environment's overrides applied. An Environment
 * Preview runs them without hostnames on the Organization's domains, which belong to the Environment it
 * previews, so its services get generated domains; without public ports, which that Environment holds on the
 * same Compute; without backups, since its databases are temporary; and behind Team login, since a pull request's code
 * is not reviewed yet.
 */
export function servicesForEnvironment(
    file: FastployFile,
    environment: { slug: string; type: string },
): Record<string, FastployService> {
    const overrides = file.environments?.[environment.slug]?.services ?? {};
    return Object.fromEntries(
        Object.entries(file.services).map(([name, service]) => {
            const merged = withOverride(service, overrides[name]);
            if (environment.type !== "PREVIEW") return [name, merged];
            const { domains: _routes, expose: _expose, backup: _backup, ...preview } = merged;
            return [name, preview.database === undefined ? { ...preview, protection: "team" as const } : preview];
        }),
    );
}

function withOverride(service: FastployService, override?: FastployServiceOverride): FastployService {
    if (!override) return service;
    const merged: FastployService = { ...service, ...override };
    if (service.env || override.env) merged.env = { ...service.env, ...override.env };
    if (override.autoscale) delete merged.replicas;
    if (override.replicas) delete merged.autoscale;
    return merged;
}

function credentialLiterals(file: FastployFile): PropertyKey[][] {
    const scopes: [PropertyKey[], Record<string, string> | undefined][] = [
        ...Object.entries(file.services).map(([name, service]): [PropertyKey[], Record<string, string> | undefined] => [
            ["services", name, "env"],
            service.env,
        ]),
        ...Object.entries(file.environments ?? {}).flatMap(([slug, environment]) =>
            Object.entries(environment.services).map(
                ([name, service]): [PropertyKey[], Record<string, string> | undefined] => [
                    ["environments", slug, "services", name, "env"],
                    service.env,
                ],
            ),
        ),
    ];
    return scopes.flatMap(([path, env]) =>
        Object.entries(env ?? {})
            .filter(([key, value]) => isCredentialLiteral(key, value))
            .map(([key]) => [...path, key]),
    );
}

/** The node at `path`, or the closest ancestor the file has, such as the map with an unknown key. */
function nearestNode(document: ReturnType<typeof parseDocument>, path: PropertyKey[]): Node | undefined {
    for (let length = path.length; length >= 0; length--) {
        const node = document.getIn(path.slice(0, length), true);
        if (node && typeof node === "object" && "range" in node) return node as Node;
    }
    return undefined;
}

function describe(issue: z.core.$ZodIssue) {
    if (issue.code === "unrecognized_keys")
        return `Unknown key${issue.keys.length > 1 ? "s" : ""}: ${issue.keys.join(", ")}.`;
    return issue.message;
}

function formatPath(path: PropertyKey[]) {
    return path.reduce<string>(
        (text, key) => (typeof key === "number" ? `${text}[${key}]` : text ? `${text}.${String(key)}` : String(key)),
        "",
    );
}
