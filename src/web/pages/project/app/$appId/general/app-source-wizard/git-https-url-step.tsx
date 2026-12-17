import type { GitConnection } from "@prisma/client";
import { IconLinkFilled as LinkIcon, IconLockFilled as LockKeyhole, IconUserFilled as User } from "@tabler/icons-react";
import type { AppSourceInfoInputModel } from "@/shared/model/app-source-info.model";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import { Label } from "@/web/components/ui/label";
import { BranchLoadingState, IconInput, SecretInput } from "./source-wizard-fields";
import type { SourceFormPatch } from "./types";

export function GitHttpsUrlStep({
    formData,
    connections,
    showCredentials,
    showToken,
    setShowToken,
    asksToken = false,
    onChange,
    isLoadingBranches,
    branchError,
    onRetry,
}: {
    formData: AppSourceInfoInputModel;
    connections: GitConnection[];
    showCredentials: boolean;
    showToken: boolean;
    setShowToken: (show: boolean) => void;
    /** The username is for another host than the saved token. */
    asksToken?: boolean;
    onChange: (patch: SourceFormPatch) => void;
    isLoadingBranches: boolean;
    branchError: string | null;
    onRetry: () => Promise<boolean>;
}) {
    return (
        <div className="space-y-4">
            <IconInput
                icon={LinkIcon}
                label="Git URL"
                placeholder="https://github.com/user/repo.git"
                value={formData.gitUrl ?? ""}
                onChange={(event) => onChange({ gitUrl: event.target.value, gitBranch: "" })}
            />
            {showCredentials && connections.length > 0 && (
                <div className="flex flex-col gap-3">
                    <Label>Git Connection</Label>
                    <ChoiceSelect
                        value={formData.gitConnectionId || "manual"}
                        onValueChange={(value) =>
                            onChange({
                                gitConnectionId: value === "manual" ? null : value,
                                gitUsername: "",
                                gitToken: "",
                            })
                        }
                        options={[
                            { value: "manual", label: "Enter credentials for this App" },
                            ...connections.map(({ id, name }) => ({ value: id, label: name })),
                        ]}
                    />
                </div>
            )}
            {showCredentials && !formData.gitConnectionId && (
                <div className="grid gap-4 md:grid-cols-2">
                    <IconInput
                        icon={User}
                        label="Git username"
                        value={formData.gitUsername ?? ""}
                        onChange={(event) => onChange({ gitUsername: event.target.value })}
                    />
                    <SecretInput
                        icon={LockKeyhole}
                        label="Git password or token"
                        value={formData.gitToken ?? ""}
                        visible={showToken}
                        onVisibleChange={setShowToken}
                        onChange={(value) => onChange({ gitToken: value })}
                        note={asksToken && "Enter one for this host, or clear the username."}
                    />
                </div>
            )}
            <BranchLoadingState loading={isLoadingBranches} error={branchError} onRetry={onRetry} />
        </div>
    );
}
