import { readFile } from "node:fs/promises";
import path from "node:path";
import type { OutputOf } from "@/shared/api/client";
import { v1Contracts } from "@/shared/contracts/v1";
import type { FileStackSummary } from "@/shared/model/stack-api.model";
import { parseFastployFile } from "@/shared/utils/fastploy-file.utils";
import { AGENTS, detectedAgents, selectAgents } from "../agents";
import { type Api, api } from "../api";
import { type Command, flag, type Input, text } from "../command";
import { CLI_VERSION, type CliContext } from "../context";
import { CliError } from "../errors";
import {
    addToPath,
    binDir,
    installedCommand,
    type OldCopy,
    oldCopies,
    onPath,
    removeOldCopies,
    runsFromInstallDir,
} from "../install";
import { bundledSkillDir, installSkill, refreshSkill, SKILL_NAME, type Step, sameFiles, skillFiles } from "../skill";
import { installRelease, latestRelease, newerVersion, signedLatestRelease } from "../update";
import {
    DEFAULT_FILE,
    ENVIRONMENT_OPTION,
    environmentFlag,
    git,
    githubRepository,
    readLink,
    readText,
    repositoryRoot,
    targetEnvironment,
    wantedEnvironment,
} from "../workspace";
import { issueText } from "./file";

const place = (context: CliContext) => ({ home: context.home, env: context.env, platform: context.platform });

function stepsText(steps: Step[]) {
    return steps.map((step) => `  ${step.action.padEnd(9)} ${step.path}${step.target ? ` -> ${step.target}` : ""}`);
}

export const skillInstall: Command = {
    name: "skill install",
    changes: true,
    summary: "Install the Fastploy skill once and link it into every coding agent",
    options: {
        agent: { type: "string" },
        project: { type: "boolean" },
        instructions: { type: "boolean" },
        force: { type: "boolean" },
        "dry-run": { type: "boolean" },
    },
    help: {
        agent: `auto (the agents found), all, or IDs separated by commas: ${AGENTS.map(({ id }) => id).join(", ")}`,
        project: "Install into this repository, to commit it for everyone, instead of for you",
        instructions: "Also add one line about Fastploy to AGENTS.md and CLAUDE.md",
        force: "Replace another skill named fastploy",
        "dry-run": "Show what would change",
    },
    async run(context, input) {
        const root = flag(input, "project") ? repositoryRoot(context.cwd) : undefined;
        const agents = selectAgents(text(input, "agent") ?? "auto", place(context));
        const steps = await installSkill({
            agents,
            root,
            place: place(context),
            instructions: flag(input, "instructions"),
            force: flag(input, "force"),
            dryRun: flag(input, "dry-run"),
        });
        const heading = flag(input, "dry-run")
            ? "Would install:"
            : `Installed the ${SKILL_NAME} skill for ${agents.map(({ name }) => name).join(", ")}:`;
        return {
            data: { agents: agents.map(({ id }) => id), scope: root ? "project" : "user", steps },
            text: [heading, ...stepsText(steps), "Start a new agent session to load it."].join("\n"),
        };
    },
};

export const skillShow: Command = {
    name: "skill show",
    changes: false,
    summary: "Print the skill that ships with this CLI",
    async run() {
        const content = await readFile(path.join(bundledSkillDir(), "SKILL.md"), "utf8");
        return { data: { name: SKILL_NAME, version: CLI_VERSION, content }, text: content };
    },
};

const copyNames = (copies: OldCopy[]) => copies.map(({ version, dir }) => `${version} (${dir})`).join(", ");

type Tidied = {
    removed: OldCopy[];
    failed: OldCopy[];
    path: Awaited<ReturnType<typeof addToPath>>;
    skillRefreshed: boolean;
};

function tidiedText(context: CliContext, { removed, failed, path: onPathResult, skillRefreshed }: Tidied) {
    const bin = binDir(context);
    return [
        removed.length > 0 && `Removed older copies of the CLI: ${copyNames(removed)}.`,
        failed.length > 0 &&
            `Could not remove ${copyNames(failed)}: delete them, or run npm uninstall --global fastploy with that Node.js.`,
        "file" in onPathResult && `Added ${bin} to PATH in ${onPathResult.file}; open a new terminal to use it.`,
        !onPathResult.onPath && !("file" in onPathResult) && `Add ${bin} to PATH: ${onPathResult.line}`,
        !skillRefreshed && "Run fastploy skill refresh to update the skill.",
    ].filter((line): line is string => typeof line === "string");
}

function assertNotOlder(context: CliContext, version: string, moving: boolean) {
    if (newerVersion(version, CLI_VERSION) || (moving && !newerVersion(CLI_VERSION, version))) return;
    throw new CliError(
        `The signed release at ${context.origin} is ${version}, which is not newer than this CLI ${CLI_VERSION}; nothing was installed.`,
        "older_release",
    );
}

export const update: Command = {
    name: "update",
    changes: true,
    summary:
        "Install the latest verified CLI into its own directory, remove older copies from the global folders of Node.js, and refresh the skill",
    options: { check: { type: "boolean" } },
    help: { check: "Only say whether an update exists" },
    async run(context, input) {
        const offered = await latestRelease(context);
        const moving = !runsFromInstallDir(context, context.cliDir);
        // A copy in Node's global folder installs the CLI into its own directory even when it is current.
        const updated = !flag(input, "check") && (newerVersion(offered.version, CLI_VERSION) || moving);
        // Installing takes the version from the signed manifest too, so an old signed release can't pass for a new one.
        const release = updated ? await signedLatestRelease(context) : offered;
        const status = {
            current: CLI_VERSION,
            latest: release.version,
            updateAvailable: newerVersion(release.version, CLI_VERSION),
            origin: context.origin,
        };
        if (flag(input, "check")) {
            const copies = await oldCopies(context);
            return {
                data: { ...status, oldCopies: copies.map(({ dir, version }) => ({ dir, version })) },
                text: [
                    status.updateAvailable
                        ? `Fastploy CLI ${release.version} is available (this is ${CLI_VERSION}). Run fastploy update.`
                        : `Fastploy CLI ${CLI_VERSION} is up to date.`,
                    ...(copies.length ? [`fastploy update removes older copies: ${copyNames(copies)}.`] : []),
                ].join("\n"),
            };
        }
        if (updated) {
            assertNotOlder(context, release.version, moving);
            await installRelease(context, release);
        }
        const { removed, failed } = await removeOldCopies(context);
        const tidied: Tidied = {
            removed,
            failed,
            path: await addToPath(context),
            skillRefreshed: context.exec(installedCommand(context), ["skill", "refresh"]) === 0,
        };
        const heading = updated
            ? `Installed the Fastploy CLI ${release.version} in ${binDir(context)}. Your login and links are unchanged.`
            : `Fastploy CLI ${CLI_VERSION} is up to date.`;
        return {
            data: {
                ...status,
                updated,
                removed: removed.map(({ dir, version }) => ({ dir, version })),
                notRemoved: failed.map(({ dir, version }) => ({ dir, version })),
                onPath: tidied.path.onPath,
                skillRefreshed: tidied.skillRefreshed,
            },
            text: [heading, ...tidiedText(context, tidied)].join("\n"),
        };
    },
};

export const skillRefresh: Command = {
    name: "skill refresh",
    changes: true,
    summary: "Rewrite your installed copy of the skill with this version's",
    async run(context) {
        const steps = await refreshSkill([...AGENTS], place(context));
        return {
            data: { steps },
            text: steps.length ? ["Refreshed:", ...stepsText(steps)].join("\n") : "The installed skill is current.",
        };
    },
};

type Check = { name: string; status: "ok" | "warn" | "fail"; message: string; fix?: string };

async function versionCheck(context: CliContext): Promise<Check> {
    const latest = await latestRelease(context, 5000).catch(() => undefined);
    if (!latest) return { name: "cli", status: "warn", message: `CLI ${CLI_VERSION}; the latest release is unknown.` };
    if (newerVersion(latest.version, CLI_VERSION))
        return {
            name: "cli",
            status: "warn",
            message: `CLI ${CLI_VERSION}; ${latest.version} is available.`,
            fix: "fastploy update",
        };
    return { name: "cli", status: "ok", message: `CLI ${CLI_VERSION} is current.` };
}

/**
 * Older copies in Node's global folders would run instead in a terminal with another Node version. Development builds
 * run from the source and are not checked.
 */
export async function installCheck(context: CliContext): Promise<Check> {
    const name = "install";
    const fix = "fastploy update";
    if (!runsFromInstallDir(context, context.cliDir))
        return {
            name,
            status: "warn",
            message: `This CLI runs from ${context.cliDir}, a global folder of one Node.js version, so each Node.js version keeps its own copy.`,
            fix,
        };
    const copies = await oldCopies(context);
    if (copies.length)
        return {
            name,
            status: "warn",
            message: `Older copies of the CLI remain: ${copyNames(copies)}. A terminal with another Node.js version may run one.`,
            fix,
        };
    if (!onPath(context)) return { name, status: "warn", message: `${binDir(context)} is not on PATH.`, fix };
    return { name, status: "ok", message: `The CLI is installed in ${binDir(context)}, its only copy.` };
}

async function loginCheck(context: CliContext): Promise<Check> {
    try {
        const me = await api(context).call(v1Contracts.whoami);
        return { name: "login", status: "ok", message: `${me.email} in ${me.organization.name}, ${me.key.role} key.` };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
            name: "login",
            status: "fail",
            message,
            fix: context.env.FASTPLOY_TOKEN ? "Replace FASTPLOY_TOKEN" : "fastploy login",
        };
    }
}

/**
 * Fastploy builds what GitHub has, so a change that is not committed and pushed does not deploy: the most
 * common reason an agent's fix "did not work".
 */
function repositoryCheck(root: string): Check {
    const repository = githubRepository(root);
    if (!repository)
        return {
            name: "repository",
            status: "fail",
            message: "This checkout has no GitHub remote named origin; Fastploy deploys a fastploy.yaml from GitHub.",
            fix: "Create the repository on GitHub, add it as origin, and push; without a fastploy.yaml, only fastploy link",
        };
    const at = `${repository.owner}/${repository.name}`;
    const changed = git(root, ["status", "--porcelain"])?.split("\n").filter(Boolean).length ?? 0;
    const unpushed = git(root, ["rev-list", "--count", "@{upstream}..HEAD"]);
    if (unpushed === undefined)
        return {
            name: "repository",
            status: "warn",
            message: `${at}: this branch is not on GitHub yet.`,
            fix: "git push -u origin HEAD",
        };
    const count = (number: number, what: string) => `${number} ${what}${number === 1 ? "" : "s"}`;
    const pending = [
        changed && `${count(changed, "changed file")} not committed`,
        Number(unpushed) && `${count(Number(unpushed), "commit")} not pushed`,
    ];
    const waiting = pending.filter(Boolean).join(", ");
    return waiting
        ? {
              name: "repository",
              status: "warn",
              message: `${at}: ${waiting}; Fastploy deploys what GitHub has.`,
              fix: "Commit and push",
          }
        : { name: "repository", status: "ok", message: `${at}: everything is committed and pushed.` };
}

async function linkCheck(context: CliContext, root: string, loggedIn: boolean) {
    const link = await readLink(root);
    if (!link)
        return {
            check: {
                name: "link",
                status: "fail",
                message: "This folder is not linked.",
                fix: "fastploy link",
            } as Check,
        };
    if (!loggedIn)
        return { check: { name: "link", status: "warn", message: "Linked; log in to check the link." } as Check };
    try {
        const { stack, environment } = await targetEnvironment(context, api(context));
        if (!stack)
            return {
                folderOnly: true,
                check: {
                    name: "link",
                    status: "ok",
                    message: `Linked to ${environment.name}, which does not follow a fastploy.yaml.`,
                } as Check,
            };
        const { owner, name, branch, path: file } = stack.repository;
        const repository = githubRepository(root);
        const mismatch =
            repository && `${repository.owner}/${repository.name}`.toLowerCase() !== `${owner}/${name}`.toLowerCase();
        return {
            stack,
            check: {
                name: "link",
                status: mismatch ? "warn" : "ok",
                message: `${stack.environment.name} follows ${owner}/${name}@${branch}:${file}${stack.autoDeploy ? ", deploying on push" : ""}.`,
                ...(mismatch && { fix: "This checkout's origin is another repository; run fastploy link" }),
            } as Check,
        };
    } catch (error) {
        return {
            check: { name: "link", status: "fail", message: (error as Error).message, fix: "fastploy link" } as Check,
        };
    }
}

async function fileCheck(root: string, file: string): Promise<Check> {
    const content = await readText(path.join(root, file));
    if (content === undefined)
        return {
            name: "file",
            status: "fail",
            message: `${file} does not exist.`,
            fix: "Write it, or run fastploy init",
        };
    const { file: parsed, issues } = parseFastployFile(content);
    if (!parsed)
        return {
            name: "file",
            status: "fail",
            message: `${file} has ${issues.length} problems.`,
            fix: "fastploy validate",
        };
    return { name: "file", status: "ok", message: `${file} is valid: ${Object.keys(parsed.services).join(", ")}.` };
}

async function skillCheck(context: CliContext, root: string): Promise<Check> {
    const places = [
        { dir: path.join(root, ".agents", "skills", SKILL_NAME), fix: "fastploy skill install --project" },
        { dir: path.join(context.home, ".agents", "skills", SKILL_NAME), fix: "fastploy skill refresh" },
    ];
    const bundled = await skillFiles(bundledSkillDir());
    const installed = (
        await Promise.all(
            places.map(async (place) =>
                (await readText(path.join(place.dir, "SKILL.md"))) === undefined
                    ? []
                    : [{ ...place, current: await sameFiles(place.dir, bundled) }],
            ),
        )
    ).flat();
    const stale = installed.find(({ current }) => !current);
    if (stale)
        return {
            name: "skill",
            status: "warn",
            message: `The Fastploy skill in ${stale.dir} is not the one this CLI ships, so agents miss what changed.`,
            fix: stale.fix,
        };
    if (installed.length)
        return { name: "skill", status: "ok", message: "The Fastploy skill is installed and current." };
    const agents = detectedAgents(place(context)).length;
    return {
        name: "skill",
        status: "warn",
        message: `The Fastploy skill is not installed; ${agents} agents found.`,
        fix: "fastploy skill install",
    };
}

type PlanResult = OutputOf<typeof v1Contracts.planStack>;

/** Never passes a value through the agent. */
function secretsFix(plan: PlanResult, service: string, names: string[], environment: string) {
    return plan.secretSource === "vault"
        ? `zeeli-vault set ${names.join(" ")} in the linked Zeeli Vault environment`
        : `fastploy env request ${names.join(" ")} --service ${service}${environment}`;
}

/** Planning changes nothing. */
async function planChecks(client: Api, stack: FileStackSummary, environment: string): Promise<Check[]> {
    const plan = await client
        .call(v1Contracts.planStack, { params: { stackId: stack.id }, body: {} })
        .catch((error: Error) => error);
    if (plan instanceof CliError && plan.code === "forbidden")
        return [
            {
                name: "plan",
                status: "warn",
                message: `Skipped planning ${stack.environment.name}, which needs deploy access: ${plan.message}`,
                fix: "Log in again and allow deploying, or use a key that may deploy",
            },
        ];
    if (plan instanceof Error)
        return [
            { name: "plan", status: "fail", message: `Planning ${stack.environment.name} failed: ${plan.message}` },
        ];
    if (plan.status === "INVALID")
        return [
            {
                name: "plan",
                status: "fail",
                message: `${stack.repository.path} on ${stack.repository.branch} is invalid: ${plan.issues.map(issueText).join(" ")}`,
                fix: "Fix it with fastploy validate, then commit and push",
            },
        ];
    const checks: Check[] = [
        ...plan.services.flatMap(({ service, action, reason, warning }): Check[] => [
            ...(action === "blocked"
                ? [
                      {
                          name: "plan",
                          status: "fail" as const,
                          message: `${service}: ${reason}`,
                          fix: "Change fastploy.yaml back, or ask a person",
                      },
                  ]
                : []),
            ...(warning ? [{ name: "plan", status: "warn" as const, message: `${service}: ${warning}` }] : []),
        ]),
        ...plan.missingSecrets.map(
            ({ service, names }): Check => ({
                name: "secrets",
                status: "fail",
                message: `${service} has no value for ${names.join(", ")}.`,
                fix: secretsFix(plan, service, names, environment),
            }),
        ),
    ];
    return checks.length
        ? checks
        : [{ name: "plan", status: "ok", message: `Deploying ${stack.environment.name} needs nothing first.` }];
}

function deploymentCheck(stack: FileStackSummary, environment: string): Check {
    const latest = stack.latestDeployment;
    const name = "deployment";
    if (!latest)
        return {
            name,
            status: "warn",
            message: `${stack.environment.name} has not been deployed yet.`,
            fix: `fastploy deploy${environment}`,
        };
    const commit = latest.commitSha?.slice(0, 7) ?? latest.id;
    if (latest.status === "ERROR") {
        const failed = latest.services.find(({ status }) => status === "ERROR");
        return {
            name,
            status: "fail",
            message: `The latest deployment, of ${commit}, failed: ${failed?.errorMessage ?? latest.errorMessage ?? "no reason was recorded"}`,
            fix: failed ? `fastploy logs ${failed.name} --deployment${environment}` : `fastploy status${environment}`,
        };
    }
    if (latest.status !== "DEPLOYED")
        return {
            name,
            status: "warn",
            message: `${commit} is deploying: ${latest.status}.`,
            fix: `fastploy status --commit ${commit} --wait${environment}`,
        };
    return { name, status: "ok", message: `The latest deployment, of ${commit}, runs.` };
}

function addressChecks(stack: FileStackSummary): Check[] {
    const waiting = stack.services.flatMap(({ addresses }) => addresses.filter(({ status }) => status !== "ACTIVE"));
    if (!waiting.length) return [{ name: "addresses", status: "ok", message: "Every address is live." }];
    return waiting.map(
        ({ url, status, message }): Check =>
            status === "BLOCKED"
                ? {
                      name: "addresses",
                      status: "warn",
                      message: `${url}: ${message}`,
                      fix: `Allow TCP ${new URL(url).port} from anywhere in the hosting provider's firewall`,
                  }
                : {
                      name: "addresses",
                      status: "warn",
                      message: `${url} is not live yet${message ? `: ${message}` : "."}`,
                  },
    );
}

function alertFix(kind: string, service: string, environment: string) {
    if (kind === "CRON_JOB_FAILED") return `fastploy cron runs ${service}${environment}`;
    if (kind.startsWith("APP_") || kind === "REPLICA_OUT_OF_MEMORY") return `fastploy metrics ${service}${environment}`;
    if (kind === "DEPLOYMENT_FAILED" || kind === "IMAGE_PULL_FAILED")
        return `fastploy logs ${service} --deployment${environment}`;
    return `fastploy logs ${service}${environment}`;
}

function alertChecks(stack: FileStackSummary, environment: string): Check[] {
    const open = stack.services.flatMap(({ name, alerts }) => alerts.map((alert) => ({ name, ...alert })));
    if (!open.length) return [{ name: "alerts", status: "ok", message: "No service has an open Alert." }];
    return open.map(({ name, kind, detail }) => ({
        name: "alerts",
        status: "warn",
        message: `${name}: ${detail}`,
        fix: alertFix(kind, name, environment),
    }));
}

/** With --project or --environment another one than the linked. */
async function environmentChecks(context: CliContext, input: Input, linked?: FileStackSummary): Promise<Check[]> {
    const client = api(context);
    const wanted = wantedEnvironment(input);
    const another = wanted.project ?? wanted.environment;
    const found = another
        ? await targetEnvironment(context, client, wanted).catch((error: Error) => error)
        : { stack: linked, environment: undefined };
    if (found instanceof Error) return [{ name: "environment", status: "fail", message: found.message }];
    const { stack } = found;
    if (!stack && found.environment)
        return [
            {
                name: "environment",
                status: "ok",
                message: `${found.environment.name} does not follow a fastploy.yaml, or your group does not cover the whole Project.`,
            },
        ];
    if (!stack) return [];
    const environment = environmentFlag(wanted, stack);
    return [
        ...(await planChecks(client, stack, environment)),
        deploymentCheck(stack, environment),
        ...addressChecks(stack),
        ...alertChecks(stack, environment),
    ];
}

export const doctor: Command = {
    name: "doctor",
    changes: false,
    summary:
        "Check the CLI and where it is installed, login, repository, link, file and skill, then the linked Environment: what deploying would run into, its latest deployment, its addresses and its services' open Alerts; names the fix for each problem",
    ...ENVIRONMENT_OPTION,
    async run(context, input) {
        const root = repositoryRoot(context.cwd);
        const [cli, install, login] = await Promise.all([
            versionCheck(context),
            // A development build runs from the source, not from an installed copy.
            CLI_VERSION.includes("-") ? undefined : installCheck(context),
            loginCheck(context),
        ]);
        // --project names an Environment without the folder, so a folder that is not linked has nothing to check.
        const elsewhere = !!text(input, "project") && !(await readLink(root));
        const {
            check: link,
            stack,
            folderOnly,
        } = elsewhere ? { folderOnly: true } : await linkCheck(context, root, login.status === "ok");
        const checks = [
            cli,
            ...(install ? [install] : []),
            login,
            // Nothing deploys from a folder linked without a file.
            ...(folderOnly ? [] : [repositoryCheck(root)]),
            ...(link ? [link] : []),
            ...(folderOnly ? [] : [await fileCheck(root, stack?.repository.path ?? DEFAULT_FILE)]),
            await skillCheck(context, root),
            ...(login.status === "ok" ? await environmentChecks(context, input, stack) : []),
        ];
        const failed = checks.some(({ status }) => status === "fail");
        const mark = { ok: "ok  ", warn: "warn", fail: "FAIL" };
        return {
            data: { ok: !failed, checks },
            text: checks
                .map(
                    (check) => `${mark[check.status]}  ${check.message}${check.fix ? `\n      Fix: ${check.fix}` : ""}`,
                )
                .join("\n"),
            exitCode: failed ? 1 : 0,
        };
    },
};
