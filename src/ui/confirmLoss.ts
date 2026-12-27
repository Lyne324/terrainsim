// Confirmation before operations that discard the computed
// history (M7 finishing). Regenerating the initial state —
// generation, manual-specification apply, regeneration of
// unlocked elements, project/history load — resets the
// computation to step 0 and drops the edit log. When there
// is nothing to lose (no computed steps and no edits) no
// confirmation is shown; otherwise the dialog names
// exactly what disappears. Kept things (locked elements,
// branches and saved histories in IndexedDB, autosaves)
// are stated by the caller via `keptNote` when relevant.
//
// Pure functions so the loss accounting and the
// cancel/proceed decision are unit-testable without a DOM.

export interface LossState {
  /** Steps computed in the active history. */
  completedSteps: number;
  /** Entries in the active edit log. */
  editCount: number;
  /** Discrete events recorded in the active history. */
  eventCount?: number;
}

/**
 * What would be lost, in words, or null when the operation
 * loses nothing and must not prompt.
 */
export function lossDescription(state: LossState): string | null {
  const parts: string[] = [];
  if (state.completedSteps > 0) {
    parts.push(`計算済みの履歴 ${state.completedSteps} ステップ`);
  }
  if (state.editCount > 0) {
    parts.push(`編集ログ ${state.editCount} 件`);
  }
  if ((state.eventCount ?? 0) > 0) {
    parts.push(`イベント記録 ${state.eventCount} 件`);
  }
  return parts.length > 0 ? parts.join('と') : null;
}

/**
 * Confirmation message for `action`, or null when nothing
 * would be lost (proceed without prompting).
 */
export function discardConfirmMessage(
  action: string,
  state: LossState,
  keptNote?: string,
): string | null {
  const loss = lossDescription(state);
  if (loss === null) return null;
  const kept = keptNote === undefined ? '' : `${keptNote}`;
  return `${action}を実行すると、${loss}が失われ、計算はステップ0からやり直しになります。${kept}よろしいですか？`;
}

/**
 * Decide whether a destructive operation may proceed.
 * `confirm` is only called when something would be lost;
 * cancelling returns false and the caller must leave every
 * piece of state (history, edit log, locks, form values)
 * exactly as it was before the operation was requested.
 */
export function shouldProceed(
  action: string,
  state: LossState,
  confirm: (message: string) => boolean,
  keptNote?: string,
): boolean {
  const message = discardConfirmMessage(action, state, keptNote);
  if (message === null) return true;
  return confirm(message);
}
