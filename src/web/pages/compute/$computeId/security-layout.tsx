import type { ReactNode } from "react";
import { useRef } from "react";
import { useActiveSection } from "@/web/components/custom/settings-sections";
import { scrollToSection } from "@/web/components/custom/settings-sections.utils";
import { HelpHint } from "@/web/components/ui/help-hint";
import { cn } from "@/web/lib/utils/utils";

export type SecurityNavItem = { id: string; title: string; icon: ReactNode; meta?: ReactNode; danger?: boolean };

const sectionId = (id: string) => `security-${id}`;

/**
 * The Security tab's frame: a sticky list of its sections beside them, marking the one being read. The sections carry
 * `data-settings-section`, so the settings pages' reading position works here too.
 */
export function SecurityLayout({ nav, children }: { nav: SecurityNavItem[]; children: ReactNode }) {
    const mainRef = useRef<HTMLDivElement>(null);
    const [active, pick] = useActiveSection(mainRef, nav.map(({ id }) => id).join(","));
    return (
        <div className="cp-sec">
            <nav className="cp-sec-nav" aria-label="Security sections">
                {nav.map((item) => (
                    <a
                        key={item.id}
                        href={`#${sectionId(item.id)}`}
                        className="nav-item"
                        aria-current={active === item.id ? "location" : undefined}
                        onClick={(event) => {
                            event.preventDefault();
                            pick(item.id);
                            scrollToSection(document.getElementById(sectionId(item.id)));
                        }}
                    >
                        {item.icon}
                        <span className="label">{item.title}</span>
                        {item.meta !== undefined && (
                            <span className={cn("meta", item.danger && "danger-text")}>{item.meta}</span>
                        )}
                    </a>
                ))}
            </nav>
            <div ref={mainRef} className="cp-sec-main">
                {children}
            </div>
        </div>
    );
}

/** One of the tab's sections, with its heading, count, explanation and actions on one line. */
export function SecuritySection({
    id,
    title,
    count,
    help,
    actions,
    children,
}: {
    id: string;
    title?: string;
    count?: ReactNode;
    help?: ReactNode;
    actions?: ReactNode;
    children: ReactNode;
}) {
    return (
        <section id={sectionId(id)} data-settings-section={id} aria-label={title ?? id} className="cp-sec-sec">
            {title && <SecurityHead level="h2" title={title} count={count} help={help} actions={actions} />}
            {children}
        </section>
    );
}

/** A part of a section, such as Blocked countries under Blocking. */
export function SecuritySubHead({
    title,
    count,
    help,
    actions,
    first,
}: {
    title: string;
    count?: ReactNode;
    help?: ReactNode;
    actions?: ReactNode;
    first?: boolean;
}) {
    return <SecurityHead level="h3" title={title} count={count} help={help} actions={actions} first={first} />;
}

function SecurityHead({
    level,
    title,
    count,
    help,
    actions,
    first,
}: {
    level: "h2" | "h3";
    title: string;
    count?: ReactNode;
    help?: ReactNode;
    actions?: ReactNode;
    first?: boolean;
}) {
    const Heading = level;
    return (
        <div className={cn(level === "h2" ? "section-head" : "cp-sub-head", first && "first")}>
            <Heading>{title}</Heading>
            {count !== undefined && <span className="count">{count}</span>}
            {help && <HelpHint label={`About ${title}`}>{help}</HelpHint>}
            {actions && <div className="actions">{actions}</div>}
        </div>
    );
}
