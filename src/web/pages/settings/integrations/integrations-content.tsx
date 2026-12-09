import { IconChevronDown as ChevronIcon, IconBrandGit as GitIcon, IconPlus as Plus } from "@tabler/icons-react";
import { useState } from "react";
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
import { CloudflareLogo } from "@/web/components/custom/cloudflare-logo";
import { PageSection } from "@/web/components/custom/page-header";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { Alert, AlertDescription } from "@/web/components/ui/alert";
import { Button } from "@/web/components/ui/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu";
import { useSearchParams } from "@/web/lib/hooks/use-search-params";
import CloudflareCard, { CloudflareCardLoading } from "./cloudflare-card";
import { GitConnectionDialog } from "./git-connections/git-connection-dialog";
import { GitConnectionsList } from "./git-connections/git-connections-list";
import GitHubInstallationsCard from "./github-installations-card";
import IntegrationCard, { ConnectedCount } from "./integration-card";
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
        <div className="flex flex-col gap-4">
            <ConnectOutcomes />

            <PageSection title="Services">
                <GitHubInstallationsCard configured={githubConfigured} initialInstallations={githubInstallations} />

                {cloudflareAvailable && (cloudflare ? <CloudflareCard view={cloudflare} /> : <CloudflareCardLoading />)}

                {zeeliVault === undefined ? <ZeeliVaultCardLoading /> : <ZeeliVaultCard view={zeeliVault} />}
            </PageSection>

            <PageSection title="Credentials" className="mt-4">
                <IntegrationCard
                    icon={<GitIcon />}
                    title="Git Connections"
                    status={<ConnectedCount count={gitConnections.length} />}
                    description="Access tokens for GitLab and other Git hosts."
                    actions={
                        <GitConnectionDialog>
                            <Button variant="outline" size="sm">
                                <Plus /> Add Git Connection
                            </Button>
                        </GitConnectionDialog>
                    }
                >
                    {gitConnections.length > 0 && <GitConnectionsList connections={gitConnections} />}
                </IntegrationCard>

                <IntegrationCard
                    icon={<ProductIcon.containerRegistry />}
                    title="Container Registries"
                    status={<ConnectedCount count={registryConnections.length} />}
                    description="Pull private images from Docker Hub, GitHub, GitLab or any registry."
                    actions={
                        <RegistryConnectionDialog githubUsername={personalGitHubLogin(githubInstallations)}>
                            <Button variant="outline" size="sm">
                                <Plus /> Add Container Registry
                            </Button>
                        </RegistryConnectionDialog>
                    }
                >
                    {registryConnections.length > 0 && <RegistryConnectionsList connections={registryConnections} />}
                </IntegrationCard>

                <IntegrationCard
                    icon={<ProductIcon.storageConnection />}
                    title="Storage Connections"
                    status={<ConnectedCount count={storageConnections.length} />}
                    description="Where Backups and each Compute's images are stored."
                    actions={
                        // Until Cloudflare answers, the button adds other storage; then it offers R2 buckets too.
                        <AddStorageConnection r2Accounts={r2AccountsOf(cloudflare)} backupBucket={backupBucket} />
                    }
                >
                    {storageConnections.length > 0 && (
                        <StorageConnectionsList
                            connections={storageConnections}
                            backupsUsage={backupsUsage}
                            computeStorage={computeStorage}
                        />
                    )}
                </IntegrationCard>
            </PageSection>
        </div>
    );
}

/** How a GitHub, Cloudflare or Zeeli Vault connection attempt failed, from the address it came back to. */
function ConnectOutcomes() {
    const searchParams = useSearchParams();
    const githubOutcome = githubConnectOutcome(searchParams.get("github"));
    const cloudflareOutcome = cloudflareConnectOutcome(searchParams.get("cloudflare"));
    const zeeliVaultOutcome = zeeliVaultConnectOutcome(searchParams.get("zeeliVault"));
    return (
        <>
            {githubOutcome && githubOutcome !== "connected" && (
                <Alert variant={githubOutcome === "requested" ? "default" : "destructive"}>
                    <AlertDescription>{githubConnectMessages[githubOutcome]}</AlertDescription>
                </Alert>
            )}

            {cloudflareOutcome && cloudflareOutcome !== "connected" && (
                <Alert variant="destructive">
                    <AlertDescription>{cloudflareConnectMessages[cloudflareOutcome]}</AlertDescription>
                </Alert>
            )}

            {zeeliVaultOutcome && zeeliVaultOutcome !== "connected" && (
                <Alert variant="destructive">
                    <AlertDescription>{zeeliVaultConnectMessages[zeeliVaultOutcome]}</AlertDescription>
                </Alert>
            )}
        </>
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
function AddStorageConnection({ r2Accounts, backupBucket }: { r2Accounts: Account[]; backupBucket: string }) {
    const [opened, setOpened] = useState<"r2" | "other">();
    const onOpenChange = (open: boolean) => setOpened(open ? opened : undefined);
    const button = (
        <Button variant="outline" size="sm">
            <Plus /> Add Storage Connection
            {r2Accounts.length > 0 && <ChevronIcon className="text-muted-foreground" />}
        </Button>
    );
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
