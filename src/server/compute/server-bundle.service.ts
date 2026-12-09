import type * as z from "zod";
import type { bundleApplyZodModel } from "@/shared/agent-protocol/v1/work";
import dataAccess from "../adapters/db.client";
import platformArtifactService from "../platform/platform-artifact.service";
import type { MaintenanceTarget } from "./maintenance.utils";

type BundleApplyPayload = z.infer<typeof bundleApplyZodModel>;

/** The Agent checks the release's signature before it downloads. */
class ServerBundleService {
    private registered?: Promise<Awaited<ReturnType<typeof platformArtifactService.registerCurrentRelease>> | null>;

    /** Null without one, as in development, which this process then keeps to. */
    private current() {
        this.registered ??= platformArtifactService.registerCurrentRelease().catch((error: unknown) => {
            console.warn("[Server bundle] No platform release to take the Server bundle from:", error);
            return null;
        });
        return this.registered;
    }

    /** Bundles of one version issued by two releases differ in bytes and expiry. */
    async desired(): Promise<{ version: string; sha256: string } | null> {
        return (await this.current())?.bundle ?? null;
    }

    async target(): Promise<MaintenanceTarget | null> {
        const release = await this.current();
        if (!release?.bundle) return null;
        return {
            platformVersion: release.version,
            agentVersion: release.versions.compute,
            bundleVersion: release.bundle.version,
            bundleSha256: release.bundle.sha256,
        };
    }

    async desiredVersion(): Promise<string | null> {
        return (await this.desired())?.version ?? null;
    }

    async payload(): Promise<BundleApplyPayload | null> {
        const release = await this.current();
        if (!release?.bundle) return null;
        const signed = await platformArtifactService.readSignedRelease(release.version);
        return {
            version: release.bundle.version,
            release: signed.release,
            releaseSignature: signed.releaseSignature ?? "",
        };
    }

    async recordInstalled(serverId: string, version: string, sha256: string) {
        await dataAccess.client.computeNode.update({
            where: { id: serverId },
            data: { bundleVersion: version, bundleSha256: sha256 },
        });
    }
}

export default new ServerBundleService();
