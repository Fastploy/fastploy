import { createHash } from "node:crypto";
import path from "node:path";
import { parseEnv } from "node:util";
import { parseDocument } from "yaml";
import { interpolateComposeTree } from "@/server/stacks/compose-interpolation.utils";
import {
    composeServiceCommand,
    composeServiceConfiguration,
    composeServiceNetworks,
    validateComposeKeys,
} from "@/server/stacks/compose-service-configuration.utils";
import type { AppConfiguration } from "@/shared/model/app-configuration.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import type {
    StackAnalysis,
    StackIssue,
    StackPort,
    StackService,
    StackSpec,
    StackVolume,
} from "@/shared/model/stack.model";
import { stackSpecZodModel } from "@/shared/model/stack.model";
import { stackDependencyLayers } from "@/shared/utils/stack-dependency.utils";
import { uniqueStackIssues } from "@/shared/utils/stack-issues.utils";
import { EnvVarUtils } from "../utils/env-var.utils";

type ComposeRecord = Record<string, unknown>;

class ComposeAdapterService {
    async analyze(name: string, sourceYaml: string, envFile: string): Promise<StackAnalysis> {
        const issues: StackIssue[] = [];
        const env = this.parseStackVariables(envFile, issues);
        const environmentSources = this.collectEnvironmentSources(sourceYaml);
        const missingVariables = new Set<string>();
        const sourceContentHash = createHash("sha256").update(sourceYaml).digest("hex");
        const document = this.parseDocument(sourceYaml, issues);
        if (!document) return { issues: uniqueStackIssues(issues), sourceContentHash, missingVariables: [] };
        const rawRoot = document.value;
        this.reportVariablesInSettings(rawRoot, env, issues);
        const root = this.asRecord(interpolateComposeTree(rawRoot, env, missingVariables, issues));
        this.reportMissingVariables(missingVariables, issues);
        if (!root || typeof root !== "object" || Array.isArray(root)) {
            issues.push({
                severity: "ERROR",
                code: "INVALID_COMPOSE",
                message: "Start the file with top-level keys such as services.",
            });
            return { issues: uniqueStackIssues(issues), sourceContentHash, missingVariables: [...missingVariables] };
        }
        const rawServices = this.asRecord(root.services);
        if (!rawServices || Object.keys(rawServices).length === 0) {
            issues.push({
                severity: "ERROR",
                code: "NO_SERVICES",
                message: "Add at least one service under services.",
                path: "services",
            });
            return { issues: uniqueStackIssues(issues), sourceContentHash, missingVariables: [...missingVariables] };
        }

        const { services, declaredVolumes } = this.parseServices(root, rawServices, env, environmentSources, issues);
        this.validateDependencies(services, issues);
        const spec: StackSpec = { name, services, namedVolumes: [...declaredVolumes].sort() };
        this.validateSpec(spec, issues);
        return {
            spec,
            issues: uniqueStackIssues(issues),
            sourceContentHash,
            missingVariables: [...missingVariables].sort(),
        };
    }

    private parseDocument(sourceYaml: string, issues: StackIssue[]): { value: unknown } | undefined {
        const document = parseDocument(sourceYaml, { prettyErrors: true, uniqueKeys: true, merge: true });
        for (const error of document.errors)
            issues.push({ severity: "ERROR", code: "INVALID_YAML", message: plainYamlError(error) });
        if (document.errors.length) return undefined;
        try {
            return { value: document.toJS({ maxAliasCount: 100 }) };
        } catch {
            issues.push({
                severity: "ERROR",
                code: "INVALID_YAML",
                message: "Use fewer YAML aliases: the file has more than 100.",
            });
            return undefined;
        }
    }

    private parseServices(
        root: ComposeRecord,
        rawServices: ComposeRecord,
        env: Record<string, string>,
        environmentSources: Record<string, Record<string, string[]>>,
        issues: StackIssue[],
    ) {
        validateComposeKeys(root, ["name", "services", "volumes", "networks", "version"], "Compose", issues);
        const networks = this.asRecord(root.networks) ?? {};
        const volumeDefinitions = this.asRecord(root.volumes) ?? {};
        for (const [name, raw] of Object.entries(volumeDefinitions)) {
            const volume = this.asRecord(raw);
            if (volume) validateComposeKeys(volume, ["labels"], `volumes.${name}`, issues);
        }
        const declaredVolumes = new Set(Object.keys(this.asRecord(root.volumes) ?? {}));
        const services: StackService[] = [];
        for (const [serviceName, raw] of Object.entries(rawServices)) {
            const service = this.parseService(serviceName, raw, declaredVolumes, env, issues);
            if (service) {
                const network = composeServiceNetworks(this.asRecord(raw)?.networks, networks, serviceName, issues);
                service.networks = network.names;
                service.internalNetwork = network.internal;
                service.environmentSources = environmentSources[serviceName] ?? {};
                services.push(service);
            }
        }
        return { services, declaredVolumes };
    }

    private validateSpec(spec: StackSpec, issues: StackIssue[]) {
        const validated = stackSpecZodModel.safeParse(spec);
        if (!validated.success)
            for (const issue of validated.error.issues)
                issues.push({
                    severity: "ERROR",
                    code: "INVALID_CONFIGURATION",
                    path: issue.path.join("."),
                    message: issue.message,
                });
        try {
            stackDependencyLayers(spec);
        } catch {
            issues.push({
                severity: "ERROR",
                code: "DEPENDENCY_CYCLE",
                message: "Remove the depends_on loop: services can't wait on each other in a circle.",
            });
        }
    }

    /** An invalid entry is an issue, and the rest still analyze. */
    private parseStackVariables(envFile: string, issues: StackIssue[]): Record<string, string> {
        try {
            return EnvVarUtils.parse(envFile);
        } catch (error) {
            if (!(error instanceof ServiceException)) throw error;
            issues.push({ severity: "ERROR", code: "INVALID_VARIABLES", message: error.message });
            return { ...parseEnv(envFile) } as Record<string, string>;
        }
    }

    private reportInvalidVariables(environment: Record<string, string>, serviceName: string, issues: StackIssue[]) {
        for (const [name, value] of Object.entries(environment)) {
            const message = EnvVarUtils.problem(name, value);
            if (message) issues.push({ severity: "ERROR", code: "INVALID_VARIABLE", message, serviceName, path: name });
        }
    }

    private reportMissingVariables(missingVariables: Set<string>, issues: StackIssue[]) {
        for (const variable of missingVariables) {
            if (!issues.some((issue) => issue.code === "MISSING_VARIABLE" && issue.path === variable)) {
                issues.push({
                    severity: "ERROR",
                    code: "MISSING_VARIABLE",
                    message: `${variable} has no value. Add it under Variables.`,
                    path: variable,
                });
            }
        }
    }

    private validateDependencies(services: StackService[], issues: StackIssue[]) {
        const names = new Set(services.map(({ name: serviceName }) => serviceName));
        for (const service of services) {
            for (const dependency of service.dependsOn) {
                if (!names.has(dependency)) {
                    issues.push({
                        severity: "ERROR",
                        code: "UNKNOWN_DEPENDENCY",
                        message: `Add ${dependency} as a service, or remove it from depends_on.`,
                        serviceName: service.name,
                        path: `services.${service.name}.depends_on`,
                    });
                }
            }
        }
    }

    private parseService(
        serviceName: string,
        raw: unknown,
        declaredVolumes: Set<string>,
        env: Record<string, string>,
        issues: StackIssue[],
    ): StackService | undefined {
        const value = this.asRecord(raw);
        if (!value) {
            issues.push({
                severity: "ERROR",
                code: "INVALID_SERVICE",
                message: "Write this service as keys such as image and ports.",
                serviceName,
            });
            return undefined;
        }
        this.validateService(value, serviceName, issues);
        const { image, build } = this.parseServiceSource(value, serviceName, env, issues);
        const environment = this.parseEnvironment(value.environment, serviceName, env, issues);
        this.reportInvalidVariables(environment, serviceName, issues);
        const dependsOn = Array.isArray(value.depends_on)
            ? value.depends_on.filter((item): item is string => typeof item === "string")
            : Object.keys(this.asRecord(value.depends_on) ?? {});
        const ports = [
            ...this.parsePorts(value.ports, serviceName, issues),
            ...this.parseExpose(value.expose, serviceName, issues),
        ].filter(
            (port, index, all) =>
                index === all.findIndex((item) => item.target === port.target && item.protocol === port.protocol),
        );
        const volumes = this.parseVolumes(value.volumes, serviceName, declaredVolumes, issues);
        const resources = this.serviceResources(value, serviceName, issues);
        const { entrypoint, arguments: args } = composeServiceCommand(value, serviceName, issues);
        const {
            configuration,
            volumes: volumeConfiguration,
            dependencyConditions,
        } = composeServiceConfiguration(value, image, serviceName, issues);
        this.applyVolumeConfiguration(volumes, volumeConfiguration, serviceName, issues);
        this.applyServiceResources(value, configuration, resources, ports, serviceName, issues);
        this.reportTranslationIssues(value, serviceName, ports, issues);

        return {
            name: serviceName,
            image,
            build,
            command: [],
            entrypoint,
            arguments: args,
            configuration,
            dependencyConditions,
            environment,
            environmentSources: {},
            dependsOn,
            ports,
            volumes,
            replicas: configuration.replicas ?? resources.replicas,
            cpuReservation: resources.cpuReservation,
            cpuLimit: resources.cpuLimit,
            memoryReservation: resources.memoryReservation,
            memoryLimit: resources.memoryLimit,
        };
    }

    private validateService(value: ComposeRecord, serviceName: string, issues: StackIssue[]) {
        if (!/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(serviceName)) {
            issues.push({
                severity: "ERROR",
                code: "INVALID_SERVICE_NAME",
                message: "Use lowercase letters, numbers and dashes in service names.",
                serviceName,
            });
        }
        if (value.network_mode || value.privileged === true || value.pid || value.ipc) {
            issues.push({
                severity: "ERROR",
                code: "UNSAFE_RUNTIME_MODE",
                message: "Remove network_mode, privileged, pid and ipc: they aren't supported.",
                serviceName,
            });
        }

        validateComposeKeys(
            value,
            [
                "image",
                "build",
                "command",
                "entrypoint",
                "environment",
                "env_file",
                "depends_on",
                "ports",
                "expose",
                "volumes",
                "deploy",
                "healthcheck",
                "stop_signal",
                "stop_grace_period",
                "networks",
                "restart",
                "labels",
                "container_name",
                "hostname",
                "user",
                "cpus",
                "mem_limit",
                "mem_reservation",
                "network_mode",
                "privileged",
                "pid",
                "ipc",
                "secrets",
                "configs",
            ],
            `services.${serviceName}`,
            issues,
        );
    }

    private parseServiceSource(
        value: ComposeRecord,
        serviceName: string,
        env: Record<string, string>,
        issues: StackIssue[],
    ) {
        const image = typeof value.image === "string" ? value.image : undefined;
        const build = this.parseBuild(value.build, serviceName, env, issues);
        if (!image && !build) {
            issues.push({
                severity: "ERROR",
                code: "SOURCE_REQUIRED",
                message: "Add an image or a build to this service.",
                serviceName,
            });
        }
        return { image, build };
    }

    private serviceResources(value: ComposeRecord, serviceName: string, issues: StackIssue[]) {
        const resources = this.parseResources(value.deploy, serviceName, issues);
        if (value.cpus !== undefined) resources.cpuLimit = this.cpuToMillicores(value.cpus);
        if (value.mem_limit !== undefined) resources.memoryLimit = this.memoryToMegabytes(value.mem_limit);
        if (value.mem_reservation !== undefined)
            resources.memoryReservation = this.memoryToMegabytes(value.mem_reservation);
        return resources;
    }

    private applyVolumeConfiguration(
        volumes: StackVolume[],
        volumeConfiguration: ReturnType<typeof composeServiceConfiguration>["volumes"],
        serviceName: string,
        issues: StackIssue[],
    ) {
        for (const volume of volumes) Object.assign(volume, volumeConfiguration?.[volume.source]);
        for (const volumeName of Object.keys(volumeConfiguration ?? {})) {
            if (!volumes.some((volume) => volume.source === volumeName))
                issues.push({
                    severity: "ERROR",
                    code: "UNKNOWN_VOLUME",
                    serviceName,
                    message: `Mount Volume ${volumeName} in this service, or remove its settings.`,
                });
        }
    }

    private applyServiceResources(
        value: ComposeRecord,
        configuration: AppConfiguration,
        resources: Pick<StackService, "replicas" | "cpuReservation" | "cpuLimit" | "memoryReservation" | "memoryLimit">,
        ports: StackPort[],
        serviceName: string,
        issues: StackIssue[],
    ) {
        const defaultPorts: Record<string, number> = {
            POSTGRES: 5432,
            MYSQL: 3306,
            MARIADB: 3306,
            MONGODB: 27017,
            CLICKHOUSE: 8123,
            REDIS: 6379,
        };
        const databasePort = configuration.appType ? defaultPorts[configuration.appType] : undefined;
        if (databasePort && !ports.length) ports.push({ target: databasePort, protocol: "TCP" });
        const declaredResources = this.asRecord(value.deploy);
        if (declaredResources?.replicas !== undefined) configuration.replicas = resources.replicas;
        for (const key of ["cpuReservation", "cpuLimit", "memoryReservation", "memoryLimit"] as const) {
            const resource = resources[key];
            if (resource !== undefined) configuration[key] = resource;
        }
        if (configuration.appType !== "APP" && (configuration.replicas ?? 1) > 1)
            issues.push({
                severity: "ERROR",
                code: "DATABASE_REPLICAS",
                serviceName,
                message: "Use one replica for databases.",
            });
    }

    private reportTranslationIssues(
        value: ComposeRecord,
        serviceName: string,
        ports: StackPort[],
        issues: StackIssue[],
    ) {
        if (value.env_file) {
            issues.push({
                severity: "ERROR",
                code: "ENV_FILE_IMPORT_REQUIRED",
                message: "Move the env_file values into Variables, then remove env_file.",
                serviceName,
                path: `services.${serviceName}.env_file`,
            });
        }
        if (ports.some(({ published }) => published !== undefined)) {
            issues.push({
                severity: "WARNING",
                code: "PUBLISHED_PORT_REVIEW",
                message:
                    "Published ports don't open on a Server. Turn on a generated domain, or add a TCP/UDP port under Networking.",
                serviceName,
                path: `services.${serviceName}.ports`,
            });
        }

        if (value.secrets || value.configs) {
            issues.push({
                severity: "ERROR",
                code: "EXTERNAL_SECRET_CONFIG",
                message: "Move secrets and configs into Variables or file mounts.",
                serviceName,
            });
        }
    }

    private parseBuild(raw: unknown, serviceName: string, env: Record<string, string>, issues: StackIssue[]) {
        const value = typeof raw === "string" ? { context: raw } : this.asRecord(raw);
        if (!value) return undefined;
        if (value.additional_contexts || value.ssh || value.secrets) {
            issues.push({
                severity: "ERROR",
                code: "UNSUPPORTED_BUILD_INPUT",
                message: "Remove additional_contexts, ssh and build secrets: they aren't supported.",
                serviceName,
            });
        }
        validateComposeKeys(
            value,
            ["context", "dockerfile", "args", "target", "additional_contexts", "ssh", "secrets"],
            `services.${serviceName}.build`,
            issues,
        );
        const context = typeof value.context === "string" ? value.context : ".";
        const dockerfile = typeof value.dockerfile === "string" ? value.dockerfile : "Dockerfile";
        this.validateBuildPaths(context, dockerfile, serviceName, issues);
        const args = value.args == null ? undefined : this.parseEnvironment(value.args, serviceName, env, issues);
        return {
            context,
            dockerfile: path.posix.normalize(path.posix.join(context, dockerfile)),
            ...(typeof value.target === "string" ? { target: value.target } : {}),
            ...(args ? { args } : {}),
        };
    }

    private validateBuildPaths(context: string, dockerfile: string, serviceName: string, issues: StackIssue[]) {
        if (
            path.posix.isAbsolute(context) ||
            context.split("/").includes("..") ||
            context.includes("://") ||
            path.posix.isAbsolute(dockerfile) ||
            dockerfile.split("/").includes("..")
        ) {
            issues.push({
                severity: "ERROR",
                code: "INVALID_BUILD_PATH",
                serviceName,
                message: "Use paths inside the repository for the build context and Dockerfile.",
            });
        }
    }

    private parseEnvironment(
        raw: unknown,
        serviceName: string,
        env: Record<string, string>,
        issues: StackIssue[],
    ): Record<string, string> {
        if (Array.isArray(raw)) {
            return Object.fromEntries(
                raw.flatMap((item) => {
                    if (typeof item !== "string") return [];
                    const index = item.indexOf("=");
                    if (index < 0) {
                        const value = Object.hasOwn(env, item) ? env[item] : undefined;
                        if (value === undefined) {
                            issues.push({
                                severity: "ERROR",
                                code: "MISSING_VARIABLE",
                                message: `${item} has no value. Add it under Variables.`,
                                serviceName,
                                path: item,
                            });
                            return [[item, ""]];
                        }
                        return [[item, value]];
                    }
                    return [[item.slice(0, index), item.slice(index + 1)]];
                }),
            );
        }
        const record = this.asRecord(raw) ?? {};
        return Object.fromEntries(
            Object.entries(record).map(([key, value]) => {
                if (value != null) return [key, String(value)];
                if (Object.hasOwn(env, key)) return [key, env[key]];
                issues.push({
                    severity: "ERROR",
                    code: "MISSING_VARIABLE",
                    serviceName,
                    path: key,
                    message: `${key} has no value. Add it under Variables.`,
                });
                return [key, ""];
            }),
        );
    }

    private collectEnvironmentSources(sourceYaml: string): Record<string, Record<string, string[]>> {
        const document = parseDocument(sourceYaml, { prettyErrors: false, uniqueKeys: false, merge: true });
        if (document.errors.length) return {};
        let root: ComposeRecord | undefined;
        try {
            root = this.asRecord(document.toJS({ maxAliasCount: 100 }));
        } catch {
            return {};
        }
        const services = this.asRecord(root?.services) ?? {};
        return Object.fromEntries(
            Object.entries(services).map(([name, raw]) => [
                name,
                this.serviceEnvironmentSources(this.asRecord(raw)?.environment),
            ]),
        );
    }

    private serviceEnvironmentSources(raw: unknown): Record<string, string[]> {
        const entries = Array.isArray(raw)
            ? raw.flatMap((item): Array<[string, string[]]> => {
                  if (typeof item !== "string") return [];
                  const separator = item.indexOf("=");
                  if (separator < 0) return [[item, [item]]];
                  return [[item.slice(0, separator), this.extractVariableNames(item.slice(separator + 1))]];
              })
            : Object.entries(this.asRecord(raw) ?? {}).map(([target, value]): [string, string[]] => [
                  target,
                  value == null ? [target] : this.extractVariableNames(String(value)),
              ]);
        return Object.fromEntries(entries.filter(([, variables]) => variables.length > 0));
    }

    /**
     * Only `environment` keeps a Stack Variable secret: interpolated into a command or health check, its value becomes
     * a plain App setting anyone who can read the App sees.
     */
    private reportVariablesInSettings(rawRoot: unknown, env: Record<string, string>, issues: StackIssue[]) {
        const services = this.asRecord(this.asRecord(rawRoot)?.services) ?? {};
        for (const [serviceName, raw] of Object.entries(services)) {
            const service = this.asRecord(raw) ?? {};
            for (const setting of ["command", "entrypoint", "healthcheck"]) {
                const text = JSON.stringify(service[setting] ?? "");
                const names = new Set(
                    [...text.matchAll(/(?<!\$)\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)].map(([, name]) => name),
                );
                for (const name of [...names].filter((variable) => Object.hasOwn(env, variable)))
                    issues.push({
                        severity: "WARNING",
                        code: "VARIABLE_IN_SETTINGS",
                        serviceName,
                        path: setting,
                        message: `${setting} uses ${name}, so its value is stored in the App's settings, where anyone who can read the App sees it. Pass secrets through environment instead.`,
                    });
            }
        }
    }

    private extractVariableNames(value: string) {
        return [...value.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-?]).*?)?\}/g)].map((match) => match[1]);
    }

    private parsePorts(raw: unknown, serviceName: string, issues: StackIssue[]): StackPort[] {
        if (!Array.isArray(raw)) return [];
        return raw.flatMap<StackPort>((item) => {
            if (typeof item === "number") return [{ target: item, protocol: "TCP" }];
            if (typeof item === "string") {
                const [portPart, protocolPart] = item.split("/");
                const parts = portPart.split(":");
                const target = Number(parts.at(-1));
                const published = parts.length >= 2 ? Number(parts.at(-2)) : undefined;
                if (!Number.isInteger(target) || (published !== undefined && !Number.isInteger(published))) {
                    issues.push({
                        severity: "ERROR",
                        code: "INVALID_PORT",
                        message: `Write port ${item} as a number, like 8080 or 8080:80.`,
                        serviceName,
                    });
                    return [];
                }
                const protocol = this.parsePortProtocol(protocolPart, serviceName, issues);
                return protocol ? [{ target, published, protocol }] : [];
            }
            const value = this.asRecord(item);
            const target = Number(value?.target);
            const published = value?.published == null ? undefined : Number(value.published);
            if (!Number.isInteger(target)) {
                issues.push({
                    severity: "ERROR",
                    code: "INVALID_PORT",
                    message: "Set the port target to a number.",
                    serviceName,
                });
                return [];
            }
            const protocol = this.parsePortProtocol(value?.protocol, serviceName, issues);
            return protocol ? [{ target, published, protocol }] : [];
        });
    }

    private parsePortProtocol(
        raw: unknown,
        serviceName: string,
        issues: StackIssue[],
    ): StackPort["protocol"] | undefined {
        const protocol = String(raw ?? "tcp").toUpperCase();
        if (protocol === "TCP" || protocol === "UDP") return protocol;
        issues.push({
            severity: "ERROR",
            code: "INVALID_PORT_PROTOCOL",
            serviceName,
            message: "Use tcp or udp as the port protocol.",
        });
        return undefined;
    }

    private parseExpose(raw: unknown, serviceName: string, issues: StackIssue[]): StackPort[] {
        if (!Array.isArray(raw)) return [];
        return raw.flatMap<StackPort>((item) => {
            const target = Number(typeof item === "string" ? item.split("/")[0] : item);
            if (!Number.isInteger(target)) {
                issues.push({
                    severity: "ERROR",
                    code: "INVALID_EXPOSE",
                    message: `Write exposed port ${String(item)} as a number.`,
                    serviceName,
                });
                return [];
            }
            const protocol = this.parsePortProtocol(
                typeof item === "string" ? item.split("/")[1] : undefined,
                serviceName,
                issues,
            );
            return protocol ? [{ target, protocol }] : [];
        });
    }

    private parseVolumes(
        raw: unknown,
        serviceName: string,
        declared: Set<string>,
        issues: StackIssue[],
    ): StackVolume[] {
        if (!Array.isArray(raw)) return [];
        return raw.flatMap((item, index) => {
            if (typeof item === "string") {
                const parts = item.split(":");
                const target = parts.length === 1 ? parts[0] : parts[1];
                const source = parts.length === 1 ? `${serviceName}-${path.posix.basename(target) || index}` : parts[0];
                if (source.startsWith(".") || source.startsWith("/") || source.startsWith("~")) {
                    issues.push({
                        severity: "ERROR",
                        code: "BIND_MOUNT",
                        message: `Bind mounts such as ${source} aren't supported. Use a Volume or a file mount.`,
                        serviceName,
                    });
                    return [];
                }
                declared.add(source);
                return [{ source, target, readOnly: parts[2] === "ro" }];
            }
            const value = this.asRecord(item);
            if (!value || typeof value.target !== "string") return [];
            if (value.type && value.type !== "volume") {
                issues.push({
                    severity: "ERROR",
                    code: "BIND_MOUNT",
                    message: "Bind mounts aren't supported. Use a Volume or a file mount.",
                    serviceName,
                });
                return [];
            }
            const source =
                typeof value.source === "string"
                    ? value.source
                    : `${serviceName}-${path.posix.basename(value.target) || index}`;
            declared.add(source);
            return [{ source, target: value.target, readOnly: Boolean(value.read_only) }];
        });
    }

    private parseResources(rawDeploy: unknown, serviceName: string, issues: StackIssue[]) {
        const deploy = this.asRecord(rawDeploy) ?? {};
        validateComposeKeys(deploy, ["replicas", "resources"], `services.${serviceName}.deploy`, issues);
        const resources = this.asRecord(deploy.resources) ?? {};
        validateComposeKeys(resources, ["limits", "reservations"], `services.${serviceName}.deploy.resources`, issues);
        const limits = this.asRecord(resources.limits) ?? {};
        const reservations = this.asRecord(resources.reservations) ?? {};
        for (const [name, resource] of [
            ["limits", limits],
            ["reservations", reservations],
        ] as const) {
            validateComposeKeys(
                resource,
                ["cpus", "memory"],
                `services.${serviceName}.deploy.resources.${name}`,
                issues,
            );
            if (
                (resource.cpus != null && this.cpuToMillicores(resource.cpus) === undefined) ||
                (resource.memory != null && this.memoryToMegabytes(resource.memory) === undefined)
            )
                issues.push({
                    severity: "ERROR",
                    code: "INVALID_RESOURCE",
                    serviceName,
                    message: "Use positive CPU and memory values with units, like 0.5 or 512M.",
                });
        }
        const replicas = deploy.replicas == null ? 1 : Number(deploy.replicas);
        if (!Number.isInteger(replicas) || replicas < 0) {
            issues.push({
                severity: "ERROR",
                code: "INVALID_REPLICAS",
                message: "Set deploy.replicas to 0 or more.",
                serviceName,
            });
        }
        return {
            replicas: Number.isInteger(replicas) && replicas >= 0 ? replicas : 1,
            cpuLimit: this.cpuToMillicores(limits.cpus),
            cpuReservation: this.cpuToMillicores(reservations.cpus),
            memoryLimit: this.memoryToMegabytes(limits.memory),
            memoryReservation: this.memoryToMegabytes(reservations.memory),
        };
    }

    private cpuToMillicores(raw: unknown) {
        if (raw == null) return undefined;
        const value = String(raw).trim();
        const parsed = value.endsWith("m") ? Number(value.slice(0, -1)) : Number(value) * 1000;
        return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : undefined;
    }

    private memoryToMegabytes(raw: unknown) {
        if (raw == null) return undefined;
        const match = String(raw)
            .trim()
            .match(/^(\d+(?:\.\d+)?)\s*(b|kb|kib|mb|mib|gb|gib)?$/i);
        if (!match) return undefined;
        const value = Number(match[1]);
        const unit = (match[2] ?? "b").toLowerCase();
        const bytes =
            value *
            ({ b: 1, kb: 1000, kib: 1024, mb: 1_000_000, mib: 1_048_576, gb: 1_000_000_000, gib: 1_073_741_824 }[
                unit
            ] ?? 1);
        return Math.max(1, Math.round(bytes / 1_000_000));
    }

    private asRecord(value: unknown): ComposeRecord | undefined {
        return value && typeof value === "object" && !Array.isArray(value) ? (value as ComposeRecord) : undefined;
    }
}

const composeAdapterService = new ComposeAdapterService();
export default composeAdapterService;

/** The YAML parser's wording is for parser authors; people need the line and what to change. */
const YAML_ERROR_HINTS: Record<string, string> = {
    BAD_INDENT: "fix the indentation: entries at the same level must start in the same column",
    TAB_AS_INDENT: "indent with spaces; YAML does not allow tabs",
    MULTILINE_IMPLICIT_KEY: "a key is missing its colon, or the line above is indented differently",
    MISSING_CHAR: "a key needs a colon and a value, like `image: nginx`",
    BLOCK_AS_IMPLICIT_KEY: "a list item (`- …`) sits where a key was expected; check its indentation",
    DUPLICATE_KEY: "this key appears twice in the same section",
    UNEXPECTED_TOKEN: "something on this line is out of place; check quotes and brackets",
    BAD_SCALAR_START: "quote this value; it starts with a character YAML reserves",
};

function plainYamlError(error: { code: string; message: string; linePos?: [{ line: number }, ...unknown[]] }) {
    const line = error.linePos?.[0]?.line;
    const hint = YAML_ERROR_HINTS[error.code];
    if (!hint) return error.message.split("\n")[0];
    return line ? `Line ${line}: ${hint}.` : `${hint[0].toUpperCase()}${hint.slice(1)}.`;
}
