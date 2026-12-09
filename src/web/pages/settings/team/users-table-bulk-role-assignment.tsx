import { useState } from "react";
import { toast } from "sonner";
import { appContracts } from "@/shared/contracts/app";
import type { TeamGroup, TeamMember } from "@/shared/contracts/app/team";
import { Button } from "@/web/components/ui/button";
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@/web/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/web/components/ui/select";
import { useApiMutation } from "@/web/lib/api/use-api";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { accessOptions } from "./access.utils";

interface UsersBulkRoleAssignmentProps {
    isOpen: boolean;
    onOpenChange: (open: boolean) => void;
    selectedUsers: TeamMember[];
    userGroups: TeamGroup[];
}

export default function UsersBulkRoleAssignment({
    isOpen,
    onOpenChange,
    selectedUsers,
    userGroups,
}: UsersBulkRoleAssignmentProps) {
    const [selectedAccess, setSelectedAccess] = useState<string>("");
    const setAccess = useApiMutation(appContracts.setMembersAccess, { problems: "caller" });

    const handleChangeAccess = async () => {
        if (!selectedAccess) {
            toast.error("Choose their access");
            return;
        }

        const changed = await Toast.fromMutation(
            async () => {
                await setAccess.mutateAsync({
                    body: { userIds: selectedUsers.map((u) => u.id), access: selectedAccess },
                });
                return true;
            },
            "Access changed",
            "Changing access…",
        );
        if (!changed) return;
        onOpenChange(false);
        setSelectedAccess("");
    };

    return (
        <Dialog open={isOpen} onOpenChange={onOpenChange}>
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>Change access</DialogTitle>
                    <DialogDescription>
                        For {selectedUsers.length} {selectedUsers.length === 1 ? "member" : "members"}.
                    </DialogDescription>
                </DialogHeader>
                <DialogBody>
                    <Select onValueChange={setSelectedAccess} value={selectedAccess}>
                        <SelectTrigger aria-label="Access">
                            <SelectValue placeholder="Choose their access" />
                        </SelectTrigger>
                        <SelectContent>
                            {accessOptions(userGroups).map(([access, label]) => (
                                <SelectItem key={access} value={access}>
                                    {label}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                </DialogBody>
                <DialogFooter>
                    <Button variant="outline" onClick={() => onOpenChange(false)}>
                        Cancel
                    </Button>
                    <Button onClick={Actions.handler(handleChangeAccess)}>Change access</Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}
