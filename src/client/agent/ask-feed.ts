import { createContext } from "react";

/** The workspace owns the resizable sidebar. The feed only requests that it open. */
export const AskFeedAgent = createContext<(() => void) | null>(null);
