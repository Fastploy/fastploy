const mocks = vi.hoisted(() => ({ table: vi.fn() }));
vi.mock("@/web/components/breadcrumbs-setter", () => ({ default: () => null }));
vi.mock("../../operator-tables", () => ({
    OperationsTable: ({ data, pager }: { data: unknown[]; pager: { text: string; actions?: unknown } }) => {
        mocks.table(data, pager.text);
        return pager.actions ?? null;
    },
}));

import { cleanup } from "@testing-library/react";
import { consoleHtml } from "@/__tests__/operator-console-test.utils";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { appContracts } from "@/shared/contracts/app";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import OperatorOperationsPage from "./page";

const row = {
    id: "ad-1",
    kind: "Deployment",
    resource: "Web",
    resourceId: "app-web",
    organization: "Acme",
    status: "APPLIED",
    errorMessage: null,
    trigger: "PUSH",
    createdAt: new Date("2020-01-01T00:00:00Z"),
};

/** The page at `?before=`, with what the operations read answers; also what the page asked for. */
async function render(before: string | undefined, answer: { rows: unknown[]; nextCursor: string | null }) {
    const Routing = createTestRouter(`/operator/operations${before ? `?before=${before}` : ""}`).wrapper;
    const asked: unknown[] = [];
    const html = await consoleHtml(
        <Routing>
            <TooltipProvider>
                <OperatorOperationsPage />
            </TooltipProvider>
        </Routing>,
        (api) =>
            api.answer(appContracts.listOperatorOperations, ({ query }: { query: unknown }) => {
                asked.push(query);
                return answer;
            }),
    );
    return { html, asked };
}

beforeEach(() => vi.clearAllMocks());

it("lists the page's operations in one table", async () => {
    const { html } = await render(undefined, { rows: [row], nextCursor: null });
    expect(html).toContain('<span class="op-title">Operations</span>');
    await vi.waitFor(() =>
        expect(mocks.table).toHaveBeenLastCalledWith(
            [expect.objectContaining({ id: "ad-1" })],
            "The newest 1 operation",
        ),
    );
    expect(html).not.toContain('aria-label="Operations pages"');
});

it("pages through one time-ordered list with links to older operations and back to the newest", async () => {
    let page = await render(undefined, { rows: [row], nextCursor: "cursor-2" });
    expect(page.asked).toEqual([{}]);
    await vi.waitFor(() => expect(document.body.innerHTML).toContain('href="/operator/operations?before=cursor-2"'));
    expect(document.body.innerHTML).not.toContain(">Newest<");
    cleanup();

    page = await render("cursor-2", { rows: [row], nextCursor: null });
    expect(page.asked).toEqual([{ before: "cursor-2" }]);
    await vi.waitFor(() => expect(document.body.innerHTML).toContain('href="/operator/operations"'));
    expect(document.body.innerHTML).not.toContain(">Older<");
});
