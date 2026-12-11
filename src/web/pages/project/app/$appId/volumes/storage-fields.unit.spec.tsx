import { zodResolver } from "@hookform/resolvers/zod";
import type { AppVolume } from "@prisma/client";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useForm } from "react-hook-form";
import type { z } from "zod";
import { appVolumeEditZodModel } from "@/shared/model/volume-edit.model";
import { Form } from "@/web/components/ui/form";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { StoragePolicyFields, StorageSizeFields } from "./storage-fields";

vi.mock("@/web/components/custom/choice-select", () => ({
    ChoiceSelect: ({
        value,
        options,
        onValueChange,
        triggerProps,
        disabled,
    }: {
        value: string;
        options: { value: string }[];
        onValueChange: (value: string) => void;
        triggerProps?: { "aria-label"?: string };
        disabled?: boolean;
    }) => (
        <select
            disabled={disabled}
            aria-label={triggerProps?.["aria-label"] ?? options.map((option) => option.value).join("/")}
            value={value}
            onChange={(event) => onValueChange(event.target.value)}
        >
            {options.map((option) => (
                <option key={option.value}>{option.value}</option>
            ))}
            <option>TB</option>
        </select>
    ),
}));

function StorageEditor({ volume }: { volume?: AppVolume }) {
    const form = useForm<z.input<typeof appVolumeEditZodModel>, unknown, z.output<typeof appVolumeEditZodModel>>({
        resolver: zodResolver(appVolumeEditZodModel),
        defaultValues: {
            containerMountPath: "/data",
            size: 1024,
            readOnly: false,
            sharedAccess: true,
            shareWithOtherApps: false,
        },
    });
    return (
        <TooltipProvider>
            <Form {...form}>
                <StorageSizeFields form={form} volume={volume} />
                <StoragePolicyFields form={form} volume={volume} />
            </Form>
        </TooltipProvider>
    );
}
function volume(sharedAccess: boolean, extra: Partial<AppVolume> = {}): AppVolume {
    return {
        id: "volume",
        appId: "app",
        containerMountPath: "/data",
        size: 1024,
        sharedAccess,
        readOnly: false,
        shareWithOtherApps: false,
        sharedVolumeId: null,
        stackVolumeName: null,
        handle: "volume",
        serverId: "server",
        state: "READY",
        stateError: null,
        movingSince: null,
        deletionRequestedAt: null,
        deletionError: null,
        imageSize: 1024,
        createdAt: new Date(0),
        updatedAt: new Date(0),
        ...extra,
    };
}
afterEach(cleanup);

it("locks Compose mount settings while allowing capacity changes", () => {
    render(<StorageEditor volume={volume(false, { stackVolumeName: "database" })} />);
    expect(screen.getByLabelText("Mount path").hasAttribute("disabled")).toBe(true);
    expect(screen.getByLabelText("Mount read-only").hasAttribute("disabled")).toBe(true);
    expect(screen.getByLabelText("Storage size").hasAttribute("disabled")).toBe(false);
});

it("only offers sharing with other Apps for volumes shared by all replicas, using the persisted value", () => {
    const { rerender } = render(<StorageEditor volume={volume(false)} />);
    expect(screen.queryByLabelText("Other Apps can attach")).toBeNull();
    rerender(<StorageEditor volume={volume(true)} />);
    expect(screen.getByLabelText("Other Apps can attach")).toBeTruthy();
    rerender(<StorageEditor volume={volume(true, { sharedVolumeId: "original" })} />);
    expect(screen.queryByLabelText("Other Apps can attach")).toBeNull();
    rerender(<StorageEditor />);
    expect(screen.getByLabelText("Other Apps can attach")).toBeTruthy();
});

it("sets who mounts a new Volume, and keeps it fixed once it exists", () => {
    const { rerender } = render(<StorageEditor />);
    const mountedBy = () => screen.getByLabelText("Mounted by") as HTMLSelectElement;
    expect(mountedBy().value).toBe("all");
    fireEvent.change(mountedBy(), { target: { value: "one" } });
    expect(screen.queryByLabelText("Other Apps can attach")).toBeNull();
    rerender(<StorageEditor volume={volume(false)} />);
    expect(mountedBy().disabled).toBe(true);
});

it("enters the size in MB or GB and keeps it in MB", () => {
    render(<StorageEditor />);
    const size = screen.getByLabelText("Storage size") as HTMLInputElement;
    expect([size.value, (screen.getByLabelText("Unit") as HTMLSelectElement).value]).toEqual(["1", "GB"]);
    fireEvent.change(screen.getByLabelText("Unit"), { target: { value: "MB" } });
    expect((screen.getByLabelText("Storage size") as HTMLInputElement).value).toBe("1024");
});

it("says a larger size applies at the next deploy, which stops an App whose one Replica mounts it", () => {
    const { rerender } = render(<StorageEditor volume={volume(false)} />);
    expect(screen.queryByText(/applies at the next deploy/)).toBeNull();
    fireEvent.change(screen.getByLabelText("Storage size"), { target: { value: "2" } });
    expect(screen.getByText(/applies at the next deploy, which stops the App briefly while it grows/)).toBeTruthy();
    rerender(<StorageEditor volume={volume(true)} />);
    fireEvent.change(screen.getByLabelText("Storage size"), { target: { value: "3" } });
    expect(screen.getByText("The new size applies at the next deploy.")).toBeTruthy();
});

it("warns before resizing a volume other Apps attach", () => {
    const warning = /Stop every App that attaches this Volume/;
    render(<StorageEditor volume={volume(true, { shareWithOtherApps: true })} />);
    expect(screen.queryByText(warning)).toBeNull();
    fireEvent.change(screen.getByLabelText("Storage size"), { target: { value: "2" } });
    expect(screen.getByText(warning)).toBeTruthy();
});
