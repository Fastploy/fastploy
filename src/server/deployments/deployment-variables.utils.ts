import type { AppExecutionModel, AppExtendedModel } from "@/shared/model/app-extended.model";
import { DeploymentFailedException } from "@/shared/model/service.exception.model";
import { isBuildVariable } from "@/shared/utils/build-variables.utils";
import { isGitSource } from "@/shared/utils/git-source.utils";
import { referenceName } from "@/shared/utils/reference-variable.utils";
import type { EnvVariables } from "../utils/env-var.utils";

/**
 * `${{environment.NAME}}` reads a shared variable of the Environment; `${{service.NAME}}` reads a variable
 * another service in the same Environment offers. Service names are DNS labels, which may start with a digit:
 * `referenceName` turns an App called "1Password" into `1password`. An App's own name, such as `PostgreSQL`, names it
 * too, so a reference typed as the App is called is not left in the value as text.
 */
const REFERENCE = /\$\{\{\s*([A-Za-z0-9][A-Za-z0-9-]*)\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
const ENVIRONMENT_SCOPE = "environment";

export type ReferenceVariable = { service: string; name: string };

/** Once each; `environment` references are not services. */
export function referenceVariables(values: string[]): ReferenceVariable[] {
    const found = new Map<string, ReferenceVariable>();
    for (const value of values)
        for (const [, service, name] of value.matchAll(REFERENCE))
            if (service !== ENVIRONMENT_SCOPE) found.set(`${service}.${name}`, { service, name });
    return [...found.values()];
}

/**
 * An App called "PostgreSQL" is `postgresql`, and one called "日本" goes by its ID. An exact name match wins over one
 * that only lowercases to it.
 */
export function appsByReferenceName<App extends { id: string; name: string }>(apps: App[]) {
    const byName = new Map<string, App>();
    for (const app of apps) if (!byName.has(referenceName(app))) byName.set(referenceName(app), app);
    for (const app of apps) byName.set(app.name, app);
    return byName;
}

type DeploymentVariableSources = {
    /** Such as a linked Zeeli Vault environment. Lowest precedence, used literally. */
    external?: EnvVariables;
    /** They win over external values and may reference `${{environment.NAME}}`. */
    app: EnvVariables;
    shared: EnvVariables;
    /** Read when the Deployment was requested. */
    services?: Record<string, EnvVariables>;
};

type ResolvedDeploymentVariables = {
    /** Exactly what the Deployment's containers receive. */
    variables: EnvVariables;
    /** External names an App variable of the same name replaced. */
    overridden: string[];
    /** Shared variable names App variables reference but the Environment does not define; they resolve to "". */
    missing: string[];
    /** A Deployment with any of them fails. */
    unresolved: string[];
};

/** Only names leave this function besides the map, so callers can log the result safely. */
export function resolveDeploymentVariables({
    external = {},
    app,
    shared,
    services = {},
}: DeploymentVariableSources): ResolvedDeploymentVariables {
    const missing = new Set<string>();
    const unresolved = new Set<string>();
    const read = (scope: string, key: string) => {
        if (scope === ENVIRONMENT_SCOPE) {
            if (Object.hasOwn(shared, key)) return shared[key];
            missing.add(key);
            return "";
        }
        const offered = services[scope];
        if (offered && Object.hasOwn(offered, key)) return offered[key];
        unresolved.add(`${scope}.${key}`);
        return "";
    };
    const resolvedApp = Object.entries(app).map(([name, value]) => [
        name,
        value.replace(REFERENCE, (_match, scope: string, key: string) => read(scope, key)),
    ]);
    return {
        variables: { ...external, ...Object.fromEntries(resolvedApp) },
        overridden: Object.keys(external).filter((name) => Object.hasOwn(app, name)),
        missing: [...missing],
        unresolved: [...unresolved],
    };
}

export function assertReferencesResolved({ unresolved }: Pick<ResolvedDeploymentVariables, "unresolved">) {
    if (unresolved.length === 0) return;
    throw new DeploymentFailedException(
        `These references name no service or variable in this Environment: ${unresolved.join(", ")}.`,
    );
}

/** Every other variable reaches the App only when it runs. */
export function buildVariablesOf(app: Pick<AppExecutionModel, "buildVariableNames">, variables: EnvVariables) {
    return Object.fromEntries(
        Object.entries(variables).filter(([name]) => isBuildVariable(name, app.buildVariableNames)),
    );
}

/** Plus the default `PORT` of a source-built App. */
export function deliveredVariables(app: AppExecutionModel, external?: EnvVariables): ResolvedDeploymentVariables {
    const resolved = resolveDeploymentVariables({
        external,
        app: app.variables,
        shared: app.environment.sharedVariables ?? {},
        services: app.environment.serviceVariables,
    });
    return { ...resolved, variables: withPortVariable(app, resolved.variables) };
}

/**
 * Node, Next.js, Rails and most frameworks default to another port otherwise, and traffic to the App's port finds
 * nothing. Images keep their own configuration, and a `PORT` the user set always wins.
 */
export function withPortVariable(app: AppExtendedModel, variables: EnvVariables): EnvVariables {
    if (!isGitSource(app.sourceType) || Object.hasOwn(variables, "PORT")) return variables;
    const port = app.domains[0]?.port ?? app.appPorts[0]?.port;
    return port ? { ...variables, PORT: String(port) } : variables;
}
