/**
 * The dashboard's pages load their scripts asynchronously. When one of them fails before the page has started, React
 * never takes over: the page looks complete, but no button, menu or form does anything, and nothing says why. A
 * connection the browser drops is enough, as Chromium does with `net::ERR_NETWORK_CHANGED` while the machine's
 * network interfaces change, which a Linux machine's Docker does whenever a container starts. This reloads such a
 * page once, so its scripts load again.
 *
 * `sessionStorage` remembers the reload until the page it brought has loaded, so the reloaded page, should one of its
 * scripts fail too, stays as it is: a script that cannot load never makes the page reload in a loop. A browser that
 * keeps no session storage gets no reload at all, for the same reason.
 *
 * vite.config.mts puts it first in index.html's <head> as an inline `async` module. Inline, since a script file of its
 * own could fail to load the same way. An `async` module runs as soon as the parser reaches it, while the page's own
 * scripts are still loading; a classic inline script would first wait for the stylesheets before it, and could hear a
 * failure too late.
 */
export const RELOAD_ON_FAILED_SCRIPT = `const key = "fp-reloaded-for-failed-script";
let reloading = false;
addEventListener("error", (event) => {
    const script = event.target;
    if (document.readyState === "complete" || !(script instanceof HTMLScriptElement)) return;
    if (!script.src.startsWith(location.origin + "/assets/")) return;
    try {
        if (sessionStorage.getItem(key) !== null) return;
        sessionStorage.setItem(key, "1");
    } catch {
        return;
    }
    reloading = true;
    location.reload();
}, true);
addEventListener("load", () => {
    if (reloading) return;
    try {
        sessionStorage.removeItem(key);
    } catch {}
});`;
