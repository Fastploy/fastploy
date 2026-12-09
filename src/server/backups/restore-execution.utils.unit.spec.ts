import { tryWithSessionLock, withSessionLock } from "../utils/pg-lock.utils";
import { withFreeRestoreLock, withRestoreLock } from "./restore-execution.utils";

describe("Restore locks", () => {
    it("has the worker wait for the Restore's step under way", async () => {
        await expect(withRestoreLock("restore-1", async () => "done")).resolves.toBe("done");
        expect(withSessionLock).toHaveBeenCalledWith("fastploy:restore:restore-1", expect.any(Function));
    });

    it("answers a request at once that the Restore is busy while another step of it runs", async () => {
        await expect(withFreeRestoreLock("restore-1", async () => "done")).resolves.toBe("done");
        vi.mocked(tryWithSessionLock).mockResolvedValueOnce({ held: false });
        const operation = vi.fn();

        await expect(withFreeRestoreLock("restore-1", operation)).rejects.toThrow(
            "This Restore is changing right now. Try again in a moment.",
        );
        expect(operation).not.toHaveBeenCalled();
        expect(tryWithSessionLock).toHaveBeenLastCalledWith("fastploy:restore:restore-1", operation);
    });
});
