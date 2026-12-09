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

const prismaClientSingleton = () => {
    if (!process.env.DATABASE_URL) {
        throw new Error("DATABASE_URL is not defined in environment variables");
    }
    const adapter = new PrismaPg({
        connectionString: process.env.DATABASE_URL,
        max: poolSizeOf(process.env.DATABASE_URL),
        // A query waits this long for a free connection, then fails instead of hanging.
        connectionTimeoutMillis: 30_000,
    });
    return new PrismaClient({ adapter });
};

declare global {
    var prismaGlobal: ReturnType<typeof prismaClientSingleton> | undefined;
}

const prisma = globalThis.prismaGlobal ?? prismaClientSingleton();

if (process.env.NODE_ENV !== "production") globalThis.prismaGlobal = prisma;

const dataAccess = { client: prisma };
export default dataAccess;
