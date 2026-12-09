// @vitest-environment jsdom
import { RELOAD_ON_FAILED_SCRIPT } from "./reload-on-failed-script.mjs";

const ORIGIN = "https://fastploy.example";
const CHUNK = `${ORIGIN}/assets/1__moz814_exh.js`;

/** Runs the inline script as a page load would, against a stand-in `location`, and returns its event listeners. */
function loadPage() {
    const location = { origin: ORIGIN, reload: vi.fn() };
    const addEventListener = vi.spyOn(window, "addEventListener").mockImplementation(() => undefined);
    new Function("location", RELOAD_ON_FAILED_SCRIPT)(location);
    const calls = addEventListener.mock.calls;
    addEventListener.mockRestore();
    expect(calls.map(([type, , capture]) => [type, capture])).toEqual([
        // A script's load error does not bubble, so only a listener on the capture phase hears it.
        ["error", true],
        ["load", undefined],
    ]);
    const [[, onError], [, onLoad]] = calls as unknown as [[string, (event: Event) => void], [string, () => void]];
    return {
        location,
        failed: (target: EventTarget) => onError({ target } as never),
        loaded: () => onLoad(),
    };
}

function script(src: string) {
    const element = document.createElement("script");
    element.src = src;
    return element;
}

function pageIs(readyState: DocumentReadyState) {
    Object.defineProperty(document, "readyState", { value: readyState, configurable: true });
}

describe("RELOAD_ON_FAILED_SCRIPT", () => {
    beforeEach(() => {
        sessionStorage.clear();
        pageIs("interactive");
    });
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("reloads a page once, however many of its own scripts fail before it has loaded", () => {
        const page = loadPage();
        page.failed(script(CHUNK));
        page.failed(script(`${ORIGIN}/assets/other.js`));
        expect(page.location.reload).toHaveBeenCalledOnce();
    });

    it("leaves the reloaded page as it is when its script fails again, so a script that cannot load never loops", () => {
        const first = loadPage();
        first.failed(script(CHUNK));
        // The page that asked for the reload may still finish loading before the next one replaces it.
        first.loaded();

        const reloaded = loadPage();
        reloaded.failed(script(CHUNK));
        expect(reloaded.location.reload).not.toHaveBeenCalled();
    });

    it("reloads again on a later page once the reloaded page has loaded", () => {
        const first = loadPage();
        first.failed(script(CHUNK));
        const reloaded = loadPage();
        reloaded.loaded();

        const later = loadPage();
        later.failed(script(CHUNK));
        expect(later.location.reload).toHaveBeenCalledOnce();
    });

    it("leaves a page that has finished loading, another site's script and a failed image alone", () => {
        const page = loadPage();
        page.failed(script("https://cdn.example/assets/a.js"));
        page.failed(Object.assign(document.createElement("img"), { src: `${ORIGIN}/brand/fastploy-mark.svg` }));
        pageIs("complete");
        page.failed(script(`${ORIGIN}/assets/lazy.js`));
        expect(page.location.reload).not.toHaveBeenCalled();
    });

    it("does not reload when the browser keeps no session storage to remember the reload in", () => {
        const page = loadPage();
        vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
            throw new DOMException("denied", "SecurityError");
        });
        vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
            throw new DOMException("denied", "SecurityError");
        });
        page.failed(script(CHUNK));
        expect(page.location.reload).not.toHaveBeenCalled();
        expect(() => page.loaded()).not.toThrow();
    });
});
