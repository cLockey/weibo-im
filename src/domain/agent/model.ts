/** Codex uses square brackets for effort suffixes. Accept model IDs, never URLs or config fragments. */
export function isCustomModelId(value: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9._+:/@-]{0,199}$/.test(value)
    && !value.includes("//") && !/^sk-/i.test(value);
}
