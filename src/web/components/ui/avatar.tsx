import { type CSSProperties, useId } from "react";
import { initialsOf } from "@/shared/format/initials";
import { cn } from "@/web/lib/utils/utils";

const PALETTES = 10;
const MOTIFS = 6;

/** FNV-1a, as the mockup hashes a name: the same person always gets the same picture. */
function hash(text: string) {
    let value = 2166136261;
    for (let index = 0; index < text.length; index++) {
        value ^= text.charCodeAt(index);
        value = Math.imul(value, 16777619);
    }
    return value >>> 0;
}

const fill = (color: string, opacity?: number): CSSProperties => ({
    fill: `var(--av-${color})`,
    fillOpacity: opacity,
});
const stroke = (opacity: number, width: number): CSSProperties => ({
    fill: "none",
    stroke: "var(--av-hi)",
    strokeOpacity: opacity,
    strokeWidth: width,
});

/** The mockup's six motifs, placed by the hash. */
function Motif({ seed, a, b }: { seed: number; a: string; b: string }) {
    const motif = (seed >>> 4) % MOTIFS;
    const rotation = ((seed >>> 8) % 12) * 30;
    const ox = 16 + ((seed >>> 12) % 32);
    const oy = 14 + ((seed >>> 16) % 30);
    const glowA = { fill: `url(#${a})` };
    const glowB = { fill: `url(#${b})` };
    switch (motif) {
        case 0:
            return (
                <>
                    <circle cx={ox + 34} cy={oy + 8} r="36" style={glowA} opacity="0.95" />
                    <ellipse
                        cx="50"
                        cy="52"
                        rx="44"
                        ry="18"
                        style={stroke(0.34, 1.5)}
                        transform={`rotate(${rotation - 35} 50 50)`}
                    />
                    <circle cx={100 - ox} cy={90 - oy} r="26" style={glowB} opacity="0.65" />
                </>
            );
        case 1:
            return (
                <>
                    <circle cx="24" cy="22" r="44" style={glowA} opacity="0.9" />
                    <circle cx="80" cy="82" r="40" style={glowB} opacity="0.8" />
                    <polygon
                        points="-10,64 64,-10 115,40 40,115"
                        style={fill("hi", 0.11)}
                        transform={`rotate(${rotation % 90} 50 50)`}
                    />
                    <line
                        x1="8"
                        y1="78"
                        x2="78"
                        y2="8"
                        style={stroke(0.38, 1.4)}
                        transform={`rotate(${rotation % 90} 50 50)`}
                    />
                </>
            );
        case 2:
            return (
                <>
                    <circle cx="76" cy="24" r="44" style={glowA} opacity="0.9" />
                    <path
                        d="M-12,72 C24,26 68,86 112,28 L112,110 L-12,110 Z"
                        style={glowB}
                        opacity="0.72"
                        transform={`rotate(${(rotation % 60) - 20} 50 50)`}
                    />
                    <path
                        d="M-12,72 C24,26 68,86 112,28"
                        style={stroke(0.4, 1.6)}
                        transform={`rotate(${(rotation % 60) - 20} 50 50)`}
                    />
                </>
            );
        case 3:
            return (
                <>
                    <circle cx={ox + 38} cy={oy + 6} r="48" style={glowA} opacity="0.92" />
                    <circle cx={ox} cy={oy + 52} r="34" style={glowB} opacity="0.65" />
                    <circle cx="74" cy="26" r="24" style={stroke(0.34, 1.4)} />
                    <circle cx="74" cy="26" r="40" style={stroke(0.18, 1.2)} />
                </>
            );
        case 4:
            return (
                <>
                    <circle cx="28" cy="30" r="38" style={glowA} opacity="0.9" />
                    <circle cx="74" cy="70" r="36" style={glowB} opacity="0.85" />
                    <circle cx="64" cy="24" r="14" style={fill("hi", 0.16)} />
                    <path d="M12,86 Q50,52 88,16" style={stroke(0.28, 1.4)} />
                </>
            );
        default:
            return (
                <>
                    <circle cx="50" cy="18" r="46" style={glowA} opacity="0.9" />
                    <circle cx="26" cy="84" r="36" style={glowB} opacity="0.72" />
                    <rect
                        x="22"
                        y="22"
                        width="56"
                        height="56"
                        rx="14"
                        style={{ ...fill("hi", 0.1), stroke: "var(--av-hi)", strokeOpacity: 0.32, strokeWidth: 1.4 }}
                        transform={`rotate(${45 + (rotation % 30)} 50 50)`}
                    />
                </>
            );
    }
}

const stop = (color: string, opacity?: number): CSSProperties => ({
    stopColor: color === "black" ? "black" : `var(--av-${color})`,
    stopOpacity: opacity,
});

/**
 * A person's face: their initials over abstract art drawn from their name, the same everywhere they appear. The
 * picture is decoration; the initials are hidden from assistive technology, which reads the name beside it.
 */
export function Avatar({ name, size, className }: { name: string; size?: "sm" | "lg" | "xl"; className?: string }) {
    const id = useId().replace(/:/g, "");
    const seed = hash(name.trim() || "?");
    const [a, b, shade] = [`${id}a`, `${id}b`, `${id}s`];
    return (
        <span aria-hidden className={cn("avatar", size, className)} data-palette={seed % PALETTES}>
            <svg className="av-art" viewBox="0 0 100 100" aria-hidden>
                <defs>
                    <radialGradient id={a} cx="40%" cy="35%" r="65%">
                        <stop offset="0%" style={stop("c2")} />
                        <stop offset="55%" style={stop("c1")} />
                        <stop offset="100%" style={stop("c1", 0)} />
                    </radialGradient>
                    <radialGradient id={b} cx="50%" cy="50%" r="60%">
                        <stop offset="0%" style={stop("hi", 0.9)} />
                        <stop offset="45%" style={stop("c2", 0.75)} />
                        <stop offset="100%" style={stop("base", 0)} />
                    </radialGradient>
                    <radialGradient id={shade} cx="50%" cy="52%" r="48%">
                        <stop offset="0%" style={stop("black", 0.34)} />
                        <stop offset="100%" style={stop("black", 0)} />
                    </radialGradient>
                </defs>
                <rect width="100" height="100" style={fill("base")} />
                <Motif seed={seed} a={a} b={b} />
                <rect width="100" height="100" style={{ fill: `url(#${shade})` }} />
            </svg>
            <span className="av-ini">{initialsOf(name)}</span>
        </span>
    );
}
