import { zodResolver } from "@hookform/resolvers/zod";
import { Fragment, useEffect, useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import type { z } from "zod";
import { appContracts } from "@/shared/contracts/app";
import type { TeamGroup, TeamProject } from "@/shared/contracts/app/team";
import { type RoleEditModel, roleEditZodModel } from "@/shared/model/role-edit.model";
import { RolePermissionEnum } from "@/shared/model/role-extended.model";
import { required } from "@/shared/utils/required.utils";
import { ActionFormDialog } from "@/web/components/custom/action-form-dialog";
import { DataTableHeader } from "@/web/components/custom/data-table-header";
import { DialogFormFooter } from "@/web/components/custom/dialog-form-footer";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { SwitchFormField } from "@/web/components/custom/switch-form-field";
import { Checkbox } from "@/web/components/ui/checkbox";
import { DialogBody } from "@/web/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableRow } from "@/web/components/ui/table";
import { useApiForm } from "@/web/lib/api/use-api-form";

type UiProjectPermission = {
    projectId: string;
    createApps: boolean;
    deleteApps: boolean;
    writeApps: boolean;
    readApps: boolean;
    setPermissionsPerApp: boolean;
    roleAppPermissions: {
        appId: string;
        appName: string;
        permission?: RolePermissionEnum;
    }[];
};

/** A project's editable permissions; without a saved group every permission starts off. */
function toUiProjectPermission(project: TeamProject, userGroup?: TeamGroup): UiProjectPermission {
    const existingPermission = userGroup?.roleProjectPermissions?.find((p) => p.projectId === project.id);
    const roleAppPermissions = project.apps.map((app) => ({
        appId: app.id,
        appName: app.name,
        permission: existingPermission?.roleAppPermissions.find((appPerm) => appPerm.appId === app.id)?.permission as
            | RolePermissionEnum
            | undefined,
    }));
    return {
        projectId: project.id,
        createApps: existingPermission?.createApps ?? false,
        deleteApps: existingPermission?.deleteApps ?? false,
        writeApps: existingPermission?.writeApps ?? false,
        readApps: existingPermission?.readApps ?? false,
        setPermissionsPerApp: (existingPermission?.roleAppPermissions.length ?? 0) > 0,
        roleAppPermissions: roleAppPermissions.some((appPerm) => appPerm.permission) ? roleAppPermissions : [],
    };
}

export default function RoleEditOverlay({
    children,
    userGroup,
    projects,
    open,
    onOpenChange,
}: {
    /** The button that opens it; leave it out and control `open` to open it from a menu. */
    children?: React.ReactNode;
    userGroup?: TeamGroup;
    projects: TeamProject[];
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
}) {
    const [ownOpen, setOwnOpen] = useState<boolean>(false);
    const isOpen = open ?? ownOpen;
    const setIsOpen = onOpenChange ?? setOwnOpen;

    const [projectPermissions, setProjectPermissions] = useState<UiProjectPermission[]>([]);

    const form = useForm<z.input<typeof roleEditZodModel>, unknown, z.output<typeof roleEditZodModel>>({
        resolver: zodResolver(roleEditZodModel),
        defaultValues: userGroup ?? { name: "" },
    });

    const save = useApiForm(appContracts.saveGroup, {
        form,
        input: (payload: RoleEditModel) => ({
            body: {
                ...payload,
                id: userGroup?.id,
                roleProjectPermissions: projects
                    .map((project) => {
                        const projectPermission = projectPermissions.find((perm) => perm.projectId === project.id);
                        if (!projectPermission) {
                            return undefined;
                        }
                        return {
                            projectId: project.id,
                            createApps: projectPermission.createApps,
                            deleteApps: projectPermission.deleteApps,
                            writeApps: projectPermission.writeApps,
                            readApps: projectPermission.readApps,
                            roleAppPermissions: projectPermission.roleAppPermissions
                                .filter((ap) => !!ap.permission)
                                .map((appPerm) => {
                                    return {
                                        appId: appPerm.appId,
                                        permission: required(appPerm.permission),
                                    };
                                }),
                        };
                    })
                    .filter((perm) => perm !== undefined),
            },
        }),
        onSuccess: () => {
            form.reset();
            toast.success("Group saved");
            setIsOpen(false);
        },
    });

    useEffect(() => {
        if (userGroup) form.reset(userGroup);
        setProjectPermissions(projects.map((project) => toUiProjectPermission(project, userGroup)));
    }, [userGroup, projects, form.reset]);

    const handleReadChange = (projectId: string, checked: boolean) => {
        setProjectPermissions((prev) =>
            prev.map((perm) => {
                if (perm.projectId === projectId) {
                    return { ...perm, readApps: checked };
                }
                return perm;
            }),
        );
    };

    const handleReadWriteChange = (projectId: string, checked: boolean) => {
        setProjectPermissions((prev) =>
            prev.map((perm) => {
                if (perm.projectId === projectId) {
                    return { ...perm, writeApps: checked, readApps: checked ? true : perm.writeApps };
                }
                return perm;
            }),
        );
    };

    const handleCreateChange = (projectId: string, checked: boolean) => {
        setProjectPermissions((prev) =>
            prev.map((perm) => {
                if (perm.projectId === projectId) {
                    return { ...perm, createApps: checked, readApps: checked ? true : perm.createApps };
                }
                return perm;
            }),
        );
    };

    const handleDeleteChange = (projectId: string, checked: boolean) => {
        setProjectPermissions((prev) =>
            prev.map((perm) => {
                if (perm.projectId === projectId) {
                    return { ...perm, deleteApps: checked, readApps: checked ? true : perm.deleteApps };
                }
                return perm;
            }),
        );
    };

    const handleSetPermissionsPerAppChange = (projectId: string, checked: boolean) => {
        setProjectPermissions((prev) =>
            prev.map((perm) => {
                if (perm.projectId === projectId) {
                    const appPermissions = checked
                        ? projects
                              .find((p) => p.id === projectId)
                              ?.apps.map((app) => ({
                                  appId: app.id,
                                  appName: app.name,
                                  permission: undefined,
                              })) || []
                        : [];
                    return {
                        ...perm,
                        setPermissionsPerApp: checked,
                        roleAppPermissions: appPermissions,
                        createApps: false,
                        deleteApps: false,
                        writeApps: false,
                        readApps: false,
                    };
                }
                return perm;
            }),
        );
    };

    const handleAppPermissionChange = (appId: string, checked: boolean, permission: RolePermissionEnum) =>
        setProjectPermissions((prev) =>
            prev.map((perm) => {
                if (perm.roleAppPermissions.some((appPerm) => appPerm.appId === appId)) {
                    return {
                        ...perm,
                        roleAppPermissions: perm.roleAppPermissions.map((appPerm) => {
                            if (appPerm.appId === appId) {
                                return { ...appPerm, permission: checked ? permission : undefined };
                            }
                            return appPerm;
                        }),
                    };
                }
                return perm;
            }),
        );

    return (
        <ActionFormDialog
            open={isOpen}
            onOpenChange={setIsOpen}
            size="lg"
            form={form}
            mutation={save}
            className="contents"
            trigger={children}
            title={userGroup?.id ? "Edit group" : "Create group"}
        >
            <DialogBody className="space-y-4">
                <InputFormField control={form.control} name="name" label="Name" />

                <SwitchFormField
                    control={form.control}
                    name="canAccessBackups"
                    label="Can access Backups"
                    description="Open the Backups page and download Backups of the Apps this group can read."
                />

                <div className="pt-2">
                    <h3 className="text-heading-16">App permissions</h3>
                    <p className="mb-3 mt-1 text-muted-foreground text-sm">
                        Turn on Per App to set access for each App of a Project.
                    </p>
                    <div className="overflow-hidden rounded-lg border">
                        <Table>
                            <DataTableHeader
                                columns={["Project", "Per App", "View", "Edit and deploy", "Create", "Delete"]}
                            />
                            <TableBody>
                                {projects.map((project) => {
                                    const permission =
                                        projectPermissions.find((p) => p.projectId === project.id) ??
                                        emptyProjectPermission;
                                    return (
                                        <Fragment key={project.id}>
                                            <ProjectPermissionRow
                                                project={project}
                                                permission={permission}
                                                onIndividualChange={handleSetPermissionsPerAppChange}
                                                changes={{
                                                    readApps: handleReadChange,
                                                    writeApps: handleReadWriteChange,
                                                    createApps: handleCreateChange,
                                                    deleteApps: handleDeleteChange,
                                                }}
                                            />
                                            {permission.roleAppPermissions.map((appPermission, index) => (
                                                <AppPermissionRow
                                                    key={appPermission.appId}
                                                    permission={appPermission}
                                                    last={index === permission.roleAppPermissions.length - 1}
                                                    onChange={handleAppPermissionChange}
                                                />
                                            ))}
                                        </Fragment>
                                    );
                                })}
                            </TableBody>
                        </Table>
                    </div>
                </div>
            </DialogBody>
            <DialogFormFooter onCancel={() => setIsOpen(false)} submitLabel="Save group" />
        </ActionFormDialog>
    );
}

const emptyProjectPermission: Omit<UiProjectPermission, "projectId"> = {
    createApps: false,
    deleteApps: false,
    writeApps: false,
    readApps: false,
    setPermissionsPerApp: false,
    roleAppPermissions: [],
};

type PermissionFlag = "readApps" | "writeApps" | "createApps" | "deleteApps";
type ChangeProjectPermission = (projectId: string, checked: boolean) => void;

function ProjectPermissionRow({
    project,
    permission,
    onIndividualChange,
    changes,
}: {
    project: Pick<TeamProject, "id" | "name">;
    permission: Omit<UiProjectPermission, "projectId">;
    onIndividualChange: ChangeProjectPermission;
    changes: Record<PermissionFlag, ChangeProjectPermission>;
}) {
    const readRequired = permission.writeApps || permission.deleteApps || permission.createApps;
    return (
        <TableRow className={permission.roleAppPermissions.length === 0 ? "border-b-muted-foreground" : ""}>
            <TableCell className="font-semibold">{project.name}</TableCell>
            <TableCell>
                <Checkbox
                    id={`per-app-${project.id}`}
                    checked={permission.setPermissionsPerApp}
                    onCheckedChange={(checked) => onIndividualChange(project.id, !!checked)}
                />
            </TableCell>
            {projectPermissionColumns.map(({ flag, prefix, individualHeading }) =>
                permission.setPermissionsPerApp && individualHeading ? (
                    <TableHead key={flag}>{individualHeading}</TableHead>
                ) : (
                    <TableCell key={flag}>
                        {!permission.setPermissionsPerApp && (
                            <Checkbox
                                id={`${prefix}-${project.id}`}
                                checked={permission[flag]}
                                disabled={flag === "readApps" && readRequired}
                                onCheckedChange={(checked) => changes[flag](project.id, !!checked)}
                            />
                        )}
                    </TableCell>
                ),
            )}
        </TableRow>
    );
}

function AppPermissionRow({
    permission,
    last,
    onChange,
}: {
    permission: UiProjectPermission["roleAppPermissions"][number];
    last: boolean;
    onChange: (appId: string, checked: boolean, permission: RolePermissionEnum) => void;
}) {
    return (
        <TableRow className={last ? "border-b-muted-foreground" : ""}>
            <TableCell />
            <TableCell />
            <TableCell colSpan={2}>{permission.appName}</TableCell>
            {appPermissionColumns.map(({ value, prefix }) => (
                <TableCell key={value}>
                    <Checkbox
                        id={`${prefix}-${permission.appId}`}
                        checked={permission.permission === value}
                        onCheckedChange={(checked) => onChange(permission.appId, !!checked, value)}
                    />
                </TableCell>
            ))}
        </TableRow>
    );
}

const projectPermissionColumns: { flag: PermissionFlag; prefix: string; individualHeading?: string }[] = [
    { flag: "readApps", prefix: "read", individualHeading: "App" },
    { flag: "writeApps", prefix: "write" },
    { flag: "createApps", prefix: "create", individualHeading: "View" },
    { flag: "deleteApps", prefix: "delete", individualHeading: "Edit and deploy" },
];
const appPermissionColumns = [
    { value: RolePermissionEnum.READ, prefix: "app-read" },
    { value: RolePermissionEnum.READWRITE, prefix: "app-readwrite" },
];
