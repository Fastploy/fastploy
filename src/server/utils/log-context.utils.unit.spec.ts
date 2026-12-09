import { setTimeout as delay } from "node:timers/promises";
import {
    currentLogContext,
    forComputeLogContext,
    noteLogContext,
    outsideLogContext,
    withLogContext,
} from "./log-context.utils";

describe("log context", () => {
    it("is empty outside any work, and noting there changes nothing", () => {
        noteLogContext({ organizationId: "org-1" });
        expect(currentLogContext()).toEqual({});
    });

    it("names a request and what it learned about itself, across awaits", async () => {
        await withLogContext(
            { requestId: "request-1" },
            async () => {
                await Promise.resolve();
                noteLogContext({ organizationId: "org-1", computeId: "compute-1" });
                await delay(1);
                expect(currentLogContext()).toEqual({
                    requestId: "request-1",
                    organizationId: "org-1",
                    computeId: "compute-1",
                });
            },
            { notes: true },
        );
        expect(currentLogContext()).toEqual({});
    });

    it("keeps two requests that run at once apart", async () => {
        const seen: Record<string, unknown> = {};
        const request = (id: string, organizationId: string) =>
            withLogContext(
                { requestId: id },
                async () => {
                    noteLogContext({ organizationId });
                    await delay(5);
                    seen[id] = currentLogContext();
                },
                { notes: true },
            );

        await Promise.all([request("a", "org-a"), request("b", "org-b")]);

        expect(seen).toEqual({
            a: { requestId: "a", organizationId: "org-a" },
            b: { requestId: "b", organizationId: "org-b" },
        });
    });

    it("names a Compute only while the work used one", () => {
        withLogContext(
            {},
            () => {
                noteLogContext({ computeId: "compute-1" });
                noteLogContext({ computeId: "compute-1" });
                expect(currentLogContext()).toEqual({ computeId: "compute-1" });
                noteLogContext({ computeId: "compute-2" });
                expect(currentLogContext()).toEqual({});
                noteLogContext({ computeId: "compute-1" });
                expect(currentLogContext()).toEqual({});
            },
            { notes: true },
        );
    });

    it("takes nothing from the work that started it, and a job notes nothing it did not say", () => {
        withLogContext(
            { requestId: "request-1", organizationId: "org-1" },
            () => {
                withLogContext({ job: "metrics" }, () => {
                    noteLogContext({ computeId: "compute-1", organizationId: "org-2" });
                    expect(currentLogContext()).toEqual({ job: "metrics" });
                });
                outsideLogContext(() => expect(currentLogContext()).toEqual({}));
            },
            { notes: true },
        );
    });

    it("names each Compute a job's pass works on, beside the job", async () => {
        const seen: unknown[] = [];
        await withLogContext({ job: "metrics-collect" }, () =>
            Promise.all(
                ["compute-1", "compute-2"].map((id) =>
                    forComputeLogContext(id, async () => {
                        await delay(1);
                        seen.push(currentLogContext());
                    }),
                ),
            ),
        );

        expect(seen).toEqual(
            expect.arrayContaining([
                { job: "metrics-collect", computeId: "compute-1" },
                { job: "metrics-collect", computeId: "compute-2" },
            ]),
        );
    });
});
