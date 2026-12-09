const adapter = vi.hoisted(() => vi.fn());
vi.mock("@prisma/adapter-pg", () => ({ PrismaPg: adapter }));
vi.mock("@prisma/client", () => ({ PrismaClient: vi.fn() }));

describe("the Prisma client", () => {
    it("pools at most PRISMA_POOL_SIZE connections, the number the connection budget counts", async () => {
        globalThis.prismaGlobal = undefined;
        const { PRISMA_POOL_SIZE } = await import("./db.client");

        expect(PRISMA_POOL_SIZE).toBe(10);
        expect(adapter).toHaveBeenCalledWith({
            connectionString: process.env.DATABASE_URL,
            max: 10,
            connectionTimeoutMillis: 30_000,
        });
    });

    it("pools as many as the connection string's connection_limit, which each production role sets", async () => {
        const { poolSizeOf } = await import("./db.client");

        expect(poolSizeOf("postgresql://fastploy:secret@postgres:5432/fastploy?schema=public&connection_limit=4")).toBe(
            4,
        );
        expect(poolSizeOf("postgresql://fastploy:secret@postgres:5432/fastploy?schema=public")).toBe(10);
        expect(poolSizeOf("postgresql://fastploy@postgres/fastploy?connection_limit=none")).toBe(10);
        expect(poolSizeOf("not a URL")).toBe(10);
    });
});
