import { Checkbox } from "@/web/components/ui/checkbox";

export type ChecklistProject = { id: string; name: string };

/** Projects to limit a key to; none checked means every Project. */
export function ProjectChecklist({
    projects,
    value,
    onChange,
}: {
    projects: ChecklistProject[];
    value: string[];
    onChange: (projectIds: string[]) => void;
}) {
    const selected = new Set(value);
    return (
        <div className="space-y-2">
            {projects.map((project) => (
                <div key={project.id} className="flex items-center gap-2">
                    <Checkbox
                        id={`project-checklist-${project.id}`}
                        checked={selected.has(project.id)}
                        onCheckedChange={(checked) =>
                            onChange(
                                checked === true ? [...value, project.id] : value.filter((id) => id !== project.id),
                            )
                        }
                    />
                    <label htmlFor={`project-checklist-${project.id}`} className="text-copy-14">
                        {project.name}
                    </label>
                </div>
            ))}
        </div>
    );
}
