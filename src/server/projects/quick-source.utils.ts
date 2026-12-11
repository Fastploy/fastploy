/** Only when it names a number rather than a build argument. */
export function exposedPort(dockerfile: string): number | undefined {
    const stages = dockerfile.split(/^\s*FROM\s/im);
    const exposed = [...(stages.at(-1) ?? "").matchAll(/^\s*EXPOSE\s+(\d+)(?:\/tcp)?(?:\s|$)/gim)];
    const port = Number(exposed[0]?.[1]);
    return port >= 1 && port <= 65_535 ? port : undefined;
}

/** A generated domain only reaches HTTP, so an image that listens on nothing else gets none. */
const NON_HTTP_PORTS = new Set([
    // PostgreSQL, PgBouncer, MySQL and MariaDB, MySQL X, SQL Server, Oracle, MongoDB, CockroachDB
    5432, 6432, 3306, 33060, 1433, 1521, 27017, 26257,
    // Cassandra, Neo4j Bolt, Elasticsearch transport
    9042, 7000, 7001, 7199, 7687, 9300,
    // Redis, Valkey and KeyDB, Redis Sentinel, Memcached
    6379, 26379, 11211,
    // RabbitMQ with its metrics, NATS with its monitoring, Kafka, ZooKeeper, MQTT, Pulsar, ActiveMQ
    5672, 5671, 4369, 25672, 15691, 15692, 4222, 6222, 8222, 9092, 9093, 2181, 2888, 3888, 1883, 8883, 6650, 61616,
    // SSH, mail, DNS
    22, 25, 465, 587, 53,
]);

/**
 * An image that exposes no port gets no address: a port it may not listen on would hold its rollout until it fails;
 * `redis:7`, exposing only 6379, gets none either.
 */
export function looksLikeWebService(ports: number[]) {
    return ports.some((port) => !NON_HTTP_PORTS.has(port));
}
