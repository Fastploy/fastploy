import { IconGitBranch as GitIcon } from "@tabler/icons-react";
import { type ReactNode, useState } from "react";
import type { OutputOf } from "@/shared/api/client";
import type { appContracts } from "@/shared/contracts/app";
import {
    type CloudflareConnectionView,
    cloudflareConnectMessages,
    cloudflareConnectOutcome,
} from "@/shared/model/cloudflare.model";
import {
    type GitHubInstallationHealthModel,
    githubConnectMessages,
    githubConnectOutcome,
} from "@/shared/model/github-app.model";
import {
    type ZeeliVaultInstallationView,
    zeeliVaultConnectMessages,
    zeeliVaultConnectOutcome,
} from "@/shared/model/zeeli-vault.model";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { CloudflareLogo } from "@/web/components/custom/provider-logos";
import { Alert, AlertDescription } from "@/web/components/ui/alert";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu";
import { useRemoveSearchParam, useSearchParams } from "@/web/lib/hooks/use-search-params";
import { SetSection } from "../settings-parts";
import CloudflareCard, { CloudflareCardLoading } from "./cloudflare-card";
import { GitConnectionDialog } from "./git-connections/git-connection-dialog";
import { GitConnectionsList } from "./git-connections/git-connections-list";
import GitHubInstallationsCard from "./github-installations-card";
import { CredentialBlock } from "./integration-card";
import { RegistryConnectionDialog } from "./registries/registry-connection-dialog";
import { RegistryConnectionsList } from "./registries/registry-connections-list";
import ObjectStorageConnectionEditOverlay from "./storage-connections/object-storage-connection-edit-overlay";
import { StorageConnectionsList } from "./storage-connections/object-storage-connections-list";
import { R2BucketDialog } from "./storage-connections/r2-bucket-dialog";
import ZeeliVaultCard, { ZeeliVaultCardLoading } from "./zeeli-vault-card";

type Account = { id: string; name: string };

export default function IntegrationsContent({
    backupBucket,
    cloudflare,
    cloudflareAvailable,
    githubConfigured,
    githubInstallations,
    gitConnections,
    registryConnections,
    storageConnections,
    backupsUsage,
    computeStorage,
    zeeliVault,
}: OutputOf<typeof appContracts.getIntegrations> & {
    /** Undefined until Cloudflare answers: the rest of the page never waits for it. */
    cloudflare?: CloudflareConnectionView;
    /** The Organization's Zeeli Vault installation, null before it is connected, undefined until Vault answers. */
    zeeliVault: ZeeliVaultInstallationView | null | undefined;
}) {
    return (
        <>
            <ConnectOutcomes />

            <SetSection id="services" title="Services" description="Accounts Fastploy acts in for you.">
                <div className="list-group">
                    <GitHubInstallationsCard configured={githubConfigured} initialInstallations={githubInstallations} />
                    {cloudflareAvailable &&
                        (cloudflare ? <CloudflareCard view={cloudflare} /> : <CloudflareCardLoading />)}
                    {zeeliVault === undefined ? <ZeeliVaultCardLoading /> : <ZeeliVaultCard view={zeeliVault} />}
                </div>
            </SetSection>

            <SetSection id="credentials" title="Credentials" description="For code, images and Backups.">
                <CredentialBlock
                    title="Git Connections"
                    hint="Access tokens for GitLab and other Git hosts"
                    count={gitConnections.length}
                    addLabel="Add Git Connection"
                    add={(button) => <GitConnectionDialog>{button}</GitConnectionDialog>}
                    emptyIcon={GitIcon}
                    empty={{
                        title: "No Git Connections",
                        description:
                            "GitHub repositories come through the GitHub service. Add one for GitLab or another Git host.",
                    }}
                >
                    <GitConnectionsList connections={gitConnections} />
                </CredentialBlock>

                <CredentialBlock
                    title="Container Registries"
                    hint="Pull private images from Docker Hub, GitHub, GitLab or any registry"
                    count={registryConnections.length}
                    addLabel="Add Container Registry"
                    add={(button) => (
                        <RegistryConnectionDialog githubUsername={personalGitHubLogin(githubInstallations)}>
                            {button}
                        </RegistryConnectionDialog>
                    )}
                    emptyIcon={ProductIcon.containerRegistry}
                    empty={{
                        title: "No Container Registries",
                        description: "Public images need none. Add one to pull private images.",
                    }}
                >
                    <RegistryConnectionsList connections={registryConnections} />
                </CredentialBlock>

                <CredentialBlock
                    title="Storage Connections"
                    hint="Where Backups and each Compute’s images are stored"
                    count={storageConnections.length}
                    addLabel="Add Storage Connection"
                    add={(button) => (
                        // Until Cloudflare answers, Add opens other storage; then it offers R2 buckets too.
                        <AddStorageConnection
                            button={button}
                            r2Accounts={r2AccountsOf(cloudflare)}
                            backupBucket={backupBucket}
                        />
                    )}
                    emptyIcon={ProductIcon.storageConnection}
                    empty={{
                        title: "No Storage Connections",
                        description: "Add a bucket to keep Backups in your own storage.",
                    }}
                >
                    <StorageConnectionsList
                        connections={storageConnections}
                        backupsUsage={backupsUsage}
                        computeStorage={computeStorage}
                    />
                </CredentialBlock>
            </SetSection>
        </>
    );
}

/** How a GitHub, Cloudflare or Zeeli Vault connection attempt failed, from the address it came back to. */
function ConnectOutcomes() {
    const searchParams = useSearchParams();
    const githubOutcome = githubConnectOutcome(searchParams.get("github"));
    const cloudflareOutcome = cloudflareConnectOutcome(searchParams.get("cloudflare"));
    const zeeliVaultOutcome = zeeliVaultConnectOutcome(searchParams.get("zeeliVault"));
    if (!githubOutcome && !cloudflareOutcome && !zeeliVaultOutcome) return null;
    return (
        <div className="st-outcome flex flex-col gap-2">
            {githubOutcome && githubOutcome !== "connected" && (
                <ConnectOutcome param="github" destructive={githubOutcome !== "requested"}>
                    {githubConnectMessages[githubOutcome]}
                </ConnectOutcome>
            )}
            {cloudflareOutcome && cloudflareOutcome !== "connected" && (
                <ConnectOutcome param="cloudflare">{cloudflareConnectMessages[cloudflareOutcome]}</ConnectOutcome>
            )}
            {zeeliVaultOutcome && zeeliVaultOutcome !== "connected" && (
                <ConnectOutcome param="zeeliVault">{zeeliVaultConnectMessages[zeeliVaultOutcome]}</ConnectOutcome>
            )}
        </div>
    );
}

/** One attempt's outcome; dismissing it takes its word off the address, so a reload doesn't bring it back. */
function ConnectOutcome({
    param,
    destructive = true,
    children,
}: {
    param: string;
    destructive?: boolean;
    children: ReactNode;
}) {
    const dismiss = useRemoveSearchParam(param);
    return (
        <Alert variant={destructive ? "destructive" : "default"} onDismiss={dismiss}>
            <AlertDescription>{children}</AlertDescription>
        </Alert>
    );
}

/** The accounts of every usable Cloudflare connection can hold R2 buckets; none until Cloudflare answers. */
function r2AccountsOf(cloudflare: CloudflareConnectionView | undefined): Account[] {
    return cloudflare?.connections.flatMap(({ problem, accounts }) => (problem ? [] : accounts)) ?? [];
}

/** GHCR signs in with a person's GitHub username, which a personal account's installation carries. */
function personalGitHubLogin(installations: GitHubInstallationHealthModel[]) {
    return installations.find(({ accountType }) => accountType === "User")?.accountLogin;
}

/**
 * Adds a Storage Connection. With Cloudflare connected, one menu offers an R2 bucket Fastploy creates
 * there, or any other S3-compatible storage.
 */
function AddStorageConnection({
    button,
    r2Accounts,
    backupBucket,
}: {
    button: React.ReactElement;
    r2Accounts: Account[];
    backupBucket: string;
}) {
    const [opened, setOpened] = useState<"r2" | "other">();
    const onOpenChange = (open: boolean) => setOpened(open ? opened : undefined);
    if (r2Accounts.length === 0) {
        return <ObjectStorageConnectionEditOverlay>{button}</ObjectStorageConnectionEditOverlay>;
    }
    return (
        <>
            <DropdownMenu modal={false}>
                <DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-72">
                    <DropdownMenuItem onSelect={() => setOpened("r2")}>
                        <CloudflareLogo alt="" className="h-auto w-4" />
                        <span className="flex flex-col">
                            <span>Create R2 bucket</span>
                            <span className="text-copy-13 text-muted-foreground">In your Cloudflare account</span>
                        </span>
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setOpened("other")}>
                        <ProductIcon.storageConnection />
                        <span className="flex flex-col">
                            <span>Other S3-compatible storage</span>
                            <span className="text-copy-13 text-muted-foreground">
                                AWS S3, Backblaze B2, MinIO and others
                            </span>
                        </span>
                    </DropdownMenuItem>
                </DropdownMenuContent>
            </DropdownMenu>
            <R2BucketDialog
                accounts={r2Accounts}
                suggestedBucket={backupBucket}
                open={opened === "r2"}
                onOpenChange={onOpenChange}
            />
            <ObjectStorageConnectionEditOverlay open={opened === "other"} onOpenChange={onOpenChange} />
        </>
    );
}
