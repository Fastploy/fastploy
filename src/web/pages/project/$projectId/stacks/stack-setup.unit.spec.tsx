import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestRouter } from "@/__tests__/router-test.utils";
import type { GitHubInstallationViewModel } from "@/shared/model/github-app.model";
import StackSetup from "./stack-setup";
import { importedAppsPath, importReadiness, publicService, serviceSummary } from "./stack-setup.utils";

const mocks = vi.hoisted(() => ({
    toastError: vi.fn(),
    fromMutation: vi.fn(),
    analyze: vi.fn(),
    deployStack: vi.fn(),
    importCompose: vi.fn(),
    repositories: vi.fn(),
    branches: vi.fn(),
    files: vi.fn(),
    file: vi.fn(),
}));

let routing = createTestRouter();
vi.mock("sonner", () => ({ toast: { error: mocks.toastError, warning: vi.fn() } }));
vi.mock("@/web/lib/utils/toast.utils", () => ({ Toast: { fromMutation: mocks.fromMutation } }));

type FakeResult = { status: string; data?: unknown; message?: string };
type Input = {
    params: { projectId: string; stackId: string };
    query: Record<string, string> & { branch: string; path: string; installationId: string };
    body: {
        name: string;
        sourceYaml: string;
        envFile: string;
        draft: object;
        importId: string;
        publicServices: object;
    };
};
/** The fakes answer `{ status, data }` or `{ status, message }`; a failure becomes the problem the API would throw. */
const api = vi.hoisted(() => {
    const answer = async (result: Promise<FakeResult> | FakeResult) => {
        const { status, data, message } = await result;
        if (status !== "success") throw new Error(message ?? "refused");
        return data;
    };
    const selectionOf = ({ branch: _branch, path: _path, ...selection }: Input["query"]) => selection;
    const reads: Record<string, (input: Input) => Promise<unknown>> = {
        "/projects/:projectId/stacks/analyze": ({ params, body }) =>
            answer(mocks.analyze(params.projectId, body.name, body.sourceYaml, body.envFile)),
        "/projects/:projectId/github-repositories": ({ params, query }) =>
            answer(mocks.repositories(params.projectId, query.installationId)),
        "/projects/:projectId/stack-sources/branches": ({ params, query }) =>
            answer(mocks.branches(params.projectId, query)),
        "/projects/:projectId/stack-sources/compose-files": ({ params, query }) =>
            answer(mocks.files(params.projectId, selectionOf(query), query.branch)),
        "/projects/:projectId/stack-sources/compose-file": ({ params, query }) =>
            answer(mocks.file(params.projectId, selectionOf(query), query.branch, query.path)),
    };
    return {
        answer,
        client: { call: ({ path }: { path: string }, input: Input) => reads[path]?.(input) },
    };
});
vi.mock("@/web/lib/api/api-provider", () => ({ useApiContext: () => api }));
vi.mock("@/web/lib/api/use-api", () => ({
    useApiMutation: ({ path }: { path: string }) => ({
        isPending: false,
        mutateAsync: async ({ params, body }: Input) => {
            if (path === "/stacks/:stackId/deploy") return api.answer(mocks.deployStack(params.stackId));
            const imported = (await api.answer(
                mocks.importCompose({ projectId: params.projectId, ...body.draft }, body.importId, body.publicServices),
            )) as object;
            return { notes: [], ...imported };
        },
    }),
}));
vi.mock("@/web/components/custom/compose-editor", () => ({
    ComposeEditor: ({ value, onChange }: { value: string; onChange: (value: string) => void }) => (
        <textarea aria-label="Compose YAML" value={value} onChange={(event) => onChange(event.target.value)} />
    ),
}));
vi.mock("@/web/components/custom/environment-variable-editor", () => ({
    EnvironmentVariableEditor: ({ value, onChange }: { value: string; onChange: (value: string) => void }) => (
        <textarea aria-label="Variables editor" value={value} onChange={(event) => onChange(event.target.value)} />
    ),
}));
vi.mock("@/web/components/custom/stack-service-details", () => ({
    StackServiceIdentity: ({ service }: { service: { name: string } }) => <p>{service.name}</p>,
}));
vi.mock("@/web/components/custom/searchable-select", () => ({
    SearchableSelect: ({
        value,
        items,
        placeholder,
        onChange,
    }: {
        value: string;
        items: { value: string; label: string }[];
        placeholder: string;
        onChange: (value: string) => void;
    }) => (
        <select aria-label={placeholder} value={value} onChange={(event) => onChange(event.target.value)}>
            <option value="">{placeholder}</option>
            {items.map((item) => (
                <option key={item.value} value={item.value}>
                    {item.label}
                </option>
            ))}
        </select>
    ),
}));
vi.mock("@/web/components/ui/select", () => ({
    Select: ({
        value,
        onValueChange,
        children,
    }: {
        value: string;
        onValueChange: (value: string) => void;
        children: ReactNode;
    }) => (
        <select aria-label="Compose file" value={value} onChange={(event) => onValueChange(event.target.value)}>
            {children}
        </select>
    ),
    SelectTrigger: () => null,
    SelectValue: () => null,
    SelectContent: ({ children }: { children: ReactNode }) => <>{children}</>,
    SelectItem: ({ value, children }: { value: string; children: ReactNode }) => (
        <option value={value}>{children}</option>
    ),
}));

const success = <T,>(data: T) => Promise.resolve({ status: "success", data });
const service = (name: string, ports = [{ target: 80, published: 8080, protocol: "TCP" }]) => ({
    name,
    image: `${name}:1`,
    ports,
    dependsOn: ["db"],
    volumes: [{ source: "data", target: "/data" }],
});
const installation: GitHubInstallationViewModel = {
    id: "11111111-1111-4111-8111-111111111111",
    installationId: "1",
    accountLogin: "acme",
    accountType: "Organization",
    repositorySelection: "all",
    suspendedAt: null,
    removedAt: null,
};

beforeEach(() => {
    mocks.fromMutation.mockImplementation((run: () => Promise<unknown>) => run().catch(() => undefined));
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
    vi.unstubAllGlobals();
});

function renderSetup(githubInstallations: GitHubInstallationViewModel[] = [], initialYaml = "") {
    const onImported = vi.fn();
    routing = createTestRouter();
    render(
        <StackSetup
            projectId="project"
            environmentId="env"
            githubInstallations={githubInstallations}
            initialYaml={initialYaml}
            onImported={onImported}
        />,
        { wrapper: routing.wrapper },
    );
    return { onImported };
}

describe("importedAppsPath", () => {
    it("opens the first imported App's settings, or just the canvas", () => {
        expect(importedAppsPath("p", "e", ["a", "b"])).toBe("/p/e/a/settings");
        expect(importedAppsPath("p", "e", [])).toBe("/p/e");
    });
});

describe("import readiness", () => {
    const analysis = (issues: object[] = [], services = [service("web")]) =>
        ({ spec: { name: "s", services }, issues, sourceContentHash: "h", missingVariables: [] }) as never;
    const base = { sourceYaml: "services: {}", checking: false, hasSource: true, publicServices: [] };

    it("always says why Import is unavailable, and what it will do when it is", () => {
        expect(importReadiness({ ...base, sourceYaml: " ", analysis: undefined }).message).toBe(
            "Paste or upload a Compose file to start.",
        );
        expect(importReadiness({ ...base, checking: true, analysis: analysis() }).ready).toBe(false);
        expect(
            importReadiness({ ...base, analysis: analysis([{ severity: "ERROR", code: "X", message: "m" }]) }).message,
        ).toBe("Fix 1 problem above to import.");
        expect(importReadiness({ ...base, hasSource: false, analysis: analysis() }).message).toBe(
            "Load the Compose file from GitHub to import it.",
        );
        expect(importReadiness({ ...base, publicServices: [{ name: "web" }], analysis: analysis() })).toEqual({
            ready: true,
            message: "1 App ready to import.",
        });
    });

    it("waits for a valid listening port on a public service without Compose ports", () => {
        for (const port of [0, 65_536, 80.5, Number.NaN]) {
            expect(
                importReadiness({ ...base, publicServices: [{ name: "worker", port }], analysis: analysis() }),
            ).toEqual({
                ready: false,
                message: "Enter the port worker listens on, from 1 to 65535.",
            });
        }
        expect(
            importReadiness({ ...base, publicServices: [{ name: "worker", port: 3000 }], analysis: analysis() }).ready,
        ).toBe(true);
    });

    it("sends a listening port only for services without Compose ports", () => {
        expect(publicService(service("web") as never, "3000")).toEqual({ name: "web" });
        expect(publicService(service("worker", []) as never, "3000")).toEqual({ name: "worker", port: 3000 });
    });

    it("explains a published port instead of dropping it silently", () => {
        expect(serviceSummary(service("web") as never)).toBe(
            "Listens on 80 (Compose published it as 8080) · Starts after db · 1 Volume",
        );
        expect(serviceSummary({ ...service("worker", []), dependsOn: [], volumes: [] } as never)).toBe(
            "Background worker",
        );
    });
});

/** The editor is checked 500 ms after the last change, like a linter. */
async function settle() {
    await act(async () => {
        await vi.advanceTimersByTimeAsync(600);
    });
}

describe("StackSetup", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("checks pasted Compose as it changes and imports it with the chosen public domains", async () => {
        mocks.analyze.mockReturnValue(
            success({
                spec: { name: "shop", services: [service("web")] },
                issues: [{ code: "PORT_REMAPPED", severity: "WARNING", message: "Port changed", serviceName: "web" }],
                missingVariables: [],
            }),
        );
        mocks.importCompose.mockReturnValue(success({ appIds: ["web-app"] }));
        const { onImported } = renderSetup();
        fireEvent.click(screen.getByRole("button", { name: "Use example" }));
        expect((screen.getByLabelText("Compose YAML") as HTMLTextAreaElement).value).toContain("nginx:1.27-alpine");
        fireEvent.change(screen.getByLabelText("Stack name"), { target: { value: "shop" } });
        await settle();
        expect(mocks.analyze).toHaveBeenLastCalledWith("project", "shop", expect.stringContaining("services:"), "");
        expect(screen.getByText("1 service found")).toBeTruthy();
        expect(screen.getByText("web: Port changed")).toBeTruthy();
        expect(
            screen.getByText("Listens on 80 (Compose published it as 8080) · Starts after db · 1 Volume"),
        ).toBeTruthy();
        const publicUrl = screen.getByRole("switch", { name: "Public domain" });
        expect(publicUrl.getAttribute("aria-checked")).toBe("true");
        expect(screen.getByText("1 App ready to import.")).toBeTruthy();

        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Import 1 App" })));
        expect(mocks.importCompose).toHaveBeenCalledWith(
            expect.objectContaining({ projectId: "project", environmentId: "env", name: "shop" }),
            expect.any(String),
            [{ name: "web" }],
        );
        expect(onImported).toHaveBeenCalledWith(["web-app"]);
        expect(routing.navigate).toHaveBeenCalledWith(
            expect.objectContaining({
                href: "/project/env/web-app/settings",
                resetScroll: false,
            }),
        );
    });

    it("keeps a service private when its public domain is switched off, and names the Stack when left empty", async () => {
        mocks.analyze.mockReturnValue(
            success({ spec: { name: "compose", services: [service("web")] }, issues: [], missingVariables: [] }),
        );
        mocks.importCompose.mockReturnValue(success({ appIds: ["web-app"] }));
        renderSetup([], "services: { web: {} }");
        await settle();
        expect(mocks.analyze).toHaveBeenLastCalledWith("project", "compose", "services: { web: {} }", "");
        fireEvent.click(screen.getByRole("switch", { name: "Public domain" }));
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Import 1 App" })));
        expect(mocks.importCompose).toHaveBeenCalledWith(
            expect.objectContaining({ name: "compose" }),
            expect.any(String),
            [],
        );
    });

    it("asks for the listening port of a public service without Compose ports", async () => {
        mocks.analyze.mockReturnValue(
            success({ spec: { name: "compose", services: [service("worker", [])] }, issues: [], missingVariables: [] }),
        );
        mocks.importCompose.mockReturnValue(success({ appIds: ["worker-app"] }));
        renderSetup([], "services: {}");
        await settle();
        const publicUrl = screen.getByRole("switch", { name: "Public domain" });
        expect(publicUrl.getAttribute("aria-checked")).toBe("false");
        expect(screen.queryByLabelText("Port")).toBeNull();

        fireEvent.click(publicUrl);
        const port = screen.getByLabelText("Port") as HTMLInputElement;
        expect(port.value).toBe("80");
        fireEvent.change(port, { target: { value: "" } });
        expect(screen.getByText("Enter the port worker listens on, from 1 to 65535.")).toBeTruthy();
        expect(screen.getByRole("button", { name: "Import 1 App" }).hasAttribute("disabled")).toBe(true);

        fireEvent.change(port, { target: { value: "3000" } });
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Import 1 App" })));
        expect(mocks.importCompose).toHaveBeenCalledWith(expect.anything(), expect.any(String), [
            { name: "worker", port: 3000 },
        ]);
    });

    it("offers Deploy on the import toast for the new Stack", async () => {
        mocks.analyze.mockReturnValue(
            success({ spec: { name: "compose", services: [service("web")] }, issues: [], missingVariables: [] }),
        );
        mocks.importCompose.mockReturnValue(success({ stackId: "stack-1", appIds: ["web-app"] }));
        renderSetup([], "services: {}");
        await settle();
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Import 1 App" })));
        const [, message, , options] = mocks.fromMutation.mock.calls[0];
        expect(message).toBe("Apps imported");
        const deploy = options.action({ stackId: "stack-1", appIds: ["web-app"], notes: [] });
        expect(deploy.label).toBe("Deploy");
        mocks.deployStack.mockReturnValue({ status: "success" });
        await act(async () => deploy.onClick());
        expect(mocks.fromMutation).toHaveBeenLastCalledWith(expect.any(Function), "Deployment started");
        expect(mocks.deployStack).toHaveBeenCalledWith("stack-1");
    });

    it("shows Compose problems under the editor and says why Import waits", async () => {
        mocks.analyze.mockReturnValue(
            success({
                spec: { name: "compose", services: [service("a")] },
                issues: [{ code: "INVALID_YAML", severity: "ERROR", message: "Line 4: fix the indentation." }],
                missingVariables: ["APP_SECRET"],
            }),
        );
        renderSetup([], "services: {}");
        await settle();
        expect(screen.getByText("Line 4: fix the indentation.")).toBeTruthy();
        expect(screen.getByText("Fix 1 problem above to import.")).toBeTruthy();
        expect(screen.getByRole("button", { name: "Import 1 App" }).hasAttribute("disabled")).toBe(true);
        expect(screen.getByText("APP_SECRET")).toBeTruthy();
        expect(screen.getByText(/Add below or keep the file's default\./)).toBeTruthy();
    });

    it("stays put when the import fails", async () => {
        mocks.analyze.mockReturnValue(
            success({ spec: { name: "compose", services: [service("web")] }, issues: [], missingVariables: [] }),
        );
        mocks.importCompose.mockResolvedValue({ status: "error", message: "No" });
        renderSetup([], "services: {}");
        await settle();
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Import 1 App" })));
        expect(routing.navigate).not.toHaveBeenCalled();
        expect(screen.getByRole("button", { name: "Import 1 App" }).hasAttribute("disabled")).toBe(false);
    });

    it("reads an uploaded Compose file and edits variables", async () => {
        vi.useRealTimers();
        renderSetup();
        const upload = screen.getByLabelText("Upload file");
        const tooBig = new File(["x"], "compose.yaml");
        Object.defineProperty(tooBig, "size", { value: 300_000 });
        await act(async () => fireEvent.change(upload, { target: { files: [tooBig] } }));
        expect(mocks.toastError).toHaveBeenCalledWith("Compose files must be smaller than 256 KB.");

        const broken = new File(["x"], "compose.yaml");
        broken.text = () => Promise.reject(new Error("unreadable"));
        await act(async () => fireEvent.change(upload, { target: { files: [broken] } }));
        expect(mocks.toastError).toHaveBeenCalledWith("Could not read the Compose file.");

        await act(async () => fireEvent.change(upload, { target: { files: [new File(["services: {}"], "c.yml")] } }));
        await waitFor(() =>
            expect((screen.getByLabelText("Compose YAML") as HTMLTextAreaElement).value).toBe("services: {}"),
        );
        fireEvent.change(upload, { target: { files: [] } });
        fireEvent.change(screen.getByLabelText("Variables editor"), { target: { value: "APP_ENV=prod" } });
        expect((screen.getByLabelText("Variables editor") as HTMLTextAreaElement).value).toBe("APP_ENV=prod");
    });

    it("asks to connect GitHub before reading from a repository", () => {
        renderSetup();
        fireEvent.click(screen.getByRole("radio", { name: "From GitHub" }));
        expect(screen.getByRole("link", { name: "Settings → Integrations" }).getAttribute("href")).toBe(
            "/settings/integrations",
        );
        fireEvent.click(screen.getByRole("radio", { name: "Paste or upload" }));
        expect(screen.queryByRole("link", { name: "Settings → Integrations" })).toBeNull();
    });

    it("loads Compose from a GitHub repository's default branch and first Compose file", async () => {
        vi.useRealTimers();
        mocks.repositories.mockReturnValue(
            success([
                { id: "r1", owner: "acme", name: "shop", fullName: "acme/shop", private: false, defaultBranch: "main" },
            ]),
        );
        mocks.branches.mockReturnValue(success(["dev", "main"]));
        mocks.files.mockReturnValueOnce(success(["compose.yaml", "deploy/compose.yml"])).mockReturnValue(success([]));
        mocks.file.mockReturnValue(
            success({ content: "services: { web: {} }", path: "compose.yaml", commitSha: "0123456789abcdef" }),
        );
        renderSetup([installation, { ...installation, id: "suspended", suspendedAt: new Date(0) }]);
        fireEvent.click(screen.getByRole("radio", { name: "From GitHub" }));
        expect(screen.getAllByRole("option", { name: "acme" })).toHaveLength(1);

        await act(async () =>
            fireEvent.change(screen.getByLabelText("Select account"), { target: { value: installation.id } }),
        );
        expect(mocks.repositories).toHaveBeenCalledWith("project", installation.id);
        await act(async () =>
            fireEvent.change(screen.getByLabelText("Select repository"), { target: { value: "r1" } }),
        );
        const selection = {
            githubAppInstallationId: installation.id,
            githubRepositoryId: "r1",
            githubRepositoryOwner: "acme",
            githubRepositoryName: "shop",
        };
        expect(mocks.branches).toHaveBeenCalledWith("project", selection);
        expect(mocks.files).toHaveBeenCalledWith("project", selection, "main");
        expect(mocks.file).toHaveBeenCalledWith("project", selection, "main", "compose.yaml");
        await waitFor(() =>
            expect((screen.getByLabelText("Compose YAML") as HTMLTextAreaElement).value).toBe("services: { web: {} }"),
        );
        expect(screen.getByText("0123456")).toBeTruthy();
        expect((screen.getByLabelText("Stack name") as HTMLInputElement).placeholder).toBe("shop");

        await act(async () =>
            fireEvent.change(screen.getByLabelText("Compose file"), { target: { value: "deploy/compose.yml" } }),
        );
        expect(mocks.file).toHaveBeenLastCalledWith("project", selection, "main", "deploy/compose.yml");

        await act(async () => fireEvent.change(screen.getByLabelText("Select branch"), { target: { value: "dev" } }));
        expect(mocks.files).toHaveBeenLastCalledWith("project", selection, "dev");
        const path = screen.getByPlaceholderText("compose.yaml");
        expect((path as HTMLInputElement).value).toBe("compose.yaml");
        fireEvent.change(path, { target: { value: "stack.yaml" } });
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Load Compose file" })));
        expect(mocks.file).toHaveBeenLastCalledWith("project", selection, "dev", "stack.yaml");
    });

    it("keeps an empty branch list without looking for files", async () => {
        vi.useRealTimers();
        mocks.repositories.mockReturnValue(
            success([
                { id: "r1", owner: "acme", name: "shop", fullName: "acme/shop", private: false, defaultBranch: "main" },
            ]),
        );
        mocks.branches.mockReturnValue(success([]));
        renderSetup([installation]);
        fireEvent.click(screen.getByRole("radio", { name: "From GitHub" }));
        await act(async () =>
            fireEvent.change(screen.getByLabelText("Select account"), { target: { value: installation.id } }),
        );
        await act(async () =>
            fireEvent.change(screen.getByLabelText("Select repository"), { target: { value: "r1" } }),
        );
        expect(mocks.files).not.toHaveBeenCalled();
        await act(async () => fireEvent.change(screen.getByLabelText("Select repository"), { target: { value: "" } }));
        expect(mocks.branches).toHaveBeenCalledTimes(1);
    });
});
