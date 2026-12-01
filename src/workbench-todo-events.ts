// #1045: who must hear that an item's to-do list changed. A leaf module with no imports, so the one writer of the list
// (workbench-todos.ts) and the to-do file built from it (workbench-item-todos.ts) meet here without an import cycle.

type Listener = (itemId: string) => void
const listeners: Listener[] = []

export function onTodosChanged(listener: Listener): void { listeners.push(listener) }

/** Called after every write of the to-do list; a listener's failure never fails the write itself. */
export function todosChanged(itemId: string): void {
  for (const l of listeners) {
    try { l(itemId) } catch { /* the full pass catches up */ }
  }
}
