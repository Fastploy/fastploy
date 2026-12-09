import { toast } from "sonner";
import type { FileProposal } from "@/shared/model/file-proposal.model";
import type { ServerActionResult } from "@/shared/model/server-action-error-return.model";

const open = (url: string) => () => window.open(url, "_blank", "noopener,noreferrer");

/**
 * Says what became of a change to fastploy.yaml: the pull request Fastploy opened, or, when its GitHub App
 * cannot write to the repository, why not and a link to edit the file on GitHub.
 */
export function toastFileProposal(result: ServerActionResult<unknown, FileProposal>, merged: string) {
    const proposal = result.data;
    if (result.status !== "success" || !proposal) {
        toast.error(result.message ?? "Couldn't change fastploy.yaml. Try again.");
        return;
    }
    if (proposal.kind === "pull-request") {
        toast.success(`Pull request #${proposal.number} opened`, {
            description: merged,
            action: { label: "View pull request", onClick: open(proposal.url) },
            duration: 15_000,
        });
        return;
    }
    toast.warning("Change fastploy.yaml on GitHub", {
        description: proposal.reason,
        action: { label: "Edit on GitHub", onClick: open(proposal.url) },
        duration: 30_000,
    });
}
