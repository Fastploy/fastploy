import { act, render as baseRender, cleanup, fireEvent, screen } from "@testing-library/react";
import type { ComponentType, ReactElement, ReactNode } from "react";
import { createTestRouter } from "@/__tests__/router-test.utils";
import StackPlan from "./stack-plan";
import { orphansToDelete, useOrphanDeletes } from "./stack-status";
import { createTestPlan, createTestStack } from "./stack-test.fixture";

let routing = createTestRouter();
/** Renders inside a test router, as links and navigation hooks need, around the spec's own wrapper if it gives one. */
function render(ui: ReactElement, options: { wrapper?: ComponentType<{ children: ReactNode }> } = {}) {
    routing = createTestRouter();
    const Inner = options.wrapper;
    return baseRender(ui, {
        wrapper: ({ children }) => <routing.wrapper>{Inner ? <Inner>{children}</Inner> : children}</routing.wrapper>,
    });
}

const mocks = vi.hoisted(() => ({
    request: vi.fn(),
    setSecret: vi.fn(),
}));
vi.mock("@/web/lib/utils/toast.utils", () => ({
    Toast: {
        fromAction: (action: () => unknown) => action(),
        fromMutation: (run: () => Promise<unknown>) => run().catch(() => undefined),
    },
}));
type SecretInput = { params: { stackId: string }; body: { appId: string; names: string[] } & Record<string, string> };
/**
 * Setting and asking for secrets go through the API; the fakes take what the request names, and a setting answered
 * with anything but `{ status: "success" }` becomes the refusal the API throws.
 */
vi.mock("@/web/lib/api/use-api", () => ({
    useApiMutation: ({ path }: { path: string }) => ({
        mutateAsync: async ({ params, body }: SecretInput) => {
            if (path !== "/stacks/:stackId/secrets") return mocks.request(params.stackId, body.appId, body.names);
            const result = await mocks.setSecret(params.stackId, body);
            if (result?.status !== "success") throw new Error(result?.message);
        },
    }),
}));

const show = (stack = createTestStack(), canWrite = true) => render(<StackPlan stack={stack} canWrite={canWrite} />);

beforeEach(() => {
    vi.stubGlobal(
        "ResizeObserver",
        class {
            observe() {}
            unobserve() {}
            disconnect() {}
        },
    );
});
afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    useOrphanDeletes.setState({ planId: undefined, names: [] });
});

describe("StackPlan", () => {
    it("lists each service's plan under the commit it was planned from, and leaves applying to the header", () => {
        show();
        expect(screen.getByText("replicas: 1 → 2")).toBeTruthy();
        expect(screen.getByText("Changes")).toBeTruthy();
        expect(screen.getByText("Unchanged")).toBeTruthy();
        expect(screen.getByText("0123456")).toBeTruthy();
        expect(screen.queryByText("Plan")).toBeNull();
        expect(screen.queryByRole("button", { name: /Deploy Stack/ })).toBeNull();
    });

    it("says applying puts back a setting changed in the dashboard, even where the plan predates the change", () => {
        const stack = createTestStack();
        const [web, db] = stack.members;
        show(
            createTestStack({
                plan: createTestPlan({ services: [{ service: "web", action: "unchanged", changes: [] }] }),
                members: [{ ...web, overrides: [{ key: "replicas", dashboard: "2", file: "1" }] }, db],
            }),
        );
        expect(screen.getByText(/Deploying the Stack puts back the file's values/)).toBeTruthy();
        expect(screen.getByText("replicas: 2 in the dashboard, 1 in fastploy.yaml")).toBeTruthy();
        expect(screen.getByText("Changes")).toBeTruthy();
        expect(screen.queryByText("Unchanged")).toBeNull();
    });

    it("explains file problems with their lines, and applies nothing", () => {
        show(
            createTestStack({
                plan: createTestPlan({
                    status: "INVALID",
                    services: [],
                    issues: [{ message: "Unknown key: prot.", path: "services.web", line: 4 }],
                }),
            }),
        );
        expect(screen.getByText("Line 4: Unknown key: prot.")).toBeTruthy();
    });

    it("keeps the removed services chosen for deletion for the header's Deploy Stack, for that plan only", () => {
        const plan = createTestPlan({
            services: [{ service: "old-db", action: "orphaned", changes: [], hasData: true }],
        });
        show(createTestStack({ plan }));
        const choice = screen.getByLabelText("Delete it and its data when applying");
        fireEvent.click(choice);
        expect(orphansToDelete(plan.id)).toEqual(["old-db"]);
        expect(orphansToDelete("another-plan")).toEqual([]);
        fireEvent.click(choice);
        expect(orphansToDelete(plan.id)).toEqual([]);
    });

    it("sets missing secrets of a service that exists right on the plan, and says to apply for the rest", async () => {
        const plan = createTestPlan({
            missingSecrets: [
                { service: "web", names: ["STRIPE_SECRET_KEY"] },
                { service: "new-api", names: ["TOKEN"] },
            ],
        });
        mocks.setSecret.mockResolvedValue({ status: "success" });
        show(createTestStack({ plan }));
        expect(screen.queryByLabelText("TOKEN")).toBeNull();
        const input = screen.getByLabelText("STRIPE_SECRET_KEY") as HTMLInputElement;
        expect(input.type).toBe("password");
        const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
        expect(save.disabled).toBe(true);
        fireEvent.change(input, { target: { value: "sk_live_1" } });
        await act(async () => fireEvent.click(save));
        expect(mocks.setSecret).toHaveBeenCalledWith("stack-1", {
            service: "web",
            name: "STRIPE_SECRET_KEY",
            value: "sk_live_1",
        });
        expect(screen.getByText("saved")).toBeTruthy();
        expect(screen.queryByLabelText("STRIPE_SECRET_KEY")).toBeNull();
        expect(screen.getByText(/gets its values once the plan is applied/)).toBeTruthy();
    });

    it("keeps a secret that failed to save in its field, and asks someone else for the values on request", async () => {
        const plan = createTestPlan({ missingSecrets: [{ service: "web", names: ["KEY"] }] });
        mocks.setSecret.mockResolvedValue({ status: "error", message: "No." });
        mocks.request.mockResolvedValue({ id: "request-1" });
        show(createTestStack({ plan }));
        fireEvent.change(screen.getByLabelText("KEY"), { target: { value: "v" } });
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save" })));
        expect((screen.getByLabelText("KEY") as HTMLInputElement).value).toBe("v");
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Ask someone else" })));
        expect(mocks.request).toHaveBeenCalledWith("stack-1", "app-web", ["KEY"]);
        expect(routing.navigate).toHaveBeenCalledWith(
            expect.objectContaining({ href: "/variable-requests/request-1" }),
        );
    });

    it("points to Zeeli Vault when the Environment reads secrets there, and offers no apply to readers", () => {
        const plan = createTestPlan({ secretSource: "vault", missingSecrets: [{ service: "web", names: ["KEY"] }] });
        show(createTestStack({ plan }), false);
        expect(screen.getByText(/Add them to the Zeeli Vault environment linked to Production/)).toBeTruthy();
        expect(screen.queryByLabelText("KEY")).toBeNull();
        expect(screen.queryByRole("button", { name: "Ask someone else" })).toBeNull();
        expect(screen.queryByRole("checkbox")).toBeNull();
    });

    it("says when nothing is planned yet", () => {
        show(createTestStack({ plan: undefined }));
        expect(screen.getByText("Not planned yet")).toBeTruthy();
    });

    it("names blocked changes and why", () => {
        show(
            createTestStack({
                plan: createTestPlan({
                    services: [
                        { service: "db", action: "blocked", changes: [], reason: "The database volume cannot shrink." },
                        {
                            service: "edge",
                            action: "unchanged",
                            changes: [],
                            warning: "Fastploy couldn't reach 10.0.0.5:5000 to check 10.0.0.5:5000/edge:1.",
                            pull: "pulled without a Registry connection",
                        },
                    ],
                }),
            }),
        );
        expect(screen.getByText("Blocked")).toBeTruthy();
        expect(screen.getByText("The database volume cannot shrink.")).toBeTruthy();
        expect(screen.getByText("Fastploy couldn't reach 10.0.0.5:5000 to check 10.0.0.5:5000/edge:1.")).toBeTruthy();
        expect(screen.getByText("pulled without a Registry connection")).toBeTruthy();
    });

    it("says which Registry connection pulls each image service", () => {
        show(
            createTestStack({
                plan: createTestPlan({
                    services: [
                        {
                            service: "web",
                            action: "create",
                            changes: ["image ghcr.io/acme/web:1"],
                            pull: "pulled with Registry connection GHCR acme (best match)",
                        },
                        {
                            service: "proxy",
                            action: "unchanged",
                            changes: [],
                            pull: "public image, needs no Registry connection",
                        },
                    ],
                }),
            }),
        );
        expect(screen.getByText("pulled with Registry connection GHCR acme (best match)")).toBeTruthy();
        expect(screen.getByText("public image, needs no Registry connection")).toBeTruthy();
    });
});
