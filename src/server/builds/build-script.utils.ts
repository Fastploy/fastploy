import path from "node:path";
import * as z from "zod";
import type { AppBuildMethod } from "@/shared/model/app-source-info.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { registryImage } from "../utils/registry-credentials.utils";
import { shellQuote as quote } from "../utils/shell-quote.utils";
import {
    BUILD_METADATA_FILE,
    BUILD_SOURCE_PATH,
    BUILD_VARIABLES_MOUNT_PATH,
    BUILD_WORKSPACE_MOUNT_PATH,
    buildSourceSubPath,
    dockerfileFolders,
    RAILPACK_PLAN_PATH,
} from "./build-workspace.constants";

/**
 * How often `buildctl-daemonless.sh` asks the BuildKit daemon it started whether it accepts connections, each try
 * 20 ms later than the one before: about two minutes. The build goes on at the first answer. The script's own
 * 10 tries give up after about two seconds, which a busy Server needs just to start the daemon, and the build
 * failed with "could not connect to unix:///run/user/1000/buildkit/buildkitd.sock after 10 trials".
 */
const BUILDKITD_START_TRIES = 104;

const railpackVersion = "0.43.0";
// The mise release this Railpack version names its builder and runtime images after (core/mise/version.txt).
const railpackMiseVersion = "2026.10.14";
export const RAILPACK_FRONTEND_IMAGE = `ghcr.io/railwayapp/railpack-frontend:v${railpackVersion}@sha256:355ef61fae6f2551103cd8b10c710cb07167dd353d561f15c69b8d7ac1c676cc`;
const RAILPACK_BUILDER_IMAGE = `ghcr.io/railwayapp/railpack-builder:mise-${railpackMiseVersion}@sha256:03df9e9aa1e786c2e0dd12c5409acad3bbd5a0fa8a75c1117c7ddab5c0c3fde4`;
const RAILPACK_RUNTIME_IMAGE = `ghcr.io/railwayapp/railpack-runtime:mise-${railpackMiseVersion}@sha256:02820533713338569ae4d4f0df986c3e7cc6e93457fd06fbb0d2cfa86fba9cdb`;
const RAILPACK_RELEASE_BASE_URL = `https://github.com/railwayapp/railpack/releases/download/v${railpackVersion}`;
const railpackBinary = `${BUILD_WORKSPACE_MOUNT_PATH}/bin/railpack`;
const railpackPlanFile = `${RAILPACK_PLAN_PATH}/railpack-plan.json`;
const railpackSecretsPath = `${RAILPACK_PLAN_PATH}/secrets`;
const railpackInfoFile = `${RAILPACK_PLAN_PATH}/railpack-info.json`;
/** Railpack decides a static site's output directory while preparing, so its secret is always ready. */
const SPA_OUTPUT_SETTING = "RAILPACK_SPA_OUTPUT_DIR";

export type BuildScriptApp = {
    id: string;
    rootDirectory?: string | null;
    dockerfilePath?: string | null;
    dockerBuildContext?: string | null;
    dockerBuildTarget?: string | null;
    dockerBuildArgs?: string | null;
    entrypoint?: string | null;
    startCommand?: string | null;
};

type BuildScriptContext = {
    app: BuildScriptApp;
    method: AppBuildMethod;
    /** Tags its image in the App's repository. */
    buildName: string;
    /** On wg0; the build pushes its image and cache there. */
    registryHost: string;
    fingerprint: string;
    /** One BuildKit secret each. */
    variableNames: string[];
};

/**
 * A link, or a folder behind one, resolves to where it leads: within the clone it works, and out of it BuildKit would
 * copy its own container's files into the image. A path that does not exist is left to the step that reads it.
 */
const STAYS_INSIDE = [
    "stays_inside() {",
    '  for path in "$@"; do',
    '    [ -e "$path" ] || continue',
    `    case "$(readlink -f "$path")/" in "$(cd ${BUILD_WORKSPACE_MOUNT_PATH} && pwd -P)/source/"*) continue ;; esac`,
    `    echo "error: \${path#${BUILD_SOURCE_PATH}/} is a link that leads out of the repository. A build reads only the repository's own files: point the link at one of them, or replace it with the file." >&2`,
    "    exit 1",
    "  done",
    "}",
];

/** Railpack follows every link it reads, and prints what it can't parse. A link to nothing is left alone. */
const LINKS_STAY_INSIDE = `find ${BUILD_SOURCE_PATH} -type l -exec sh -c ${quote(
    [...STAYS_INSIDE, 'stays_inside "$@"'].join("\n"),
)} sh {} +`;

/**
 * An automatic build's preparation, which runs Railpack over the repository's files in a container without the registry
 * credential; null for a Dockerfile build, which only BuildKit reads.
 */
export function prepareScript(ctx: BuildScriptContext) {
    if (ctx.method === "DOCKERFILE") return null;
    const unlessDockerfile =
        ctx.method === "AUTOMATIC"
            ? [
                  `if [ -f ${quote(`${buildSourceSubPath(ctx.app.rootDirectory)}/Dockerfile`)} ]; then exit 0; fi`,
                  `echo ${quote("No Dockerfile found. Building automatically.")}`,
              ]
            : [];
    return ["set -eu", ...unlessDockerfile, LINKS_STAY_INSIDE, railpackSteps(ctx)].join("\n");
}

/**
 * Runs once the Agent cloned the commit into `/workspace/source` and ran the prepare script; the Agent reads the digest
 * from BuildKit's metadata file. Every value from the App's settings is quoted as one word; no build variable's value is
 * in it. BuildKit keeps each step in a process namespace of its own, so no step changes what another one caches.
 */
export function buildScript(ctx: BuildScriptContext) {
    const preamble = [
        "set -eu",
        `export BUILDKITD_FLAGS=${quote("--config /home/user/.config/buildkit/buildkitd.toml")}`,
        `export BUILDCTL_CONNECT_RETRIES_MAX=${BUILDKITD_START_TRIES}`,
        ...STAYS_INSIDE,
    ];
    if (ctx.method === "DOCKERFILE") return [...preamble, ...dockerfileBuild(ctx)].join("\n");
    if (ctx.method === "RAILPACK") return [...preamble, ...railpackBuild(ctx)].join("\n");
    const root = ctx.app.rootDirectory || ".";
    const dockerfile = `${buildSourceSubPath(ctx.app.rootDirectory)}/Dockerfile`;
    const atRoot = {
        ...ctx,
        app: {
            ...ctx.app,
            dockerfilePath: `${root}/Dockerfile`,
            dockerBuildContext: null,
            dockerBuildTarget: null,
            dockerBuildArgs: null,
        },
    };
    return [
        ...preamble,
        `if [ -f ${quote(dockerfile)} ]; then`,
        `  echo ${quote(`Found ${root === "." ? "" : `${root}/`}Dockerfile. Building it with Docker (BuildKit).`)}`,
        ...dockerfileBuild(atRoot).map((line) => `  ${line}`),
        "fi",
        ...railpackBuild(ctx),
    ].join("\n");
}

function dockerfileBuild(ctx: BuildScriptContext) {
    const { context, dockerfile, filename } = dockerfileFolders(ctx.app);
    const read = [context, dockerfile, `${dockerfile}/${filename}`].map((path) => quote(buildSourceSubPath(path)));
    return [`stays_inside ${read.join(" ")}`, buildctl(dockerfileArgs(ctx))];
}

function railpackBuild(ctx: BuildScriptContext) {
    return [
        `stays_inside ${quote(buildSourceSubPath(ctx.app.rootDirectory))}`,
        // The plan was made beside the repository's files, and BuildKit reads a secret from it.
        `[ -z "$(find ${RAILPACK_PLAN_PATH} -type l)" ] || { echo "error: The build plan holds a link, so it can't be used." >&2; exit 1; }`,
        buildctl(railpackArgs(ctx)),
    ];
}

function buildctl(args: string[]) {
    return `exec buildctl-daemonless.sh ${args.map(quote).join(" ")}`;
}

/**
 * BuildKit gives a secret only to the steps that mount it and never writes it into a layer, the image config or the
 * build log.
 */
function variableSecretArgs(names: string[]) {
    return names.flatMap((name) => ["--secret", `id=${name},src=${BUILD_VARIABLES_MOUNT_PATH}/${name}`]);
}

/**
 * Every build starts from an empty BuildKit, so layers go to the App's cache image. A cache that can't be read or
 * written never fails the build. A build whose cached steps must not outlive its variables passes its own `tag`.
 */
function cacheArgs(ctx: BuildScriptContext, tag = "buildcache") {
    const ref = registryImage(ctx.registryHost, ctx.app.id, tag);
    return [
        "--import-cache",
        `type=registry,ref=${ref}`,
        "--export-cache",
        `type=registry,ref=${ref},mode=max,ignore-error=true`,
    ];
}

function outputArgs(ctx: BuildScriptContext) {
    return [
        "--output",
        `type=image,name=${registryImage(ctx.registryHost, ctx.app.id, ctx.buildName)},push=true`,
        "--metadata-file",
        BUILD_METADATA_FILE,
    ];
}

/**
 * BuildKit reuses a cached step whatever its secrets hold, so a build that reads variables caches under its
 * fingerprint: a changed build variable rebuilds every step instead of shipping one built with the old value.
 */
function dockerfileArgs(ctx: BuildScriptContext) {
    const { context, dockerfile, filename } = dockerfileFolders(ctx.app);
    const args = [
        "build",
        "--frontend",
        "dockerfile.v0",
        "--local",
        `context=${buildSourceSubPath(context)}`,
        "--local",
        `dockerfile=${buildSourceSubPath(dockerfile)}`,
        "--opt",
        `filename=${filename}`,
        ...outputArgs(ctx),
        ...cacheArgs(ctx, ctx.variableNames.length > 0 ? `buildcache-${ctx.fingerprint}` : undefined),
        ...variableSecretArgs(ctx.variableNames),
    ];
    if (ctx.app.dockerBuildTarget) args.push("--opt", `target=${ctx.app.dockerBuildTarget}`);
    for (const [name, value] of Object.entries(dockerBuildArgs(ctx.app.dockerBuildArgs))) {
        args.push("--opt", `build-arg:${name}=${value}`);
    }
    return args;
}

function dockerBuildArgs(json: string | null | undefined): Record<string, string> {
    if (!json) return {};
    try {
        return z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string()).parse(JSON.parse(json));
    } catch {
        throw new ServiceException(
            "Docker build arguments must be a JSON object of valid argument names and string values.",
        );
    }
}

function railpackArgs(ctx: BuildScriptContext) {
    return [
        "build",
        "--local",
        `context=${buildSourceSubPath(ctx.app.rootDirectory)}`,
        "--local",
        `dockerfile=${RAILPACK_PLAN_PATH}`,
        "--frontend",
        "gateway.v0",
        "--opt",
        `source=${RAILPACK_FRONTEND_IMAGE}`,
        ...outputArgs(ctx),
        ...cacheArgs(ctx),
        // Railpack reruns a cached step that reads secrets when this hash changes.
        "--opt",
        `build-arg:secrets-hash=${ctx.fingerprint}`,
        // Every build variable is a Railpack secret, which each build step reads from its environment.
        ...variableSecretArgs(ctx.variableNames.filter((name) => name !== SPA_OUTPUT_SETTING)),
        "--secret",
        `id=${SPA_OUTPUT_SETTING},src=${railpackSecretsPath}/${SPA_OUTPUT_SETTING}`,
    ];
}

/** Downloads Railpack, checked against its pinned SHA-256, and prepares the build plan from the cloned commit. */
function railpackSteps(ctx: BuildScriptContext) {
    const sourcePath = buildSourceSubPath(ctx.app.rootDirectory);
    // The root directory is user input: it reaches the script as one quoted word, never as script text.
    const settings = [
        `RAILPACK_SOURCE_PATH=${quote(sourcePath)}`,
        `FP_HAS_START_COMMAND=${quote(String(!!(ctx.app.entrypoint?.trim() || ctx.app.startCommand?.trim())))}`,
        // Railpack resolves --config-file against the source directory.
        `RAILPACK_PNPM_CONFIG=${quote(path.posix.relative(sourcePath, `${RAILPACK_PLAN_PATH}/railpack-pnpm.json`))}`,
        `FP_BUILD_VARIABLES=${quote(ctx.variableNames.join(" "))}`,
    ];
    return [...settings, ...RAILPACK_DOWNLOAD, ...RAILPACK_PREPARE].join("\n");
}

const RAILPACK_DOWNLOAD = [
    "set -o pipefail",
    'case "$(uname -m)" in',
    `  x86_64) RAILPACK_ARCHIVE="railpack-v${railpackVersion}-x86_64-unknown-linux-musl.tar.gz"; RAILPACK_SHA256="248a8f60f36854aabed6124113631078a802de3461660855fc4de9c26065c1fb" ;;`,
    `  aarch64|arm64) RAILPACK_ARCHIVE="railpack-v${railpackVersion}-arm64-unknown-linux-musl.tar.gz"; RAILPACK_SHA256="732ece14eb4f4676a43ebba19431f954edf7b130acb76159ef0f2ff86ac42ac9" ;;`,
    '  *) echo "Unsupported build architecture: $(uname -m)" >&2; exit 1 ;;',
    "esac",
    `wget -q -O /tmp/railpack.tar.gz "${RAILPACK_RELEASE_BASE_URL}/$RAILPACK_ARCHIVE"`,
    'echo "$RAILPACK_SHA256  /tmp/railpack.tar.gz" | sha256sum -c -',
    `mkdir -p ${BUILD_WORKSPACE_MOUNT_PATH}/bin`,
    `tar -xzf /tmp/railpack.tar.gz -C ${BUILD_WORKSPACE_MOUNT_PATH}/bin railpack`,
    `chmod 0555 ${railpackBinary}`,
];

const RAILPACK_PREPARE = [
    `mkdir -p ${RAILPACK_PLAN_PATH} ${railpackSecretsPath}`,
    // Railpack makes every `--env` a secret of the plan, which each build step reads from its environment, and reads
    // its own `RAILPACK_*` settings from them. The values come from the build's files and never enter this shell's
    // environment.
    "set --",
    "for name in $FP_BUILD_VARIABLES; do",
    `  value="$(cat ${BUILD_VARIABLES_MOUNT_PATH}/"$name")"`,
    '  if [ -n "$value" ]; then set -- "$@" --env "$name=$value"; fi',
    "done",
    // Railpack may decide a static site's output directory below, so BuildKit reads that one secret from the plan:
    // the App's own value, or the directory found.
    `cat ${BUILD_VARIABLES_MOUNT_PATH}/${SPA_OUTPUT_SETTING} > ${railpackSecretsPath}/${SPA_OUTPUT_SETTING} 2>/dev/null || true`,
    'FP_PNPM_OVERRIDE=""',
    // Every prepare keeps the overrides the earlier ones added, so a later pass never loses them.
    "prepare() {",
    '  if [ -n "$FP_PNPM_OVERRIDE" ]; then',
    `    ${railpackBinary} prepare "$RAILPACK_SOURCE_PATH" --plan-out ${railpackPlanFile} --info-out ${railpackInfoFile} --config-file "$RAILPACK_PNPM_CONFIG" "$@"`,
    "  else",
    `    ${railpackBinary} prepare "$RAILPACK_SOURCE_PATH" --plan-out ${railpackPlanFile} --info-out ${railpackInfoFile} "$@"`,
    "  fi",
    "}",
    // Where a repository's build writes its site: named in a Workers configuration, or the default of whichever
    // toolchain the repository carries.
    "spa_output_dir() {",
    '  src="$RAILPACK_SOURCE_PATH"',
    '  [ -f "$src/package.json" ] || return 0',
    `  grep -Eq '"build"[[:space:]]*:' "$src/package.json" || return 0`,
    '  for config in "$src"/wrangler.json "$src"/wrangler.jsonc "$src"/wrangler.toml; do',
    '    [ -f "$config" ] || continue',
    `    assets="$(grep -hoE '"?directory"?[[:space:]]*[:=][[:space:]]*"[^"]+"' "$config" | head -1 | awk -F'"' '{ sub(/^[.]\\//, "", $(NF - 1)); print $(NF - 1) }')"`,
    '    if [ -n "$assets" ]; then',
    '      echo "$assets"',
    "      return 0",
    "    fi",
    "  done",
    '  for config in "$src"/vite.config.* "$src"/astro.config.* "$src"/parcel.config.*; do',
    '    if [ -f "$config" ]; then',
    "      echo dist",
    "      return 0",
    "    fi",
    "  done",
    '  for config in "$src"/svelte.config.*; do',
    '    if [ -f "$config" ]; then',
    "      echo build",
    "      return 0",
    "    fi",
    "  done",
    '  for config in "$src"/.eleventy.* "$src"/eleventy.config.*; do',
    '    if [ -f "$config" ]; then',
    "      echo _site",
    "      return 0",
    "    fi",
    "  done",
    '  for config in "$src"/gatsby-config.*; do',
    '    if [ -f "$config" ]; then',
    "      echo public",
    "      return 0",
    "    fi",
    "  done",
    '  if [ -f "$src/angular.json" ]; then',
    "    echo dist",
    "    return 0",
    "  fi",
    `  if grep -Eq '"react-scripts"[[:space:]]*:' "$src/package.json"; then`,
    "    echo build",
    "    return 0",
    "  fi",
    `  if grep -Eq '"(vite|astro|parcel|@parcel/[a-z-]+|@sveltejs/kit|vue-cli-service|@vue/cli-service)"[[:space:]]*:' "$src/package.json"; then`,
    "    echo dist",
    "  fi",
    "  return 0",
    "}",
    'prepare "$@"',
    // Railpack takes the lowest pnpm an `engines` range allows. pnpm 8 ignores a v9 lockfile and then refuses a frozen
    // install, so a lockfile written by pnpm 9 or 10 needs pnpm 10. The override goes in a config file beside the plan:
    // `--env` would turn it into a build secret.
    `if [ ! -e "$RAILPACK_SOURCE_PATH/railpack.json" ] && grep -Eq "^lockfileVersion: '?9" "$RAILPACK_SOURCE_PATH/pnpm-lock.yaml" 2>/dev/null && grep -A4 '"pnpm": {' ${railpackInfoFile} | grep -Eq '"resolvedVersion": "[1-8]\\.'; then`,
    `  echo "pnpm-lock.yaml needs pnpm 9 or newer, but package.json allows an older pnpm. Building with pnpm 10. Set \\"packageManager\\" in package.json to choose the version."`,
    `  echo '{"packages":{"pnpm":"10"}}' > ${RAILPACK_PLAN_PATH}/railpack-pnpm.json`,
    "  FP_PNPM_OVERRIDE=1",
    '  prepare "$@"',
    "fi",
    // A site with a build script but no server is static; Railpack serves its output with Caddy when
    // RAILPACK_SPA_OUTPUT_DIR names the directory that build writes, the way other platforms deploy the same repository
    // without extra configuration.
    `if [ "$FP_HAS_START_COMMAND" != "true" ] && ! grep -q '"startCommand"' ${railpackPlanFile}; then`,
    '  RAILPACK_SPA_OUTPUT_DIR="$(spa_output_dir)"',
    '  if [ -n "$RAILPACK_SPA_OUTPUT_DIR" ]; then',
    '    echo "No start command found. Serving the static build output in $RAILPACK_SPA_OUTPUT_DIR."',
    `    printf '%s' "$RAILPACK_SPA_OUTPUT_DIR" > ${railpackSecretsPath}/${SPA_OUTPUT_SETTING}`,
    `    set -- "$@" --env "${SPA_OUTPUT_SETTING}=$RAILPACK_SPA_OUTPUT_DIR"`,
    '    prepare "$@"',
    "  fi",
    "fi",
    `sed -i 's#ghcr.io/railwayapp/railpack-builder:mise-${railpackMiseVersion}#${RAILPACK_BUILDER_IMAGE}#g; s#ghcr.io/railwayapp/railpack-runtime:mise-${railpackMiseVersion}#${RAILPACK_RUNTIME_IMAGE}#g' ${railpackPlanFile}`,
    `grep -Fq '${RAILPACK_BUILDER_IMAGE}' ${railpackPlanFile}`,
    `grep -Fq '${RAILPACK_RUNTIME_IMAGE}' ${railpackPlanFile}`,
    // Without a start command the image exits at once and the App restarts forever; stop here instead.
    `if [ "$FP_HAS_START_COMMAND" != "true" ] && ! grep -q '"startCommand"' ${railpackPlanFile}; then`,
    `  echo "error: Nothing starts this App. Add a \\"start\\" script to package.json, set Command in the App's Settings, or, for a static site, set the RAILPACK_SPA_OUTPUT_DIR variable to the directory the build writes." >&2`,
    "  exit 1",
    "fi",
];
