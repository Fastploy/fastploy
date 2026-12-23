import { createContext } from "react";

/** The App whose card the pointer rests on or the keyboard is on, whose lines move. */
export const AimedAppContext = createContext<string | undefined>(undefined);
