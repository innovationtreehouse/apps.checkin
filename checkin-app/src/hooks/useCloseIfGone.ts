import { useState } from "react";

/**
 * For a dialog whose save a 409 refused: call the returned function with the row's id once the list has
 * been reread, and `close` runs if the row is no longer in it. The check runs on the next render, where
 * `isListed` sees the reread list; the handler that awaited the reread still holds the old one.
 */
export function useCloseIfGone(isListed: (id: number) => boolean, close: (id: number) => void): (id: number) => void {
  const [checkId, setCheckId] = useState<number | null>(null);
  if (checkId !== null) {
    setCheckId(null);
    if (!isListed(checkId)) close(checkId);
  }
  return setCheckId;
}
