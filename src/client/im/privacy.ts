"use client";

import { createContext, useContext } from "react";

const storageKey = "weibo-im.privacy-mode";

// Device-wide so switching accounts never reveals the next account's identity.
export const PrivacyMode = createContext(false);

export function usePrivacyMode() {
  return useContext(PrivacyMode);
}

export function readPrivacyMode() {
  try {
    return typeof window !== "undefined" && localStorage.getItem(storageKey) === "true";
  } catch {
    return false;
  }
}

export function savePrivacyMode(enabled: boolean) {
  try {
    localStorage.setItem(storageKey, String(enabled));
  } catch {
    // The in-memory switch still works when persistent storage is disabled.
  }
}
