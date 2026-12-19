import type { DatabaseTemplateInfoModel } from "@/shared/model/database-template-info.model";
import {
    PUBLIC_POOLED_PORT,
    SHARED_PUBLIC_PORTS,
    type SharedPortEngine,
    servesOwnTls,
    sharesPublicPort,
} from "@/shared/model/public-database.model";
import type { PlanTcpRoute } from "../runtime/proxy-plan.utils";
import type { RuntimeSpec } from "../runtime/runtime-spec.utils";
import { POOLER_PORTS } from "./connection-pooler.utils";

const MYSQL_PORT = 3306;

export function databasePort(app: { appType: string; appPorts: { port: number }[] }): number {
    const usual = sharesPublicPort(app.appType) ? SHARED_PUBLIC_PORTS[app.appType] : MYSQL_PORT;
    return app.appPorts.find(({ port }) => port === usual)?.port ?? app.appPorts[0]?.port ?? usual;
}

export type PublicEndpoint = { hostname: string; port: number; pooledPort?: number };

/** TLS is always required. */
export function publicConnectionUrls(
    appType: string,
    credentials: Pick<DatabaseTemplateInfoModel, "username" | "password" | "databaseName">,
    endpoint: PublicEndpoint,
): { direct: string; pooled?: string } {
    const user = encodeURIComponent(credentials.username);
    const password = encodeURIComponent(credentials.password);
    const database = encodeURIComponent(credentials.databaseName);
    const at = (port: number) => `${endpoint.hostname}:${port}`;
    switch (appType) {
        case "POSTGRES": {
            const url = (port: number) => `postgresql://${user}:${password}@${at(port)}/${database}?sslmode=require`;
            return {
                direct: url(endpoint.port),
                ...(endpoint.pooledPort && { pooled: url(endpoint.pooledPort) }),
            };
        }
        case "REDIS":
            return { direct: `rediss://default:${password}@${at(endpoint.port)}` };
        case "MONGODB":
            return {
                direct: `mongodb://${user}:${password}@${at(endpoint.port)}/${database}?authSource=admin&tls=true`,
            };
        default:
            return { direct: `mysql://${user}:${password}@${at(endpoint.port)}/${database}?ssl-mode=REQUIRED` };
    }
}

export function publicAddress(appType: string, endpoint: PublicEndpoint): string {
    const scheme = { POSTGRES: "postgresql", REDIS: "rediss", MONGODB: "mongodb" }[appType as SharedPortEngine];
    return `${scheme ?? "mysql"}://${endpoint.hostname}:${endpoint.port}`;
}

const MYSQL_CA_BUNDLE = "/etc/pki/tls/certs/ca-bundle.crt";

const OWN_TLS_DIRECTORY = "/etc/fastploy/tls";

function ownTlsArguments(appType: string, directory: string): string[] {
    const files = [`--ssl-cert=${directory}/tls.crt`, `--ssl-key=${directory}/tls.key`];
    // MySQL checks the certificate against its CA setting; MariaDB needs none.
    return appType === "MYSQL" ? [...files, `--ssl-ca=${MYSQL_CA_BUNDLE}`] : files;
}

/**
 * MySQL refuses a certificate it cannot verify against its CA setting, and the roots alone do not reach a leaf through
 * Let's Encrypt's intermediates, so the CA is the certificate's own chain followed by the roots.
 */
function reloadTlsCommand(appType: string, directory: string): string[] {
    return appType === "MYSQL"
        ? [
              "sh",
              "-c",
              `cat ${directory}/tls.crt ${MYSQL_CA_BUNDLE} > /tmp/fastploy-ca.pem && mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -e "SET GLOBAL ssl_ca = '/tmp/fastploy-ca.pem'; ALTER INSTANCE RELOAD TLS"`,
          ]
        : // The template sets MYSQL_ROOT_PASSWORD, which MariaDB's image also reads.
          [
              "sh",
              "-c",
              'p="$MARIADB_ROOT_PASSWORD"; [ -n "$p" ] || p="$MYSQL_ROOT_PASSWORD"; mariadb -uroot -p"$p" -e "FLUSH SSL"',
          ];
}

/** The workloads document fills in the certificate for each Server. */
/**
 * A copy of the database that gets no certificate must not point at one. Nothing left means the image's own command,
 * as before `ownTlsSpec`: an empty list would replace it with nothing.
 */
export function withoutOwnTls(appType: string, args: RuntimeSpec["args"]): RuntimeSpec["args"] {
    const own = new Set(ownTlsArguments(appType, OWN_TLS_DIRECTORY));
    const left = args?.filter((argument) => !own.has(argument)) ?? [];
    return left.length ? left : null;
}

export function ownTlsSpec(spec: RuntimeSpec, app: { appType: string; publicDomain?: string | null }): RuntimeSpec {
    if (!app.publicDomain || !servesOwnTls(app.appType)) return spec;
    return {
        ...spec,
        args: [...(spec.args ?? []), ...ownTlsArguments(app.appType, OWN_TLS_DIRECTORY)],
        certificate: { path: OWN_TLS_DIRECTORY, reload: reloadTlsCommand(app.appType, OWN_TLS_DIRECTORY) },
    };
}

/** Apps in its Environment keep the server's own port. */
export const TLS_GATE_PORT = 3307;

export function isGatePort(appType: string, exposure: { port: number }): boolean {
    return servesOwnTls(appType) && exposure.port === TLS_GATE_PORT;
}

export type PublicDatabaseRoutesSource = {
    id: string;
    appType: string;
    publicDomain: string | null;
    connectionPooling: boolean;
    /** Empty for anyone. */
    allowedAddresses: string[];
    appPorts: { port: number }[];
    publicPorts: { port: number; publicPort: number }[];
    replicas: { role: string; address: string; server: string }[];
};

export function publicDatabaseRoutes(app: PublicDatabaseRoutesSource): PlanTcpRoute[] {
    const hostname = app.publicDomain;
    if (!hostname) return [];
    const of = (role: string) =>
        app.replicas.filter((replica) => replica.role === role).map(({ address, server }) => ({ address, server }));
    const route = { appId: app.id, hostname, allowedAddresses: app.allowedAddresses };
    const direct = { ...route, kind: "direct" as const, targetPort: databasePort(app), replicas: of("APP") };
    if (servesOwnTls(app.appType)) {
        const gate = app.publicPorts.find((exposure) => isGatePort(app.appType, exposure));
        return gate ? [{ ...direct, protocol: "mysql", port: gate.publicPort }] : [];
    }
    if (!sharesPublicPort(app.appType)) return [];
    const routes: PlanTcpRoute[] = [{ ...direct, protocol: "tls", port: SHARED_PUBLIC_PORTS[app.appType] }];
    if (app.appType === "POSTGRES" && app.connectionPooling)
        routes.push({
            ...route,
            kind: "pooled",
            protocol: "tls",
            port: PUBLIC_POOLED_PORT,
            targetPort: POOLER_PORTS.transaction,
            replicas: of("POOLER"),
        });
    return routes;
}
