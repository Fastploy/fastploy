import { ServerOfflineException } from "@/shared/model/service.exception.model";
import { CatchUtils } from "./catch.utils";

describe("CatchUtils", () => {
    it("can suppress expected optional-service errors", async () => {
        const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

        await expect(
            CatchUtils.resultOrUndefined(
                async () => {
                    throw new Error("service temporarily unavailable");
                },
                "optional status",
                { logError: false },
            ),
        ).resolves.toBeUndefined();
        expect(consoleError).not.toHaveBeenCalled();

        consoleError.mockRestore();
    });

    it("treats an offline Server as expected, and still reports other failures", async () => {
        const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const offline = new ServerOfflineException("The Server cannot be reached right now.");

        await expect(CatchUtils.resultOrUndefined(() => Promise.reject(offline))).resolves.toBeUndefined();
        expect(consoleError).not.toHaveBeenCalled();
        await expect(CatchUtils.resultOrUndefined(() => Promise.reject(new Error("boom")))).resolves.toBeUndefined();
        expect(consoleError).toHaveBeenCalledOnce();

        consoleError.mockRestore();
    });

    it("logs a detached failure with its context instead of leaving the rejection unhandled", async () => {
        const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const unhandled = vi.fn();
        process.on("unhandledRejection", unhandled);
        const failure = new Error("watch event failed");

        CatchUtils.detach(Promise.reject(failure), "[BuildWatch] Job event");
        CatchUtils.detach(Promise.resolve("done"), "[BuildWatch] Job event");
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(consoleError).toHaveBeenCalledExactlyOnceWith("[BuildWatch] Job event:", failure);
        expect(unhandled).not.toHaveBeenCalled();
        process.off("unhandledRejection", unhandled);
        consoleError.mockRestore();
    });
});
