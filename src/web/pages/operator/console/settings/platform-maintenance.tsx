import { useState } from "react";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import FastployMaintenanceSettings from "./fp-maintenance-settings";

export default function PlatformMaintenance({ organizations }: { organizations: { id: string; name: string }[] }) {
    const [organizationId, setOrganizationId] = useState("");
    return (
        <FastployMaintenanceSettings
            organization={organizations.find((organization) => organization.id === organizationId)}
            organizationPicker={
                <div className="w-full md:w-64">
                    <ChoiceSelect
                        triggerProps={{ "aria-label": "Organization" }}
                        value={organizationId}
                        onValueChange={setOrganizationId}
                        options={organizations.map((org) => ({ value: org.id, label: org.name }))}
                        placeholder="Choose Organization"
                    />
                </div>
            }
        />
    );
}
