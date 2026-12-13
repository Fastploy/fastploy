import { deployButton } from "./deploy-button.utils";

const image = { sourceType: "CONTAINER", gitBranch: null, containerImageSource: "n8nio/n8n:2.42.7" };
const git = { sourceType: "GITHUB", gitBranch: "main", containerImageSource: null };
const running = "235be0d".padEnd(40, "0");
const newer = "9f8e7d6".padEnd(40, "1");

describe("deployButton", () => {
    it("deploys an App that never ran", () => {
        expect(deployButton(image, false, { changes: ["New App"] })).toEqual({
            label: "Deploy",
            description: "Runs n8nio/n8n:2.42.7.",
        });
        expect(deployButton(git, false)).toEqual({ label: "Deploy", description: "Builds main and runs it." });
    });

    it("deploys an App whose every deploy failed as a first Deploy, not as changes", () => {
        expect(deployButton(image, true, { changes: ["New App", "Last deploy failed"] })).toEqual({
            label: "Deploy",
            description: "Runs n8nio/n8n:2.42.7.",
        });
    });

    it("deploys changes, naming them, when settings changed since the running Deployment", () => {
        expect(deployButton(image, true, { changes: ["Variables", "Scale", "Last deploy failed"] })).toEqual({
            label: "Deploy changes",
            description: "Changed since the running Deployment: Variables, Scale.",
        });
        expect(deployButton(git, true, { changes: ["Health Checks"] }).label).toBe("Deploy changes");
    });

    it("says changed settings keep the running commit, and a changed source does not", () => {
        expect(deployButton(git, true, { changes: ["Variables"], runningCommit: running, branchHead: newer })).toEqual({
            label: "Deploy changes",
            description:
                "Changed since the running Deployment: Variables. Keeps the running commit 235be0d; Rebuild and deploy takes the newest on main.",
        });
        expect(deployButton(git, true, { changes: ["Source", "Variables"], runningCommit: running }).description).toBe(
            "Changed since the running Deployment: Source, Variables.",
        );
    });

    it("redeploys an image App's image when nothing changed, a failed last deploy included", () => {
        const redeploy = { label: "Redeploy", description: "Runs n8nio/n8n:2.42.7 again with the current settings." };
        expect(deployButton(image, true, { changes: [] })).toEqual(redeploy);
        expect(deployButton(image, true, { changes: ["Last deploy failed"] })).toEqual(redeploy);
        // While the changes load, it says what a deploy without changes does.
        expect(deployButton(image, true)).toEqual(redeploy);
        expect(
            deployButton({ ...image, containerImageSource: "ghcr.io/a/b@sha256:abc" }, true, { changes: [] })
                .description,
        ).toBe("Runs ghcr.io/a/b again with the current settings.");
    });

    it("redeploys an App built from Git that runs its branch's newest commit", () => {
        expect(deployButton(git, true, { changes: [], runningCommit: running, branchHead: running })).toEqual({
            label: "Redeploy",
            description: "Runs 235be0d, the newest commit on main, again with the current settings.",
        });
    });

    it("deploys the branch's latest commit when it is newer than the running one, naming both", () => {
        expect(deployButton(git, true, { changes: [], runningCommit: running, branchHead: newer })).toEqual({
            label: "Deploy latest commit",
            description: "Deploys 9f8e7d6, the newest commit on main, in place of the running 235be0d.",
        });
    });

    it("offers the latest commit when the branch's head is unknown", () => {
        const latest = {
            label: "Deploy latest commit",
            description: "Deploys the newest commit on main with the current settings.",
        };
        expect(deployButton(git, true, { changes: [], runningCommit: running })).toEqual(latest);
        expect(deployButton(git, true)).toEqual(latest);
        expect(deployButton({ ...git, gitBranch: null }, true, { changes: [] }).description).toContain("its branch");
        expect(deployButton({ ...image, containerImageSource: null }, false).description).toBe("Runs its image.");
    });
});
