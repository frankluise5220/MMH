// Selection is always explicit here. Each control owns its empty/all encoding and commit timing.
export function toggleSelection<T extends string>(current: readonly T[], value: T): T[] {
  return current.includes(value) ? current.filter((item) => item !== value) : [...current, value];
}

export function includesGroup(selected: ReadonlySet<string>, values: readonly string[]) {
  return values.every((value) => selected.has(value));
}

export function toggleSelectionGroup(current: readonly string[], values: readonly string[]): string[] {
  const selected = new Set(current);
  if (includesGroup(selected, values)) {
    const removed = new Set(values);
    return current.filter((value) => !removed.has(value));
  }
  for (const value of values) selected.add(value);
  return Array.from(selected);
}

// An untouched search applies all matches. A draft (including []) takes precedence.
export function resolveFilterDraft(draft: string[] | null, searching: boolean, visible: string[]) {
  if (!searching) return draft;
  if (draft === null) return visible;
  const checked = new Set(draft);
  return visible.filter((value) => checked.has(value));
}
