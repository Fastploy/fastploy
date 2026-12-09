import { toast } from "sonner";
import { Actions, reportHandlerFailure } from "./actions.utils";

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
describe("UI action failure boundary", () => {
    beforeEach(() => vi.clearAllMocks());
    it("reports expected failures once and stops the success continuation", async () => {
        const success = vi.fn();
        await expect(
            Actions.handle(async () => {
                await Actions.run(async () => ({ status: "error", message: "Compute is in use." }));
                success();
            }),
        ).resolves.toBeUndefined();
        expect(success).not.toHaveBeenCalled();
        expect(toast.error).toHaveBeenCalledExactlyOnceWith("Compute is in use.");
    });
    it("handles transport failure without exposing private server details", async () => {
        await expect(
            Actions.handle(() =>
                Actions.run(async () => {
                    throw new Error("Private server details");
                }),
            ),
        ).resolves.toBeUndefined();
        expect(toast.error).toHaveBeenCalledExactlyOnceWith("Could not complete the request. Try again.");
    });
    it("does not swallow programming errors outside the action request", async () => {
        await expect(
            Actions.handle(async () => {
                throw new TypeError("Bug");
            }),
        ).rejects.toThrow("Bug");
    });
    describe("handler", () => {
        const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

        it("passes the event's arguments on and returns nothing to the caller", async () => {
            const operation = vi.fn(async (_value: string) => undefined);

            const result = Actions.handler(operation)("checked");
            await settle();

            expect(result).toBeUndefined();
            expect(operation).toHaveBeenCalledExactlyOnceWith("checked");
            expect(toast.error).not.toHaveBeenCalled();
        });

        it("shows an unexpected failure as an error toast and logs it", async () => {
            const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
            const failure = new TypeError("Bug");

            Actions.handler(async () => {
                throw failure;
            })();
            await settle();

            expect(toast.error).toHaveBeenCalledExactlyOnceWith("Could not complete the request. Try again.");
            expect(consoleError).toHaveBeenCalledWith("Could not complete the request. Try again.", failure);
            consoleError.mockRestore();
        });

        it("uses the caller's words for a failure", async () => {
            vi.spyOn(console, "error").mockImplementation(() => undefined);

            Actions.handler(() => Promise.reject(new Error("denied")), "Couldn't copy. Copy it by hand.")();
            await settle();

            expect(toast.error).toHaveBeenCalledExactlyOnceWith("Couldn't copy. Copy it by hand.");
        });

        it("does not show a failure the action already reported a second time", async () => {
            Actions.handler(() => Actions.run(async () => ({ status: "error", message: "Compute is in use." })))();
            await settle();

            expect(toast.error).toHaveBeenCalledExactlyOnceWith("Compute is in use.");
        });
    });
    describe("reportHandlerFailure", () => {
        it("shows any other failure", () => {
            vi.spyOn(console, "error").mockImplementation(() => undefined);

            reportHandlerFailure(new Error("boom"), "Could not save.");

            expect(toast.error).toHaveBeenCalledExactlyOnceWith("Could not save.");
        });
    });
});
