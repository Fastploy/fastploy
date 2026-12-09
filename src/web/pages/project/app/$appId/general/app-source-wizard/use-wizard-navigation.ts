import { useState } from "react";
import type { StepId } from "./types";

export function useWizardNavigation() {
    const [navigation, setNavigation] = useState<{ step: StepId; history: StepId[] }>({ step: "source", history: [] });
    const goTo = (step: StepId) => setNavigation((current) => ({ step, history: [...current.history, current.step] }));
    const goBack = () =>
        setNavigation((current) => {
            const previous = current.history.at(-1);
            return previous ? { step: previous, history: current.history.slice(0, -1) } : current;
        });
    return { ...navigation, goTo, goBack };
}
