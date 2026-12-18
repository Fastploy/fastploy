import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { OtherAppsRead } from "./other-apps-read";

const ref = (inner: string) => ["$", "{{", inner, "}}"].join("");
const chips = () =>
    within(screen.getByRole("list", { name: "Reference variables" }))
        .getAllByRole("button")
        .map((chip) => chip.textContent);
const renderRead = (app: Parameters<typeof OtherAppsRead>[0]["app"]) =>
    render(<OtherAppsRead app={app} />, { wrapper: TooltipProvider });

afterEach(cleanup);

it("lists what a PostgreSQL database offers, POOLED_URL only while it pools", () => {
    renderRead({ id: "db-1", name: "Main DB", appType: "POSTGRES", connectionPooling: false });
    expect(chips()).toEqual(
        ["HOST", "PORT", "USER", "PASSWORD", "DATABASE", "DATABASE_URL"].map((name) => ref(`main-db.${name}`)),
    );
    cleanup();
    renderRead({ id: "db-1", name: "Main DB", appType: "POSTGRES", connectionPooling: true });
    expect(chips().at(-1)).toBe(ref("main-db.POOLED_URL"));
});

it("lists Redis's URL, and copies a reference on click", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    renderRead({ id: "cache-1", name: "cache", appType: "REDIS", connectionPooling: false });
    expect(chips()).toEqual(["HOST", "PORT", "PASSWORD", "URL"].map((name) => ref(`cache.${name}`)));
    fireEvent.click(screen.getByRole("button", { name: `Copy ${ref("cache.URL")}` }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(ref("cache.URL")));
});
