import { IconArrowLeft } from "@tabler/icons-react";
import { type ClipboardEvent, type KeyboardEvent, useEffect, useRef, useState } from "react";

const LENGTH = 6;
/** The boxes' keys: each box is a position of the code, never reordered. */
const POSITIONS = ["first", "second", "third", "fourth", "fifth", "sixth"] as const;

/** The digits in `text`, at most as many as fit from `from`. */
const digitsOf = (text: string, from = 0) => text.replace(/\D/g, "").slice(0, LENGTH - from);

/**
 * A six-digit code, one box a digit (the design's 2FA step). Typing moves on, Backspace on an empty box moves back,
 * and pasting or a phone filling the code in spreads it over the boxes. `onChange` gets the digits so far.
 */
export function CodeInputs({
    onChange,
    invalid = false,
    describedBy,
}: {
    onChange: (code: string) => void;
    invalid?: boolean;
    describedBy?: string;
}) {
    const [digits, setDigits] = useState<string[]>(() => Array.from({ length: LENGTH }, () => ""));
    const boxes = useRef<(HTMLInputElement | null)[]>([]);
    // The step opens on the first box, as a code is what it asks for.
    useEffect(() => boxes.current[0]?.focus(), []);

    const update = (next: string[], focus: number) => {
        setDigits(next);
        onChange(next.join(""));
        boxes.current[Math.min(focus, LENGTH - 1)]?.focus();
    };
    const spread = (text: string, from: number) => {
        const typed = digitsOf(text, from);
        if (!typed) return;
        const next = [...digits];
        for (const [offset, digit] of [...typed].entries()) next[from + offset] = digit;
        update(next, from + typed.length);
    };
    const keyDown = (index: number) => (event: KeyboardEvent<HTMLInputElement>) => {
        if (event.key === "Backspace" && !digits[index] && index > 0) {
            event.preventDefault();
            const next = [...digits];
            next[index - 1] = "";
            update(next, index - 1);
        } else if (event.key === "ArrowLeft" && index > 0) boxes.current[index - 1]?.focus();
        else if (event.key === "ArrowRight" && index < LENGTH - 1) boxes.current[index + 1]?.focus();
    };
    const paste = (index: number) => (event: ClipboardEvent<HTMLInputElement>) => {
        event.preventDefault();
        const text = event.clipboardData.getData("text");
        // A whole code pasted anywhere fills every box; part of one fills from the box it lands in.
        spread(text, digitsOf(text).length === LENGTH ? 0 : index);
    };

    return (
        <fieldset className="pb-code" aria-describedby={describedBy}>
            <legend className="sr-only">Code</legend>
            {POSITIONS.map((position, index) => (
                <input
                    key={position}
                    ref={(box) => {
                        boxes.current[index] = box;
                    }}
                    className="input"
                    inputMode="numeric"
                    autoComplete={index === 0 ? "one-time-code" : "off"}
                    aria-label={`Digit ${index + 1}`}
                    aria-invalid={invalid}
                    value={digits[index]}
                    onChange={(event) => {
                        // A digit typed beside the one the box holds replaces it.
                        const value = event.target.value;
                        const typed = digitsOf(
                            digits[index] && value.length === 2 ? value.replace(digits[index], "") : value,
                        );
                        if (typed.length > 1) return spread(typed, typed.length === LENGTH ? 0 : index);
                        const next = [...digits];
                        next[index] = typed;
                        update(next, typed ? index + 1 : index);
                    }}
                    onKeyDown={keyDown(index)}
                    onPaste={paste(index)}
                    onFocus={(event) => event.target.select()}
                />
            ))}
        </fieldset>
    );
}

/** Back to the step before, as a quiet link at the card's top. */
export function BackButton({ onClick }: { onClick: () => void }) {
    return (
        <button type="button" className="pb-back focus-visible:focus-ring" onClick={onClick}>
            <IconArrowLeft aria-hidden="true" />
            Back
        </button>
    );
}
