import type { StartedNetwork, StartedTestContainer } from "testcontainers";
import { testContainerOwnerLabels } from "@/__tests__/testcontainers-owner.utils";
import { APT_XFS, containerWithVolumes, mountVolume, POSTGRES_IMAGE } from "@/__tests__/volume-image.utils";
import type { AppTemplateModel } from "@/shared/model/app-template.model";
import { clickhouseAppTemplate } from "@/shared/templates/databases/clickhouse.template";
import { mariadbAppTemplate } from "@/shared/templates/databases/mariadb.template";
import { mongodbAppTemplate } from "@/shared/templates/databases/mongodb.template";
import { mysqlAppTemplate } from "@/shared/templates/databases/mysql.template";

const MIB = 1024 ** 2;
const PASSWORD = "app-password";
/** Where the Agent binds a Volume its task reads. */
const TASK_PATH = "/fastploy/volume";

/** The image a new database of the template runs. */
function imageOf(template: AppTemplateModel): string {
    const inputs = template.templates.flatMap(({ inputSettings }) => inputSettings);
    return String(inputs.find(({ key }) => key === "containerImageSource")?.value);
}

type Engine = {
    appType: "POSTGRES" | "MYSQL" | "MARIADB" | "MONGODB" | "CLICKHOUSE";
    engine: string;
    version: string;
    image: string;
    install: string;
    variables: Record<string, string>;
    port: number;
    dataDirectory: string;
    server: string;
    /** Where the backup runner looks for the engine's tools, and where the image has them. */
    tools: [string, string];
    /** A shell command that runs one statement, in `$1`, as the App. */
    client: string;
    /** About 1 KB a row, which nothing compresses much. */
    fill: (rows: number) => string[];
    empty: string;
    mark: (value: string) => string;
    /** Answers the rows and the newest mark. */
    state: string;
    /** Lets a load begin with little room, where the server itself asks for more. */
    anyRoom?: string;
    /** Writes what the server still holds in memory only, for which it would need room later, and crash without. */
    flush?: string;
};

const mysqlTables =
    "CREATE TABLE IF NOT EXISTS notes (id INT PRIMARY KEY AUTO_INCREMENT, k CHAR(32), body VARCHAR(1000), INDEX(k)); CREATE TABLE IF NOT EXISTS mark (at TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP(6), value VARCHAR(50));";
const mysqlRows = (rows: number, random: string, depth: string) => [
    mysqlTables,
    `SET SESSION ${depth}=10000000; INSERT INTO notes (k, body) WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM s WHERE n<${rows}) SELECT ${random}, CONCAT(${Array(28).fill(random).join(",")}) FROM s;`,
    // Its statistics, which the size of a Backup comes from, follow a load some seconds later.
    "ANALYZE TABLE notes;",
];
const mysqlMark = (value: string) => `${mysqlTables} INSERT INTO mark (value) VALUES ('${value}');`;
const mysqlState =
    "SELECT CONCAT((SELECT COUNT(*) FROM notes), ' ', (SELECT value FROM mark ORDER BY at DESC LIMIT 1));";

const ENGINES: Engine[] = [
    {
        appType: "POSTGRES",
        engine: "POSTGRESQL",
        version: "18",
        image: POSTGRES_IMAGE,
        install: APT_XFS,
        variables: { POSTGRES_DB: "app", POSTGRES_USER: "app", POSTGRES_PASSWORD: PASSWORD },
        port: 5432,
        dataDirectory: "/var/lib/postgresql",
        server: "postgres",
        tools: ["postgresql/postgresql-18", "/usr/lib/postgresql/18/bin"],
        client: `PGPASSWORD=${PASSWORD} psql -h 127.0.0.1 -U app -d app -v ON_ERROR_STOP=1 -qAtc "$1"`,
        fill: (rows) => [
            "CREATE TABLE IF NOT EXISTS notes (id serial PRIMARY KEY, body text)",
            `INSERT INTO notes (body) SELECT (SELECT string_agg(md5(random()::text || n || i), '') FROM generate_series(1, 30) i) FROM generate_series(1, ${rows}) n`,
            "CHECKPOINT",
        ],
        empty: "TRUNCATE notes",
        mark: (value) =>
            `CREATE TABLE IF NOT EXISTS mark (at timestamptz DEFAULT now(), value text); INSERT INTO mark (value) VALUES ('${value}')`,
        state: "SELECT (SELECT count(*) FROM notes) || ' ' || (SELECT value FROM mark ORDER BY at DESC LIMIT 1)",
    },
    {
        appType: "MYSQL",
        engine: "MYSQL",
        version: "9.7",
        image: imageOf(mysqlAppTemplate),
        install: "microdnf install -y xfsprogs util-linux",
        variables: {
            MYSQL_DATABASE: "app",
            MYSQL_USER: "app",
            MYSQL_PASSWORD: PASSWORD,
            MYSQL_ROOT_PASSWORD: PASSWORD,
        },
        port: 3306,
        dataDirectory: "/var/lib/mysql",
        server: "mysqld",
        tools: ["mysql/mysql-9", "/usr/bin"],
        client: `mysql -h 127.0.0.1 -u app -p${PASSWORD} app -N -e "$1" 2>/tmp/client || { cat /tmp/client; exit 1; }`,
        fill: (rows) => mysqlRows(rows, "HEX(RANDOM_BYTES(16))", "cte_max_recursion_depth"),
        empty: "TRUNCATE TABLE notes",
        mark: mysqlMark,
        state: mysqlState,
    },
    {
        appType: "MARIADB",
        engine: "MARIADB",
        version: "12.3",
        image: imageOf(mariadbAppTemplate),
        install: APT_XFS,
        variables: {
            MARIADB_DATABASE: "app",
            MARIADB_USER: "app",
            MARIADB_PASSWORD: PASSWORD,
            MARIADB_ROOT_PASSWORD: PASSWORD,
        },
        port: 3306,
        dataDirectory: "/var/lib/mysql",
        server: "mariadbd",
        tools: ["mariadb/mariadb-12.3", "/usr/bin"],
        client: `mariadb -h 127.0.0.1 -u app -p${PASSWORD} app -N -e "$1"`,
        fill: (rows) => mysqlRows(rows, "MD5(RAND())", "max_recursive_iterations"),
        empty: "TRUNCATE TABLE notes",
        mark: mysqlMark,
        state: mysqlState,
    },
    {
        appType: "MONGODB",
        engine: "MONGODB",
        version: "9.0",
        image: imageOf(mongodbAppTemplate),
        install: APT_XFS,
        variables: {
            MONGO_INITDB_DATABASE: "app",
            MONGO_INITDB_ROOT_USERNAME: "app",
            MONGO_INITDB_ROOT_PASSWORD: PASSWORD,
        },
        port: 27017,
        dataDirectory: "/data/db",
        server: "mongod --bind_ip_all",
        tools: ["mongodb", "/usr/bin"],
        // The image's setup server listens on the loopback address only.
        client: `mongosh --quiet --host "$(hostname)" -u app -p ${PASSWORD} --authenticationDatabase admin app --eval "$1"`,
        fill: (rows) => [
            `const { randomBytes } = require('crypto'); for (let left = ${rows}; left > 0; left -= 5000) db.notes.insertMany(Array.from({ length: Math.min(left, 5000) }, () => ({ k: randomBytes(16).toString('hex'), body: randomBytes(900) })), { ordered: false }); db.notes.createIndex({ k: 1 }); db.adminCommand({ fsync: 1 }).ok`,
        ],
        empty: "db.notes.drop(); db.adminCommand({ fsync: 1 }).ok",
        mark: (value) => `db.mark.insertOne({ value: '${value}' }).acknowledged`,
        state: "print(db.notes.countDocuments() + ' ' + db.mark.find().sort({ _id: -1 }).limit(1).next().value)",
        anyRoom: "db.adminCommand({ setParameter: 1, indexBuildMinAvailableDiskSpaceMB: 0 }).ok",
        flush: "db.adminCommand({ fsync: 1 }).ok",
    },
    {
        appType: "CLICKHOUSE",
        engine: "CLICKHOUSE",
        version: "26.8",
        image: imageOf(clickhouseAppTemplate),
        install: APT_XFS,
        variables: { CLICKHOUSE_USER: "app", CLICKHOUSE_PASSWORD: PASSWORD },
        port: 8123,
        dataDirectory: "/var/lib/clickhouse",
        server: "",
        tools: ["clickhouse", "/usr/local/fastploy"],
        client: `clickhouse-client -u app --password ${PASSWORD} -q "$1"`,
        fill: (rows) => [
            `CREATE TABLE IF NOT EXISTS notes (id UInt64, body String) ENGINE = MergeTree ORDER BY id; INSERT INTO notes SELECT number, randomString(1000) FROM numbers(${rows})`,
        ],
        empty: "TRUNCATE TABLE notes SYNC",
        mark: (value) =>
            `CREATE TABLE IF NOT EXISTS mark (at DateTime64(6) DEFAULT now64(6), value String) ENGINE = MergeTree ORDER BY at; INSERT INTO mark (value) VALUES ('${value}')`,
        state: "SELECT toString((SELECT count() FROM notes)) || ' ' || (SELECT value FROM mark ORDER BY at DESC LIMIT 1)",
    },
];

export const databaseEngines = ENGINES.map((engine) => [engine.engine, engine] as const);

/**
 * A real database on a Volume as its Server has it: an image of its own with XFS, which grows while the database runs.
 * Its container runs the backup runner too, whose task would share the Volume, and starts a database that crashed
 * again, as the Agent does.
 */
export class DatabaseOnVolume {
    private constructor(
        private readonly container: StartedTestContainer,
        private readonly engine: Engine,
    ) {}

    static async start(
        engine: Engine,
        megabytes: number,
        network: StartedNetwork,
        binaries: { runner: string; clickhouse: string },
    ) {
        const [tools, programs] = engine.tools;
        const container = await (await containerWithVolumes(engine.image, engine.install))
            .withCopyFilesToContainer([
                { source: binaries.runner, target: "/usr/local/bin/fastploy-backup-runner", mode: 0o755 },
                { source: binaries.clickhouse, target: "/usr/local/fastploy/fastploy-clickhouse", mode: 0o755 },
            ])
            .withNetwork(network)
            .withEnvironment(engine.variables)
            .withEntrypoint(["sleep"])
            .withCommand(["infinity"])
            .withLabels(testContainerOwnerLabels())
            .start();
        const database = new DatabaseOnVolume(container, engine);
        await database.shell(mountVolume(megabytes * MIB, TASK_PATH));
        await database.shell(
            `mkdir -p ${engine.dataDirectory} /tools/${tools} && mount --bind ${TASK_PATH} ${engine.dataDirectory} && ln -s ${programs} /tools/${tools}/bin`,
        );
        await database.shell(
            'entry=$(command -v docker-entrypoint.sh || echo /entrypoint.sh); (while :; do "$entry" $0; sleep 0.2; done) >/var/log/database.log 2>&1 &',
            engine.server,
        );
        await database.answers();
        return database;
    }

    async shell(script: string, ...args: string[]) {
        const { output, exitCode } = await this.container.exec(["sh", "-c", script, ...args]);
        if (exitCode !== 0) throw new Error(`${this.engine.engine}: ${script.slice(0, 200)} failed: ${output}`);
        return output.trim();
    }

    query(statement: string) {
        return this.shell(this.engine.client, "client", statement);
    }

    /** Its own start, or one after a crash, has ended. */
    async answers() {
        await this.shell(
            'for _ in $(seq 180); do sh -c "$1" client "$2" >/tmp/answer 2>&1 && exit 0; sleep 1; done; cat /tmp/answer; tail -20 /var/log/database.log; exit 1',
            "wait",
            this.engine.client,
            this.engine.appType === "MONGODB" ? "db.stats().ok" : "SELECT 1",
        );
    }

    async fill(rows: number) {
        for (const statement of this.engine.fill(rows)) await this.query(statement);
    }

    empty() {
        return this.query(this.engine.empty);
    }

    async anyRoom() {
        if (this.engine.anyRoom) await this.query(this.engine.anyRoom);
    }

    mark(value: string) {
        return this.query(this.engine.mark(value));
    }

    state() {
        return this.query(this.engine.state).catch((error: Error) => `unreadable: ${error.message}`);
    }

    /** Files beside the database take all its Volume has but so much, with what XFS reserved ahead of its files. */
    async leaveFree(megabytes: number) {
        const { dataDirectory, flush } = this.engine;
        if (flush) await this.query(flush);
        await this.shell(
            `xfs_spaceman -c "prealloc -s" ${TASK_PATH} && mkdir -p ${dataDirectory}/beside && free=$(df -B1M --output=avail ${dataDirectory} | tail -1) && take=$((free - ${megabytes})) && if [ $take -gt 0 ]; then fallocate -l "$take"M ${dataDirectory}/beside/$(date +%s%N); fi`,
        );
    }

    /** The Volume is full, and the database crashed on it: it starts again only once there is room. */
    async crashFull() {
        await this.leaveFree(8);
        await this.shell(
            `for size in 1M 64K 4K; do i=0; while head -c $size /dev/zero >${this.engine.dataDirectory}/beside/$size-$i 2>/dev/null; do i=$((i + 1)); done; done; for process in /proc/[0-9]*; do if [ "$(cat $process/comm)" = "$0" ]; then kill -9 "\${process#/proc/}"; fi; done`,
            this.engine.server,
        );
    }

    /** `volume.resize` as the Agent does it (agent/internal/volumes/image/operations.go). */
    async grow(sizeBytes: number) {
        await this.shell(
            `truncate -s ${sizeBytes} /volume.img && losetup -c $(df --output=source ${TASK_PATH} | tail -1) && xfs_growfs -d ${TASK_PATH} >/dev/null`,
        );
    }

    async run(spec: { database: object; storage: object }) {
        const here = {
            ...spec,
            database: { ...spec.database, host: "127.0.0.1" },
            storage: { ...spec.storage, endpoint: "http://minio:9000" },
        };
        await this.container.copyContentToContainer([
            { content: JSON.stringify(here), target: "/run/fastploy/spec.json" },
        ]);
        return this.container.exec(
            ["sh", "-c", "fastploy-backup-runner --spec /run/fastploy/spec.json --tools /tools 2>&1"],
            { user: "65532:65532" },
        );
    }

    stop() {
        return this.container.stop();
    }
}
