import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";

/**
 * Per Prisma client unless `connection_limit` says otherwise; there is one client per module copy, two in the API's
 * process and one in the worker's.
 */
export const PRISMA_POOL_SIZE = 10;

export function poolSizeOf(connectionString: string): number {
    const limit = Number(URL.parse(connectionString)?.searchParams.get("connection_limit"));
    return Number.isInteger(limit) && limit > 0 ? limit : PRISMA_POOL_SIZE;
}

/** How long a query, or a transaction before its first one, waits for a free connection until it fails. */
const CONNECTION_WAIT_MS = 30_000;

/**
 * A transaction's time counts its wait for a lock others hold, and every query's way to PostgreSQL and back, so
 * Prisma's 5 seconds end healthy ones on a control plane that is busy or whose machine is slow for a moment.
 */
const TRANSACTION_LIMITS = { maxWait: CONNECTION_WAIT_MS, timeout: 30_000 };

const prismaClientSingleton = () => {
    if (!process.env.DATABASE_URL) {
        throw new Error("DATABASE_URL is not defined in environment variables");
    }
    const adapter = new PrismaPg({
        connectionString: process.env.DATABASE_URL,
        max: poolSizeOf(process.env.DATABASE_URL),
        connectionTimeoutMillis: CONNECTION_WAIT_MS,
    });
    return new PrismaClient({ adapter, transactionOptions: TRANSACTION_LIMITS });
};

declare global {
    var prismaGlobal: ReturnType<typeof prismaClientSingleton> | undefined;
}

const prisma = globalThis.prismaGlobal ?? prismaClientSingleton();

if (process.env.NODE_ENV !== "production") globalThis.prismaGlobal = prisma;

const dataAccess = { client: prisma };
export default dataAccess;
