import { ServerOfflineException } from "../model/service.exception.model";

export const CatchUtils = {
    async resultOrUndefined<T>(
        promiseFunc: () => Promise<T>,
        context?: string,
        options: { logError?: boolean } = {},
    ): Promise<T | undefined> {
        const promiseName = promiseFunc.name || "anonymous-promise";
        const contextInfo = context ? ` [${context}]` : "";
        try {
            return await promiseFunc();
        } catch (error) {
            const errorInfo = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
            // An offline Server is an expected state the page already shows, not an error to report.
            if (options.logError !== false && !(error instanceof ServerOfflineException)) {
                console.error(`Error in resultOrUndefined${contextInfo} (${promiseName}): ${errorInfo}`, error);
            }
            return undefined;
        }
    },

    /**
     * Fire and forget, on purpose: runs work the caller does not wait for, such as a watch event's handler or a
     * timer's tick. A failure is logged under `context` instead of becoming an unhandled rejection, which would
     * end the Node process.
     */
    detach(work: Promise<unknown>, context: string): void {
        work.catch((error: unknown) => console.error(`${context}:`, error));
    },
};
