const held = new Map<HTMLElement, { count: number; original: boolean }>();

/** Suppress background interaction without changing a sibling's pre-existing inert state. */
export function holdModalBackground(sheet: HTMLElement): () => void {
  const heldHere: HTMLElement[] = [];
  let child: HTMLElement | null = sheet.parentElement;
  while (child?.parentElement) {
    const parent: HTMLElement = child.parentElement;
    for (const sibling of Array.from(parent.children)) {
      if (!(sibling instanceof HTMLElement) || sibling === child) continue;
      const entry = held.get(sibling) ?? { count: 0, original: sibling.inert };
      entry.count += 1; held.set(sibling, entry); sibling.inert = true; heldHere.push(sibling);
    }
    if (parent === document.body) break;
    child = parent;
  }
  return () => {
    for (const element of heldHere) {
      const entry = held.get(element);
      if (!entry) continue;
      entry.count -= 1;
      if (!entry.count) { element.inert = entry.original; held.delete(element); }
    }
  };
}
