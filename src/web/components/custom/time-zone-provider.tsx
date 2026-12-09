import { type ReactNode, useEffect, useMemo, useSyncExternalStore } from "react";
import { TimeZoneContext, type TimeZoneSetting } from "@/web/lib/hooks/use-date-format";
import {
    displayTimeZone,
    documentCookies,
    LOCAL_ZONE_COOKIE,
    readTimeZonePrefs,
    rememberPref,
    TIME_ZONE_CHOICE_COOKIE,
    type TimeZoneChoice,
    type TimeZonePrefs,
} from "@/web/lib/utils/browser-prefs.utils";

const browserTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
// The browser's zone does not change while the page is open.
const unchanging = () => () => undefined;

// The choice lives in its cookie; picking one tells every reader on the page.
const choiceReaders = new Set<() => void>();
const subscribeToChoice = (onChange: () => void) => {
    choiceReaders.add(onChange);
    return () => {
        choiceReaders.delete(onChange);
    };
};
const cookieChoice = () => readTimeZonePrefs(documentCookies()).choice;

/**
 * Shows every time in the zone the person picked. `prefs` are the zone and choice the cookies remember; a browser
 * in another zone, or on its first visit, corrects the cookie here.
 */
export default function TimeZoneProvider({ prefs, children }: { prefs: TimeZonePrefs; children: ReactNode }) {
    const choice = useSyncExternalStore(subscribeToChoice, cookieChoice, () => prefs.choice);
    const localZone = useSyncExternalStore(unchanging, browserTimeZone, () => prefs.localZone);

    useEffect(() => {
        if (!localZone || localZone === prefs.localZone) return;
        rememberPref(LOCAL_ZONE_COOKIE, localZone);
    }, [localZone, prefs.localZone]);

    const setting = useMemo<TimeZoneSetting>(
        () => ({
            choice,
            localZone,
            timeZone: displayTimeZone({ choice, localZone }),
            choose(next: TimeZoneChoice) {
                // Radix tabs can report one pick twice (press, then focus): tell the readers once.
                if (next === cookieChoice()) return;
                rememberPref(TIME_ZONE_CHOICE_COOKIE, next);
                for (const onChange of choiceReaders) onChange();
            },
        }),
        [choice, localZone],
    );
    return <TimeZoneContext value={setting}>{children}</TimeZoneContext>;
}
