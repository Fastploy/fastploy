import * as SelectPrimitive from "@radix-ui/react-select";
import { IconChevronDown } from "@tabler/icons-react";
import { useState } from "react";
import { Select, SelectContent, SelectItem } from "@/web/components/ui/select";
import FastployMaintenanceSettings from "./fp-maintenance-settings";

/** The cleanup tasks, with the Organization the Organization Compute tasks run on picked above them. */
export default function PlatformMaintenance({ organizations }: { organizations: { id: string; name: string }[] }) {
    const [organizationId, setOrganizationId] = useState("");
    const sorted = [...organizations].sort((a, b) => a.name.localeCompare(b.name));
    return (
        <FastployMaintenanceSettings
            organization={organizations.find((organization) => organization.id === organizationId)}
            organizationPicker={
                <Select value={organizationId} onValueChange={setOrganizationId}>
                    <SelectPrimitive.Trigger aria-label="Organization" className="picker focus-visible:focus-ring">
                        <span className="picker-value">
                            <SelectPrimitive.Value placeholder="Choose Organization" />
                        </span>
                        <IconChevronDown aria-hidden />
                    </SelectPrimitive.Trigger>
                    <SelectContent className="min-w-48">
                        {sorted.map((organization) => (
                            <SelectItem key={organization.id} value={organization.id}>
                                {organization.name}
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
            }
        />
    );
}
