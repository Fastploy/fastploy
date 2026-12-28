import { type ComponentProps, useState } from "react";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import { Input } from "@/web/components/ui/input";
import { decimal, MEGABYTES, type SizeUnit } from "./resource-inputs.utils";

const SIZE_UNITS = [
    { value: "MB", label: "MB" },
    { value: "GB", label: "GB" },
];

/** What FormControl hands its child: the id the label points at, and the field's error and description. */
type ControlProps = Pick<ComponentProps<"input">, "id" | "aria-describedby" | "aria-invalid">;

type NumberInputProps = ControlProps & {
    className?: string;
    value: unknown;
    disabled?: boolean;
    placeholder?: string;
};

function storedNumber(value: unknown) {
    return value === null || value === undefined || value === "" ? null : Number(value);
}

/**
 * A number typed in a unit and stored in another, such as cores stored as millicores. Keeps the typed text
 * while focused, so intermediate input like "0." isn't rewritten mid-keystroke.
 */
function ScaledInput({
    value,
    onChange,
    scale,
    step,
    ...props
}: NumberInputProps & { onChange: (stored: number | null) => void; scale: number; step: number | "any" }) {
    const stored = storedNumber(value);
    const shown = stored === null ? "" : decimal(stored / scale);
    const [draft, setDraft] = useState<string | undefined>(undefined);
    return (
        <Input
            {...props}
            type="number"
            inputMode="decimal"
            step={step}
            min={0}
            value={draft ?? shown}
            onFocus={() => setDraft(shown)}
            onBlur={() => setDraft(undefined)}
            onChange={(event) => {
                setDraft(event.target.value);
                const typed = Number(event.target.value);
                onChange(event.target.value === "" || Number.isNaN(typed) ? null : Math.round(typed * scale));
            }}
        />
    );
}

/** CPU is stored in millicores; people think in cores. Converts at the input, nowhere else. */
export function CoresInput({
    placeholder = "No limit",
    ...props
}: NumberInputProps & { onChange: (millicores: number | null) => void }) {
    return (
        <div className="unit-input">
            <ScaledInput {...props} placeholder={placeholder} scale={1_000} step={0.05} />
            <span className="unit" aria-hidden="true">
                cores
            </span>
        </div>
    );
}

/**
 * Memory and storage are stored in MB; people pick MB or GB inside the field. Starts in GB for a whole
 * number of GB, so 6144 reads as 6 GB. Changing the unit keeps the size and shows it in the other unit.
 */
export function MegabytesInput({
    defaultUnit = "MB",
    ...props
}: NumberInputProps & { onChange: (megabytes: number | null) => void; defaultUnit?: SizeUnit }) {
    const [unit, setUnit] = useState<SizeUnit>(() => {
        const stored = storedNumber(props.value);
        if (stored === null) return defaultUnit;
        return stored >= MEGABYTES.GB && stored % MEGABYTES.GB === 0 ? "GB" : "MB";
    });
    return (
        <div className="unit-input">
            <ScaledInput {...props} key={unit} scale={MEGABYTES[unit]} step={unit === "GB" ? "any" : 1} />
            <ChoiceSelect
                value={unit}
                onValueChange={(next) => {
                    if (next === "MB" || next === "GB") setUnit(next);
                }}
                disabled={props.disabled}
                options={SIZE_UNITS}
                triggerProps={{ "aria-label": "Unit" }}
            />
        </div>
    );
}
