import { toast } from "sonner";
import type { ServerActionResult } from "@/shared/model/server-action-error-return.model";
import { presentFailure } from "@/web/lib/api/problem-ui";

class ReportedActionError extends Error {}

const FAILED = "Could not complete the request. Try again.";

/** Shows a failure of an event handler's work; a failure Actions.run already showed is not shown twice. */
export function reportHandlerFailure(error: unknown, failureMessage = FAILED): void {
    if (error instanceof ReportedActionError) return;
    console.error(failureMessage, error);
    toast.error(failureMessage);
}

export const Actions = {
    async run<TReturnData>(action: () => Promise<ServerActionResult<unknown, TReturnData>>) {
        let result: ServerActionResult<unknown, TReturnData>;
        try {
            result = await action();
        } catch {
            const message = FAILED;
            toast.error(message);
            throw new ReportedActionError(message);
        }
        if (result.status !== "success") {
            const message = result.message ?? FAILED;
            toast.error(message);
            throw new ReportedActionError(message);
        }
        return result.data as TReturnData;
    },
    /**
     * A call through the API inside `handle`: a problem shows once as a toast and stops the operation, as a failed
     * `run` does.
     */
    async reported<T>(call: Promise<T>): Promise<T> {
        try {
            return await call;
        } catch (error) {
            const message = presentFailure(error).summary;
            toast.error(message);
            throw new ReportedActionError(message);
        }
    },
    async handle(operation: () => Promise<unknown>): Promise<void> {
        try {
            await operation();
        } catch (error) {
            if (!(error instanceof ReportedActionError)) throw error;
        }
    },
    /**
     * An event handler for async work, for props such as onClick and onSubmit that ignore what they get back. A
     * failure the action did not already show reaches the user as an error toast, and the console, instead of
     * becoming an unhandled rejection nobody sees.
     */
    handler<Args extends unknown[]>(
        operation: (...args: Args) => Promise<unknown>,
        failureMessage = FAILED,
    ): (...args: Args) => void {
        return (...args) => {
            operation(...args).catch((error: unknown) => reportHandlerFailure(error, failureMessage));
        };
    },
};
