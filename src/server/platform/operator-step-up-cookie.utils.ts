export const OPERATOR_STEP_UP_COOKIE = "fastploy.operator.step-up";

/** Only the operator routes of `/api/app` read or spend the grant. */
const COOKIE_PATH = "/api/app/operator";
const OPERATOR_STEP_UP_TTL_SECONDS = 120;

export const CLEARED_STEP_UP_COOKIE = `${OPERATOR_STEP_UP_COOKIE}=; Path=${COOKIE_PATH}; Max-Age=0; HttpOnly; Secure; SameSite=Strict`;

/** `Secure` whenever the request came over HTTPS. */
export function stepUpCookie(grant: string, requestUrl: string) {
    const secure = new URL(requestUrl).protocol === "https:" ? "; Secure" : "";
    return `${OPERATOR_STEP_UP_COOKIE}=${grant}; Path=${COOKIE_PATH}; Max-Age=${OPERATOR_STEP_UP_TTL_SECONDS}; HttpOnly; SameSite=Strict${secure}`;
}
