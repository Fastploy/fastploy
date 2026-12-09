/** The API also sends it apart as a problem's `fix`. */
export const SERVER_OFFLINE_FIX = "Check that its Servers are online, then try again.";

/** The error's own text can name internals, so it stays in the server log. */
export const UNEXPECTED_ERROR_MESSAGE = "Something failed on our side. Try again.";

export function recordedErrorMessage(error: unknown) {
    return error instanceof Error ? error.message : String(error);
}
