import { type Action, toast } from "sonner";
import { toastFileProposal } from "./file-proposal-toast";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() } }));

const open = vi.fn();
beforeEach(() => vi.stubGlobal("window", { open }));
afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
});

/** The action button a toast offers, clicked. */
function clickAction(mock: typeof toast.success) {
    const action = vi.mocked(mock).mock.calls[0][1]?.action as Action;
    action.onClick({} as never);
}

it("links to the pull request Fastploy opened", () => {
    toastFileProposal(
        { status: "success", data: { kind: "pull-request", url: "https://github.com/acme/shop/pull/7", number: 7 } },
        "Merging it writes the change to fastploy.yaml.",
    );
    expect(toast.success).toHaveBeenCalledWith(
        "Pull request #7 opened",
        expect.objectContaining({
            description: "Merging it writes the change to fastploy.yaml.",
            action: expect.objectContaining({ label: "View pull request" }),
        }),
    );
    clickAction(toast.success);
    expect(open).toHaveBeenCalledWith("https://github.com/acme/shop/pull/7", "_blank", "noopener,noreferrer");
});

it("gives the reason and GitHub's editor when Fastploy cannot write to the repository", () => {
    const url = "https://github.com/acme/shop/edit/main/fastploy.yaml";
    toastFileProposal({ status: "success", data: { kind: "edit", url, reason: "The GitHub App can't write." } }, "");
    expect(toast.warning).toHaveBeenCalledWith(
        "Change fastploy.yaml on GitHub",
        expect.objectContaining({
            description: "The GitHub App can't write.",
            action: expect.objectContaining({ label: "Edit on GitHub" }),
        }),
    );
    clickAction(toast.warning);
    expect(open).toHaveBeenCalledWith(url, "_blank", "noopener,noreferrer");
});

it("shows the error when no change could be made", () => {
    toastFileProposal({ status: "error", message: "The repository is archived." }, "");
    expect(toast.error).toHaveBeenCalledWith("The repository is archived.");
    toastFileProposal({ status: "success" }, "");
    expect(toast.error).toHaveBeenLastCalledWith("Couldn't change fastploy.yaml. Try again.");
});
