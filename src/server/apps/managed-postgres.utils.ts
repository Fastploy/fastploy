import type { SealedBundle } from "@/shared/agent-protocol/v1/artifacts";
import type { AgentTaskRun } from "@/shared/agent-protocol/v1/runtime";
import {
    isPostgresMajor,
    POSTGRES_EXTENSIONS_ROOT,
    type PostgresMajor,
    postgresServerSettings,
    withRequiredExtensions,
} from "@/shared/postgres/postgres-catalog";
import type { RuntimeSpec } from "../runtime/runtime-spec.utils";
import { postgresBaseImage, postgresExtensionImage, postgresRegistryCopy } from "./postgres-images";

export type ManagedPostgres = { major: PostgresMajor; extensions: string[] };

export function managedPostgresOf(app: {
    appType: string;
    postgresMajor?: number | null;
    postgresExtensions?: string[];
}): ManagedPostgres | undefined {
    if (app.appType !== "POSTGRES" || !isPostgresMajor(app.postgresMajor)) return undefined;
    return { major: app.postgresMajor, extensions: withRequiredExtensions(app.postgresExtensions ?? []) };
}

/**
 * Writes buffers before the stop signal, so the shutdown has little left to flush within the grace period. The local
 * socket is trusted by the template's pg_hba.conf.
 */
const CHECKPOINT = ["sh", "-c", 'exec psql -X -q -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c CHECKPOINT'];

/** Adding one to a running Replica's spec mounts it without a restart. */
function postgresImageMounts({ major, extensions }: ManagedPostgres): NonNullable<RuntimeSpec["imageMounts"]> {
    return {
        root: POSTGRES_EXTENSIONS_ROOT,
        images: extensions.map((name) => ({ name, image: postgresRegistryCopy(postgresExtensionImage(major, name)) })),
    };
}

/** The Compute's registry must hold these before a spec names their copies. */
export function postgresExtensionImages({ major, extensions }: ManagedPostgres): string[] {
    return extensions.map((name) => postgresExtensionImage(major, name));
}

const MANAGED_SETTINGS = [
    "extension_control_path=",
    "dynamic_library_path=",
    "shared_preload_libraries=",
    "cron.database_name=",
    "cron.host=",
];

/** So each comes once in the spec. */
function withoutManagedSettings(args: string[]): string[] {
    const kept: string[] = [];
    for (let index = 0; index < args.length; index++) {
        const managed = args[index] === "-c" && MANAGED_SETTINGS.some((name) => args[index + 1]?.startsWith(name));
        if (managed) index++;
        else kept.push(args[index]);
    }
    return kept;
}

/**
 * Applying it to its own result changes only what the extensions change, so mounting one more changes the image mounts
 * alone.
 */
export function managedPostgresSpec(spec: RuntimeSpec, postgres: ManagedPostgres): RuntimeSpec {
    return {
        ...spec,
        image: postgresRegistryCopy(spec.image),
        args: [...withoutManagedSettings(spec.args ?? []), ...postgresServerSettings(postgres.extensions)],
        preStop: CHECKPOINT,
        imageMounts: postgresImageMounts(postgres),
    };
}

const upgradeSourceMount = (major: PostgresMajor) => `postgres-${major}`;
const upgradeSourceExtensionMount = (major: PostgresMajor, name: string) => `${major}-${name}`;

type PostgresUpgradeInput = {
    from: ManagedPostgres;
    to: PostgresMajor;
    volume: { handle: string; path: string };
    user: { uid: number; gid: number };
    variables: { PGDATA: string; POSTGRES_USER: string; POSTGRES_DB: string };
};

export function postgresUpgradeImages({ from, to }: Pick<PostgresUpgradeInput, "from" | "to">): string[] {
    return [
        postgresBaseImage(from.major),
        postgresBaseImage(to),
        ...postgresExtensionImages(from),
        ...postgresExtensionImages({ major: to, extensions: from.extensions }),
    ];
}

/** The old major's base is mounted for its binaries, and each enabled extension for both majors. */
export function postgresUpgradeContainer(input: PostgresUpgradeInput) {
    const { from, to, volume, user, variables } = input;
    const copy = (image: string) => postgresRegistryCopy(image);
    const oldDirectory = (name: string) =>
        `${POSTGRES_EXTENSIONS_ROOT}/${upgradeSourceExtensionMount(from.major, name)}`;
    const spec: Omit<AgentTaskRun["spec"], "sealed"> = {
        image: copy(postgresBaseImage(to)),
        command: ["fastploy-upgrade-postgres"],
        args: [
            "--from",
            `${POSTGRES_EXTENSIONS_ROOT}/${upgradeSourceMount(from.major)}`,
            ...postgresServerSettings(from.extensions, oldDirectory),
            "--",
            ...postgresServerSettings(from.extensions),
        ],
        workingDir: null,
        user,
        resources: {
            cpuLimitMillis: 2000,
            cpuReservationMillis: 100,
            memoryLimitBytes: 2 * 1024 ** 3,
            pidsLimit: null,
        },
        stopSignal: null,
        gracePeriodSeconds: 60,
        startup: null,
        readiness: null,
        volumes: [{ volume: volume.handle, path: volume.path, readOnly: false, snapshot: null }],
        preStop: null,
        imageMounts: {
            root: POSTGRES_EXTENSIONS_ROOT,
            images: [
                { name: upgradeSourceMount(from.major), image: copy(postgresBaseImage(from.major)) },
                ...from.extensions.map((name) => ({
                    name: upgradeSourceExtensionMount(from.major, name),
                    image: copy(postgresExtensionImage(from.major, name)),
                })),
                ...from.extensions.map((name) => ({ name, image: copy(postgresExtensionImage(to, name)) })),
            ],
        },
        certificate: null,
    };
    const bundle: SealedBundle = {
        variables: Object.entries(variables).map(([name, value]) => ({ name, value })),
        files: [],
        registry: null,
    };
    return { spec, bundle };
}
