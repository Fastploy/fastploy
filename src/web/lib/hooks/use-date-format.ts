import { createContext, useContext, useMemo } from "react";
import { dateFormat } from "@/shared/format/date";
import type { TimeZoneChoice } from "@/web/lib/utils/browser-prefs.utils";

export interface TimeZoneSetting {
    choice: TimeZoneChoice;
    /** The browser's own zone, such as "Europe/Paris"; undefined until it is known. */
    localZone: string | undefined;
    timeZone: string;
    choose(choice: TimeZoneChoice): void;
}

/** UTC until a provider says otherwise, as in tests that render one component. */
export const TimeZoneContext = createContext<TimeZoneSetting>({
    choice: "local",
    localZone: undefined,
    timeZone: "UTC",
    choose: () => undefined,
});

export function useTimeZoneSetting() {
    return useContext(TimeZoneContext);
}

/** Date formatters in the zone the person picked: their own by default, or UTC. */
export function useDateFormat() {
    const { timeZone } = useContext(TimeZoneContext);
    return useMemo(() => dateFormat(timeZone), [timeZone]);
}
