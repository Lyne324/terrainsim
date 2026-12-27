// Browser file save/open helpers (spec 9.3, M7 stage A):
// download as the baseline, File System Access API
// overwrite when the browser provides it. Kept separate
// from the pure encoders so tests never touch the DOM.

export interface SaveFileHandleLike {
  name: string;
  createWritable(): Promise<{
    write(data: Blob): Promise<void>;
    close(): Promise<void>;
  }>;
}

interface FilePickerWindow {
  showSaveFilePicker?: (options: {
    suggestedName?: string;
    types?: { description: string; accept: Record<string, string[]> }[];
  }) => Promise<SaveFileHandleLike>;
}

export function fileSystemAccessAvailable(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof (window as unknown as FilePickerWindow).showSaveFilePicker ===
      'function'
  );
}

/** Downloads a blob through a temporary anchor element. */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // Revoke after the click has been dispatched; revoking
  // synchronously can cancel the download in some browsers.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function downloadBytes(
  bytes: Uint8Array,
  filename: string,
  mimeType: string,
): void {
  downloadBlob(new Blob([bytes as BlobPart], { type: mimeType }), filename);
}

export function downloadText(
  text: string,
  filename: string,
  mimeType = 'application/json',
): void {
  downloadBlob(new Blob([text], { type: mimeType }), filename);
}

/**
 * Asks for a save location through the File System Access
 * API. Returns null when unavailable or the user cancels;
 * callers fall back to downloadBlob. The returned handle
 * can be kept for overwrite saves (spec 9.3).
 */
export async function pickSaveFile(
  suggestedName: string,
  description: string,
  accept: Record<string, string[]>,
): Promise<SaveFileHandleLike | null> {
  const picker = (window as unknown as FilePickerWindow).showSaveFilePicker;
  if (typeof picker !== 'function') return null;
  try {
    return await picker({
      suggestedName,
      types: [{ description, accept }],
    });
  } catch {
    // AbortError (user cancelled) or a permission failure:
    // both mean "no handle", the caller decides.
    return null;
  }
}

export async function writeToHandle(
  handle: SaveFileHandleLike,
  blob: Blob,
): Promise<void> {
  const writable = await handle.createWritable();
  await writable.write(blob);
  await writable.close();
}
