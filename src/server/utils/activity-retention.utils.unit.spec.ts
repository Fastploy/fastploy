const deleteMany = vi.hoisted(() => vi.fn());
vi.mock("@/server/adapters/db.client", () => ({ default: { client: { activityEvent: { deleteMany } } } }));

import { pruneActivity } from "./activity-retention.utils";

it("deletes the events older than 90 days and says how many", async () => {
    deleteMany.mockResolvedValue({ count: 4 });
    await expect(pruneActivity(new Date("2026-12-05T12:00:00.000Z"))).resolves.toBe(4);
    expect(deleteMany).toHaveBeenCalledWith({ where: { createdAt: { lt: new Date("2026-09-06T12:00:00.000Z") } } });
});
