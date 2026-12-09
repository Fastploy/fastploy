import type { ReactNode } from "react";
import { create } from "zustand";
import { shallow } from "zustand/shallow";
import type { AppLiveStatusModel } from "@/shared/model/app-live-status.model";
import type { DeploymentActivityModel } from "@/shared/model/deployment-activity.model";

interface DialogProps {
    title: string;
    description: string | ReactNode;
    okButton?: string;
    cancelButton?: string;
    destructive?: boolean;
}

interface InputDialogProps extends DialogProps {
    inputValue?: string;
    inputType?: "text" | "number" | "password";
    autoComplete?: string;
    inputMode?: "decimal" | "email" | "numeric" | "search" | "tel" | "text" | "url";
    maxLength?: number;
    pattern?: string;
    placeholder?: string;
    fieldName?: string;
    confirmationValue?: string;
}

/* Confirm and input dialogs: one open promise at a time; `input` picks which dialog renders it. */
interface ZustandPromiseDialogProps {
    isDialogOpen: boolean;
    data: (InputDialogProps & { input: boolean }) | null;
    resolvePromise: ((result?: boolean | string) => void) | null;
    openConfirmDialog: (data: DialogProps) => Promise<boolean>;
    openInputDialog: (data: InputDialogProps) => Promise<string | undefined>;
    closeDialog: (result?: boolean | string) => void;
}

const usePromiseDialog = create<ZustandPromiseDialogProps>((set, get) => {
    const open = (data: InputDialogProps, input: boolean) => {
        get().resolvePromise?.();
        return new Promise<boolean | string | undefined>((resolvePromise) =>
            set({ isDialogOpen: true, data: { ...data, input }, resolvePromise }),
        );
    };
    return {
        isDialogOpen: false,
        data: null,
        resolvePromise: null,
        openConfirmDialog: (data) => open(data, false).then((result) => result === true),
        openInputDialog: (data) => open(data, true).then((result) => (typeof result === "string" ? result : undefined)),
        closeDialog: (result) => {
            const resolve = get().resolvePromise;
            set({ isDialogOpen: false, data: null, resolvePromise: null });
            resolve?.(result);
        },
    };
});
export const useConfirmDialog = usePromiseDialog;
export const useInputDialog = usePromiseDialog;

interface ZustandBreadcrumbsProps {
    breadcrumbs: Breadcrumb[] | null;
    setBreadcrumbs: (result: Breadcrumb[]) => void;
}

interface BreadcrumbDropdownItem {
    name: string;
    url: string;
    active?: boolean;
}

export interface Breadcrumb {
    name: string;
    url?: string;
    dropdownItems?: BreadcrumbDropdownItem[];
    /** Shown as a compact chip, like a Project's only Environment. */
    chip?: boolean;
}

export const useBreadcrumbs = create<ZustandBreadcrumbsProps>((set) => ({
    breadcrumbs: null,
    setBreadcrumbs: (data) => {
        set({
            breadcrumbs: data,
        });
    },
}));

interface ZustandAppStatusProps {
    appStatus: Map<string, AppLiveStatusModel>;
    isLoading: boolean;
    setAppStatus: (data: AppLiveStatusModel[]) => void;
    updateAppStatus: (data: AppLiveStatusModel) => void;
}

export const useAppStatus = create<ZustandAppStatusProps>((set) => ({
    appStatus: new Map(),
    isLoading: true,
    setAppStatus: (data) => set({ appStatus: new Map(data.map((app) => [app.appId, app])), isLoading: false }),
    updateAppStatus: (data) =>
        set((state) => {
            const appStatus = new Map(state.appStatus);
            appStatus.set(data.appId, { ...appStatus.get(data.appId), ...data });
            return { appStatus };
        }),
}));

interface ZustandDeploymentActivityProps {
    activities: DeploymentActivityModel[];
    startActivity: (activity: DeploymentActivityModel) => void;
    syncStatus: (status: AppLiveStatusModel) => void;
    removeActivitiesForApp: (appId: string) => void;
    clearActivities: () => void;
}

const activeDeploymentStatuses = new Set(["BUILDING", "DEPLOYING", "PENDING"]);

/** Whether a Deployment in this status is still under way: queued, building or deploying. */
export function isDeploymentActive(status: string | undefined): boolean {
    return status !== undefined && activeDeploymentStatuses.has(status);
}

function activityOf(status: AppLiveStatusModel, previous?: DeploymentActivityModel): DeploymentActivityModel {
    return {
        deploymentId: status.deploymentId as string,
        appId: status.appId,
        appName: status.appName,
        projectId: status.projectId,
        projectName: status.projectName,
        environmentId: status.environmentId,
        status: status.deploymentStatus,
        startedAt: status.deploymentStartedAt ?? previous?.startedAt,
    };
}

export const useDeploymentActivity = create<ZustandDeploymentActivityProps>((set) => ({
    activities: [],
    startActivity: (activity) =>
        set((state) => {
            const existing = state.activities.findIndex(({ deploymentId }) => deploymentId === activity.deploymentId);
            const activities = [...state.activities];
            if (existing >= 0) activities[existing] = { ...activities[existing], ...activity };
            else activities.unshift(activity);
            return { activities: activities.slice(0, 12) };
        }),
    syncStatus: (status) => {
        if (!status.deploymentId) return;
        set((state) => {
            const existing = state.activities.findIndex(({ deploymentId }) => deploymentId === status.deploymentId);
            const previous = existing >= 0 ? state.activities[existing] : undefined;
            const isActive = activeDeploymentStatuses.has(status.deploymentStatus);
            if (!previous && !isActive && status.deploymentStatus !== "ERROR") return state;

            const activity = activityOf(status, previous);
            // Most live status messages repeat what the activity already says; the same state notifies no one.
            if (previous && shallow(previous, activity)) return state;
            const activities = [...state.activities];
            if (previous) activities[existing] = activity;
            else activities.unshift(activity);
            return { activities: activities.slice(0, 12) };
        });
    },
    removeActivitiesForApp: (appId) =>
        set((state) => ({ activities: state.activities.filter((activity) => activity.appId !== appId) })),
    clearActivities: () => set({ activities: [] }),
}));

interface DialogSize {
    width?: string;
    maxWidth?: string;
    maxHeight?: string;
}

interface ZustandGenericDialogProps {
    isDialogOpen: boolean;
    content: ReactNode | null;
    size?: DialogSize;
    resolvePromise: ((result?: unknown) => void) | null;
    openDialog: (content: ReactNode, size?: DialogSize) => Promise<unknown>;
    closeDialog: (result?: unknown) => void;
}

export const useDialog = create<ZustandGenericDialogProps>((set) => ({
    isDialogOpen: false,
    content: null,
    resolvePromise: null,
    openDialog: (content, size) =>
        new Promise<unknown>((resolvePromise) => set({ isDialogOpen: true, content, size, resolvePromise })),
    closeDialog: (result) =>
        set((state) => {
            state.resolvePromise?.(result);
            return { isDialogOpen: false, content: null, size: undefined, resolvePromise: null };
        }),
}));

interface ZustandCommandPaletteProps {
    isOpen: boolean;
    setOpen: (open: boolean) => void;
    toggle: () => void;
}

export const useCommandPalette = create<ZustandCommandPaletteProps>((set) => ({
    isOpen: false,
    setOpen: (open) => set({ isOpen: open }),
    toggle: () => set((state) => ({ isOpen: !state.isOpen })),
}));
