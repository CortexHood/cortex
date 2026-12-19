// Actions are open-ended names, so nothing here lists them. Colours are handed out in the order the agent
// first did each thing (the server reports that order), so the same action keeps its colour across reloads
// and one never seen before gets the next colour without any code change. With more actions than colours they
// repeat: colour only helps the eye follow a row, and the name written beside it is what identifies it.
const PALETTE = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#8f6fe8', '#2fb5c7'];
const slot = new Map<string, number>();

/** Tell the palette about actions in the order they were first seen, oldest first. */
export function registerActions(inOrder: string[]) {
  for (const a of inOrder) if (!slot.has(a)) slot.set(a, slot.size);
}

export function colorOf(action: string): string {
  if (!slot.has(action)) slot.set(action, slot.size); // something brand new, seen before the server listed it
  return PALETTE[slot.get(action)! % PALETTE.length];
}

/** How long an action counts as new after the first time the agent ever does it. */
export const NEW_MS = 120_000;
