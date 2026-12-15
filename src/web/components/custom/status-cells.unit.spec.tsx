import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { BuildJobStatus } from "@/shared/model/build-job";
import BuildStatusBadge from "./build-status-badge";
import CenteredPage from "./centered-page";
import { GitCommitCell } from "./git-commit-cell";

function badgeFor(status: BuildJobStatus, deploymentFailed?: boolean) {
    return <BuildStatusBadge deploymentFailed={deploymentFailed}>{status}</BuildStatusBadge>;
}

afterEach(cleanup);

describe("BuildStatusBadge", () => {
    it("says Queued, Building and Built, and spins only while a build is in progress", () => {
        render(badgeFor("RUNNING"));
        const badge = screen.getByText("Building");
        expect(badge.className).toContain("bg-accent-soft");
        expect(badge.querySelector(".animate-spin")).toBeTruthy();
        cleanup();
        render(badgeFor("PENDING"));
        expect(screen.getByText("Queued").querySelector(".animate-spin")).toBeTruthy();
        cleanup();
        render(badgeFor("SUCCEEDED"));
        expect(screen.getByText("Built").querySelector(".animate-spin")).toBeNull();
    });

    it("shows a succeeded build as failed when its deployment failed", () => {
        render(badgeFor("SUCCEEDED", true));
        const badge = screen.getByText("Failed");
        expect(badge.className).toContain("bg-danger-soft");
        expect(badge.querySelector(".rounded-full, .animate-spin")).toBeNull();
    });

    it("falls back to Unknown for a status it has no label for", () => {
        render(badgeFor("ARCHIVED" as BuildJobStatus));
        expect(screen.getByText("Unknown")).toBeTruthy();
    });
});

describe("GitCommitCell", () => {
    it("shows a dash without commit details", () => {
        render(<GitCommitCell commit={null} message={undefined} />);
        expect(screen.getByText("—")).toBeTruthy();
    });

    it("shortens the commit and keeps the full message in its title", () => {
        render(<GitCommitCell commit="0123456789abcdef" message="Fix login" />);
        expect(screen.getByText("0123456")).toBeTruthy();
        expect(screen.getByText("Fix login").getAttribute("title")).toBe("Fix login");
    });

    it("copies the full commit SHA from its short form", async () => {
        const writeText = vi.fn().mockResolvedValue(undefined);
        vi.stubGlobal("navigator", { clipboard: { writeText } });
        render(<GitCommitCell commit="0123456789abcdef" />);
        fireEvent.click(screen.getByRole("button", { name: "Copy commit SHA" }));
        await waitFor(() => expect(writeText).toHaveBeenCalledWith("0123456789abcdef"));
        vi.unstubAllGlobals();
    });

    it("shows whichever of commit or message it has", () => {
        const { rerender } = render(<GitCommitCell commit="0123456789abcdef" />);
        expect(screen.getByText("0123456")).toBeTruthy();
        rerender(<GitCommitCell message="Manual deploy" />);
        expect(screen.getByText("Manual deploy")).toBeTruthy();
        expect(screen.queryByText("0123456")).toBeNull();
    });
});

function PageIcon({ className }: { className?: string }) {
    return <svg className={className} aria-label="Page icon" />;
}

describe("CenteredPage", () => {
    it("shows a title and content without a mark or description", () => {
        const { container } = render(<CenteredPage title="Nothing here">Go back</CenteredPage>);
        expect(screen.getByRole("heading", { name: "Nothing here" })).toBeTruthy();
        expect(screen.getByText("Go back")).toBeTruthy();
        expect(container.querySelector(".size-12")).toBeNull();
        expect(container.querySelector("p")).toBeNull();
    });

    it("draws the icon in the mark, and prefers a custom mark over it", () => {
        const { rerender } = render(
            <CenteredPage title="Invite" description="Join the team" icon={PageIcon} className="custom" />,
        );
        expect(screen.getByLabelText("Page icon").getAttribute("class")).toBe("size-5");
        expect(screen.getByText("Join the team")).toBeTruthy();
        rerender(<CenteredPage title="Invite" icon={PageIcon} mark={<span>Logo</span>} />);
        expect(screen.getByText("Logo")).toBeTruthy();
        expect(screen.queryByLabelText("Page icon")).toBeNull();
    });
});
