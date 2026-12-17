import { fireEvent, screen, waitFor } from "@testing-library/react";

vi.mock("@/web/components/breadcrumbs-setter", () => ({ default: () => null }));

import { renderConsole } from "@/__tests__/operator-console-test.utils";
import { appContracts } from "@/shared/contracts/app";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import OperatorDependenciesPage from "./page";

/** The page's markup once the dependencies loaded; `api` shows what it sent. */
async function render(dependencies: unknown[]) {
    const { api, view } = renderConsole(
        <TooltipProvider>
            <OperatorDependenciesPage />
        </TooltipProvider>,
        {
            answer: (fake) => {
                fake.answer(appContracts.listOperatorDependencies, dependencies);
                fake.answer(appContracts.checkDependencies, {});
            },
        },
    );
    await waitFor(() => expect(view.container.querySelector("h2")).toBeTruthy());
    const facts = [...view.container.querySelectorAll(".sub .op-dots > span > span")].map((fact) => fact.textContent);
    return { api, view, facts, html: view.container.innerHTML };
}
/** Picks a dependency's row, which shows it in the pane (and under its row on a narrow page). */
const pick = (name: string) => fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${name}`) }));

const base = {
    pinnedIn: "setup/server-bundle/bundle.base.json",
    releasesPage: "https://github.com/containerd/containerd/releases",
};
const checkedAt = new Date(Date.now() - 2 * 60 * 60_000).toISOString();

function release(tag: string, extra: Partial<{ notes: string; security: boolean }> = {}) {
    return { tag, publishedAt: "2026-09-24T10:00:00Z", url: `https://github.com/r/${tag}`, security: false, ...extra };
}

const containerd = {
    ...base,
    id: "containerd",
    name: "containerd",
    group: "Server runtime",
    purpose: "Runs the containers on every Server",
    current: "v2.4.3",
    checkedAt,
    update: "MINOR",
    agentPrompt: "Update containerd in Fastploy from v2.4.3 to v2.5.0.",
    newer: [
        release("v2.5.0", {
            notes: "<!-- v2.5.0 -->\n# containerd v2.5.0\n\nFixes CVE-2026-11111 in the <b>shim</b>.",
            security: true,
        }),
        release("v2.4.4"),
    ],
};
const kamalProxy = {
    ...base,
    id: "kamal-proxy",
    name: "kamal-proxy",
    group: "Server runtime",
    purpose: "The upstream of fastploy-proxy",
    current: "v0.10.3",
    checkedAt,
    update: "CURRENT",
    newer: [],
    agentPrompt: null,
};
const buildkit = {
    ...base,
    id: "buildkit",
    name: "BuildKit",
    group: "Builds and registry",
    purpose: "Builds images on Compute",
    current: "v0.33.0",
    error: "Upstream limits how often it is asked. Check again later.",
};

it("lists each dependency against upstream and opens the one with a security fix first", async () => {
    const { html, facts } = await render([containerd, kamalProxy, buildkit]);

    expect(html).toContain('<span class="op-title">Dependencies</span>');
    expect(facts).toEqual([
        "1 of 3 have newer releases",
        "1 with security fixes",
        "1 not checked",
        "Checked 2 hours ago",
    ]);
    expect(html).toContain("v2.4.3");
    expect(html).toContain("Minor release");
    expect(html).toContain("Security");
    expect(html).toContain("Current");
    expect(html).toContain("Not checked");
    expect(screen.getByRole("button", { name: /^containerd/ }).getAttribute("aria-expanded")).toBe("true");
    expect(html).toContain('aria-label="Copy agent prompt"');
    expect(html).toContain('href="https://github.com/r/v2.5.0"');
    // Notes render as text: upstream HTML never becomes markup, and the HTML comment is dropped.
    expect(html).toContain("Fixes CVE-2026-11111 in the &lt;b&gt;shim&lt;/b&gt;.");
    expect(html).not.toContain("v2.5.0 --");
    // A heading becomes a bold line, so a heading that holds a link never nests one link in another.
    expect(html).toContain(">containerd v2.5.0</strong>");
    expect(html).not.toContain("<h1 id=");
    // A group with no dependencies has no section.
    expect(html).not.toContain(">Databases</h2>");
});

it("shows the one picked: the newest release, or why upstream couldn't be checked", async () => {
    const { view } = await render([containerd, kamalProxy, buildkit]);
    pick("kamal-proxy");
    expect(view.container.querySelector("#dependency-pane")?.textContent).toContain("v0.10.3 is the newest release.");
    pick("BuildKit");
    expect(view.container.querySelector("#dependency-pane")?.textContent).toContain(
        "Couldn't check upstream: Upstream limits how often it is asked.",
    );
    expect(screen.getByRole("button", { name: /^kamal-proxy/ }).getAttribute("aria-expanded")).toBe("false");
});

it("says so when every checked dependency is current", async () => {
    const { facts } = await render([kamalProxy]);
    expect(facts).toEqual(["1 of 1 on their newest release", "Checked 2 hours ago"]);
});

it("leaves out when it checked if nothing could be checked", async () => {
    const { facts } = await render([buildkit]);
    expect(facts).toEqual(["0 of 1 on their newest release", "1 not checked"]);
});

it("asks upstream again with Check now", async () => {
    const { api } = await render([kamalProxy]);
    fireEvent.click(screen.getByRole("button", { name: "Check now" }));
    await waitFor(() =>
        expect(api.calls.filter(({ contract }) => contract === appContracts.checkDependencies)).toHaveLength(1),
    );
});
