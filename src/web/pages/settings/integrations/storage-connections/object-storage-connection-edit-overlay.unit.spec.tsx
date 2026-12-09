import { cleanup, fireEvent, render as renderPlain, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { TooltipProvider } from "@/web/components/ui/tooltip";

const mocks = vi.hoisted(() => ({ save: vi.fn(), toast: vi.fn(), warning: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: mocks.toast, warning: mocks.warning, error: mocks.error } }));

import { createTestApi } from "@/__tests__/api-test-client";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import type { StorageConnectionView } from "@/shared/contracts/app/integrations";
import ObjectStorageConnectionEditOverlay from "./object-storage-connection-edit-overlay";

let api = createTestApi();
const render = (ui: ReactElement) => renderPlain(<TooltipProvider>{ui}</TooltipProvider>, { wrapper: api.wrapper });

const connection = {
    id: "connection-1",
    name: "Backups",
    endpoint: "https://s3.example.com",
    region: "eu-1",
    bucketName: "backups",
    usePathStyle: true,
    storageClass: null,
    managed: false,
    roleArn: null,
} satisfies StorageConnectionView;

beforeEach(() => {
    api = createTestApi();
    api.answer(appContracts.saveStorageConnection, ({ body }) => mocks.save(body) ?? {});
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

// A label with a HelpHint labels its "?" button too, so pick the field.
const field = (label: string) =>
    screen.getAllByLabelText(label).find((element) => element.tagName === "INPUT") as HTMLInputElement;
const type = (label: string, value: string) => fireEvent.change(field(label), { target: { value } });

it("adds a Storage Connection and closes once saved", async () => {
    render(
        <ObjectStorageConnectionEditOverlay>
            <button type="button">Add</button>
        </ObjectStorageConnectionEditOverlay>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(screen.getByRole("dialog", { name: "Add Storage Connection" })).toBeTruthy();
    type("Name", "Backups");
    type("Endpoint", "https://s3.example.com");
    type("Region", "eu-1");
    type("Bucket", "backups");
    fireEvent.click(screen.getByRole("button", { name: "Add Storage Connection" }));

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("Storage Connection saved"));
    expect(mocks.save).toHaveBeenCalledWith(expect.objectContaining({ name: "Backups", bucketName: "backups" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("keeps the destination fixed when editing and shows a failed save", async () => {
    mocks.save.mockReturnValue(new ApiProblem(400, { detail: "Bucket unreachable" }));
    render(
        <ObjectStorageConnectionEditOverlay target={connection}>
            <button type="button">Edit</button>
        </ObjectStorageConnectionEditOverlay>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getByRole("dialog", { name: "Edit Storage Connection" })).toBeTruthy();
    expect((screen.getByLabelText("Endpoint") as HTMLInputElement).readOnly).toBe(true);
    expect(screen.getByText("To change where data goes, add a new Storage Connection.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(mocks.error).toHaveBeenCalledWith("Bucket unreachable", expect.anything()));
    expect(mocks.save).toHaveBeenCalledWith(expect.objectContaining({ id: "connection-1" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("says which region each storage takes in a hint, and keeps storage class under Advanced", async () => {
    render(<ObjectStorageConnectionEditOverlay open onOpenChange={() => undefined} />);
    expect(screen.getByPlaceholderText("auto for R2, e.g. eu-central-1")).toBeTruthy();
    expect(screen.queryByLabelText("Storage class (optional)")).toBeNull();
    fireEvent.focus(screen.getByRole("button", { name: "More information" }));
    expect((await screen.findAllByText(/Cloudflare R2: auto\. Amazon S3: the bucket's region/)).length).toBeGreaterThan(
        0,
    );
    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    expect(screen.getByLabelText("Storage class (optional)")).toBeTruthy();
});

it("warns after saving new keys that did not reach everything that keeps a copy", async () => {
    const message = "Saved. The new keys did not reach the registry of Production yet.";
    mocks.save.mockReturnValue({ message });
    render(<ObjectStorageConnectionEditOverlay target={connection} open onOpenChange={() => undefined} />);
    type("Access key", "new-access");
    type("Secret key", "new-secret");
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(mocks.warning).toHaveBeenCalledWith(message));
    expect(mocks.toast).not.toHaveBeenCalled();
});
