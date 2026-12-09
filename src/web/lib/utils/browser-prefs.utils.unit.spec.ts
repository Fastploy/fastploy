import { displayTimeZone, readSidebarPrefs, readTimeZonePrefs } from "./browser-prefs.utils";

const cookies = (values: Record<string, string>) => ({
    get: (name: string) => (name in values ? { value: values[name] } : undefined),
});

it("reads the remembered width and fold, and defaults to an open sidebar", () => {
    expect(readSidebarPrefs(cookies({ "fp-sidebar-width": "300", "fp-sidebar-collapsed": "1" }))).toEqual({
        width: 300,
        collapsed: true,
    });
    expect(readSidebarPrefs(cookies({ "fp-sidebar-width": "wide" }))).toEqual({ width: 0, collapsed: false });
});

it("shows times in the browser's zone by default, and in UTC when picked or before the zone is known", () => {
    const local = readTimeZonePrefs(cookies({ "fp-local-zone": "Europe/Paris" }));
    expect(local).toEqual({ choice: "local", localZone: "Europe/Paris" });
    expect(displayTimeZone(local)).toBe("Europe/Paris");
    expect(
        displayTimeZone(readTimeZonePrefs(cookies({ "fp-local-zone": "Europe/Paris", "fp-time-zone": "utc" }))),
    ).toBe("UTC");
    expect(displayTimeZone(readTimeZonePrefs(cookies({})))).toBe("UTC");
    // A zone the browser could not have sent is ignored rather than breaking every date on the page.
    expect(readTimeZonePrefs(cookies({ "fp-local-zone": "Mars/Olympus" })).localZone).toBeUndefined();
});
