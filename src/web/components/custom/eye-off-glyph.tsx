import { forwardRef, type SVGProps, useId } from "react";

const EYE =
    "M12 4c4.29 0 7.863 2.429 10.665 7.154l.22 .379l.045 .1l.03 .083l.014 .055l.014 .082l.011 .1v.11l-.014 .111a.992 .992 0 0 1 -.026 .11l-.039 .108l-.036 .075l-.016 .03c-2.764 4.836 -6.3 7.38 -10.555 7.499l-.313 .004c-4.396 0 -8.037 -2.549 -10.868 -7.504a1 1 0 0 1 0 -.992c2.831 -4.955 6.472 -7.504 10.868 -7.504zm0 5a3 3 0 1 0 0 6a3 3 0 0 0 0 -6";

type GlyphProps = SVGProps<SVGSVGElement> & { size?: number | string };

/**
 * Tabler's filled eye struck through, for "hide the value". The strike cuts a gap through the eye, which takes an SVG
 * mask, so each drawing names its own.
 */
export const IconEyeOffGlyph = forwardRef<SVGSVGElement, GlyphProps>(function IconEyeOffGlyph(
    { size = 24, className, ...rest },
    ref,
) {
    const cut = useId();
    return (
        <svg
            ref={ref}
            xmlns="http://www.w3.org/2000/svg"
            width={size}
            height={size}
            viewBox="0 0 24 24"
            fill="currentColor"
            className={["tabler-icon", "tabler-icon-fp-eye-off", className].filter(Boolean).join(" ")}
            aria-hidden="true"
            {...rest}
        >
            <mask id={cut}>
                <rect width="24" height="24" fill="white" />
                <path d="M3 3l18 18" stroke="black" strokeWidth="5" strokeLinecap="round" />
            </mask>
            <path d={EYE} mask={`url(#${cut})`} />
            <path d="M3 3l18 18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        </svg>
    );
});
