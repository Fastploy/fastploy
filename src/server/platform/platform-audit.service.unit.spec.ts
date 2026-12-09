const mocks = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("@/server/adapters/db.client", () => ({
    default: { client: { platformAuditEvent: { create: mocks.create } } },
}));

import service from "./platform-audit.service";

describe("Platform audit metadata", () => {
    beforeEach(() => vi.clearAllMocks());

    it("redacts sensitive keys recursively while retaining ordinary scalar values", async () => {
        await service.record({
            action: "test",
            targetType: "test",
            metadata: {
                enabled: false,
                attempts: 2,
                name: "safe",
                nested: [{ privateKey: "hidden", authorization: "hidden", count: 0 }],
                empty: null,
            },
        });
        expect(mocks.create.mock.calls[0][0].data.metadata).toEqual({
            enabled: false,
            attempts: 2,
            name: "safe",
            nested: [{ privateKey: "[REDACTED]", authorization: "[REDACTED]", count: 0 }],
            empty: "[NULL]",
        });
    });

    it("records big integers and symbols as text and leaves out functions", async () => {
        await service.record({
            action: "test",
            targetType: "test",
            metadata: { size: BigInt(10), kind: Symbol("kind"), callback: () => "source code" },
        });
        expect(mocks.create.mock.calls[0][0].data.metadata).toEqual({
            size: "10",
            kind: "Symbol(kind)",
            callback: "[UNSUPPORTED]",
        });
    });

    it("bounds string lengths and collection sizes", async () => {
        await service.record({
            action: "test",
            targetType: "test",
            metadata: {
                text: "x".repeat(1_001),
                list: Array.from({ length: 101 }, (_, i) => i),
                properties: Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`key-${i}`, i])),
            },
        });
        const metadata = mocks.create.mock.calls[0][0].data.metadata;
        expect(metadata.text).toBe(`${"x".repeat(1_000)}…`);
        expect(metadata.list).toEqual(Array.from({ length: 100 }, (_, i) => i));
        expect(Object.keys(metadata.properties)).toHaveLength(100);
        expect(metadata.properties).not.toHaveProperty("key-100");
    });

    it("stops cyclic traversal and distinguishes unsupported children from missing root metadata", async () => {
        const metadata: Record<string, unknown> = {};
        metadata.self = metadata;
        await service.record({ action: "test", targetType: "test", metadata });
        expect(mocks.create.mock.calls[0][0].data.metadata.self.self.self.self.self.self).toBe("[UNSUPPORTED]");
        await service.record({ action: "test", targetType: "test" });
        expect(mocks.create.mock.calls[1][0].data.metadata).toBeUndefined();
    });
});
