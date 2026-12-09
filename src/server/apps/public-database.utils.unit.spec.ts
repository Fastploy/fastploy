import { publicPort, servesOwnTls, sharesPublicPort } from "@/shared/model/public-database.model";
import type { RuntimeSpec } from "../runtime/runtime-spec.utils";
import {
    databasePort,
    isGatePort,
    ownTlsSpec,
    type PublicDatabaseRoutesSource,
    publicAddress,
    publicConnectionUrls,
    publicDatabaseRoutes,
} from "./public-database.utils";

const credentials = { username: "app", password: "p@ss/word", databaseName: "shop" };

describe("public database connections", () => {
    it("always asks for TLS, with each engine's own way of saying so", () => {
        expect(
            publicConnectionUrls("POSTGRES", credentials, {
                hostname: "db.acme.fastploy.app",
                port: 5432,
                pooledPort: 6543,
            }),
        ).toEqual({
            direct: "postgresql://app:p%40ss%2Fword@db.acme.fastploy.app:5432/shop?sslmode=require",
            pooled: "postgresql://app:p%40ss%2Fword@db.acme.fastploy.app:6543/shop?sslmode=require",
        });
        expect(publicConnectionUrls("POSTGRES", credentials, { hostname: "db.acme.fastploy.app", port: 5432 })).toEqual(
            {
                direct: "postgresql://app:p%40ss%2Fword@db.acme.fastploy.app:5432/shop?sslmode=require",
            },
        );
        expect(
            publicConnectionUrls(
                "REDIS",
                { ...credentials, username: "" },
                { hostname: "cache.acme.fastploy.app", port: 6379 },
            ).direct,
        ).toBe("rediss://default:p%40ss%2Fword@cache.acme.fastploy.app:6379");
        expect(
            publicConnectionUrls("MONGODB", credentials, { hostname: "docs.acme.fastploy.app", port: 27017 }).direct,
        ).toBe("mongodb://app:p%40ss%2Fword@docs.acme.fastploy.app:27017/shop?authSource=admin&tls=true");
        expect(
            publicConnectionUrls("MARIADB", credentials, { hostname: "blog.acme.fastploy.app", port: 30306 }).direct,
        ).toBe("mysql://app:p%40ss%2Fword@blog.acme.fastploy.app:30306/shop?ssl-mode=REQUIRED");
    });

    it("shows the address without credentials", () => {
        expect(publicAddress("POSTGRES", { hostname: "db.acme.fastploy.app", port: 5432 })).toBe(
            "postgresql://db.acme.fastploy.app:5432",
        );
        expect(publicAddress("MYSQL", { hostname: "shop.acme.fastploy.app", port: 30306 })).toBe(
            "mysql://shop.acme.fastploy.app:30306",
        );
    });

    it("routes PostgreSQL, Redis and MongoDB by name on shared ports, and gives MySQL and MariaDB their own", () => {
        expect(["POSTGRES", "REDIS", "MONGODB", "MYSQL", "MARIADB", "APP"].map(sharesPublicPort)).toEqual([
            true,
            true,
            true,
            false,
            false,
            false,
        ]);
        expect(["MYSQL", "MARIADB", "POSTGRES"].map(servesOwnTls)).toEqual([true, true, false]);
        expect(publicPort({ appType: "REDIS", publicPorts: [] })).toBe(6379);
        expect(publicPort({ appType: "MYSQL", publicPorts: [{ publicPort: 30306 }] })).toBe(30306);
        expect(publicPort({ appType: "MYSQL", publicPorts: [] })).toBeUndefined();
    });

    it("forwards to the engine's usual port when the App lists it, and to its only port otherwise", () => {
        expect(databasePort({ appType: "POSTGRES", appPorts: [{ port: 9187 }, { port: 5432 }] })).toBe(5432);
        expect(databasePort({ appType: "REDIS", appPorts: [{ port: 6380 }] })).toBe(6380);
        expect(databasePort({ appType: "MONGODB", appPorts: [] })).toBe(27017);
    });

    it("forwards MySQL and MariaDB to their usual port", () => {
        expect(databasePort({ appType: "MYSQL", appPorts: [] })).toBe(3306);
        expect(databasePort({ appType: "MARIADB", appPorts: [{ port: 3307 }] })).toBe(3307);
    });

    it("starts a public MySQL with the certificate the Agent writes, and reloads each engine its own way", () => {
        const base = { args: ["--max-connections=500"] } as RuntimeSpec;
        const mysql = ownTlsSpec(base, { appType: "MYSQL", publicDomain: "shop.acme.fastploy.app" });
        expect(mysql.args).toEqual([
            "--max-connections=500",
            "--ssl-cert=/etc/fastploy/tls/tls.crt",
            "--ssl-key=/etc/fastploy/tls/tls.key",
            "--ssl-ca=/etc/pki/tls/certs/ca-bundle.crt",
        ]);
        expect(mysql.certificate).toEqual({
            path: "/etc/fastploy/tls",
            reload: [
                "sh",
                "-c",
                `cat /etc/fastploy/tls/tls.crt /etc/pki/tls/certs/ca-bundle.crt > /tmp/fastploy-ca.pem && mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -e "SET GLOBAL ssl_ca = '/tmp/fastploy-ca.pem'; ALTER INSTANCE RELOAD TLS"`,
            ],
        });
        const mariadb = ownTlsSpec({ args: null } as RuntimeSpec, { appType: "MARIADB", publicDomain: "m.acme.app" });
        expect(mariadb.args).toEqual(["--ssl-cert=/etc/fastploy/tls/tls.crt", "--ssl-key=/etc/fastploy/tls/tls.key"]);
        expect(mariadb.certificate?.reload[2]).toBe(
            'p="$MARIADB_ROOT_PASSWORD"; [ -n "$p" ] || p="$MYSQL_ROOT_PASSWORD"; mariadb -uroot -p"$p" -e "FLUSH SSL"',
        );
        expect(ownTlsSpec(base, { appType: "MYSQL", publicDomain: null })).toBe(base);
        expect(ownTlsSpec(base, { appType: "POSTGRES", publicDomain: "db.acme.app" })).toBe(base);
    });

    it("tells a MySQL's public access from any other public port", () => {
        expect(isGatePort("MYSQL", { port: 3307 })).toBe(true);
        expect(isGatePort("MYSQL", { port: 3306 })).toBe(false);
        expect(isGatePort("APP", { port: 3307 })).toBe(false);
    });
});

describe("publicDatabaseRoutes", () => {
    const source = (changes: Partial<PublicDatabaseRoutesSource>): PublicDatabaseRoutesSource => ({
        id: "app-db",
        appType: "POSTGRES",
        publicDomain: "orders.acme.fastploy.app",
        connectionPooling: false,
        allowedAddresses: ["203.0.113.7"],
        appPorts: [{ port: 5432 }],
        publicPorts: [],
        replicas: [
            { role: "APP", address: "10.42.6.20", server: "test-bed-1" },
            { role: "POOLER", address: "10.42.6.21", server: "test-bed-1" },
        ],
        ...changes,
    });
    const database = [{ address: "10.42.6.20", server: "test-bed-1" }];

    it("routes PostgreSQL by name on 5432 to the database, and 6543 to its pooler while it pools", () => {
        expect(publicDatabaseRoutes(source({}))).toEqual([
            {
                appId: "app-db",
                hostname: "orders.acme.fastploy.app",
                allowedAddresses: ["203.0.113.7"],
                kind: "direct",
                protocol: "tls",
                port: 5432,
                targetPort: 5432,
                replicas: database,
            },
        ]);
        expect(publicDatabaseRoutes(source({ connectionPooling: true }))[1]).toMatchObject({
            kind: "pooled",
            protocol: "tls",
            port: 6543,
            targetPort: 6543,
            replicas: [{ address: "10.42.6.21", server: "test-bed-1" }],
        });
    });

    it("routes Redis and MongoDB on their shared ports and MySQL through the gate on its own", () => {
        expect(publicDatabaseRoutes(source({ appType: "REDIS", appPorts: [{ port: 6379 }] }))[0]).toMatchObject({
            port: 6379,
            targetPort: 6379,
        });
        const mysql = source({
            appType: "MYSQL",
            appPorts: [{ port: 3306 }],
            publicPorts: [
                { port: 25565, publicPort: 25565 },
                { port: 3307, publicPort: 30306 },
            ],
        });
        expect(publicDatabaseRoutes(mysql)).toEqual([
            expect.objectContaining({ protocol: "mysql", port: 30306, targetPort: 3306, replicas: database }),
        ]);
    });

    it("has none for a private database, a MySQL without its port yet, or another kind of App", () => {
        expect(publicDatabaseRoutes(source({ publicDomain: null }))).toEqual([]);
        expect(publicDatabaseRoutes(source({ appType: "MARIADB" }))).toEqual([]);
        expect(publicDatabaseRoutes(source({ appType: "CLICKHOUSE" }))).toEqual([]);
    });
});
