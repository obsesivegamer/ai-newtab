import { useEffect, useRef } from "react";

/**
 * Load settings when the modal is closed. `refresh` is true only after the
 * modal was actually open, and the loaded value is handed over in the same
 * call so a caller can apply a new archive address and a library refresh
 * together. Refreshing before that load would send a saved password to the
 * previous host.
 */
export function useSettingsClose<T>(
  open: boolean,
  load: () => Promise<T>,
  apply: (value: T, refresh: boolean) => void,
) {
  const wasOpen = useRef(false);
  const loadRef = useRef(load);
  const applyRef = useRef(apply);
  loadRef.current = load;
  applyRef.current = apply;

  useEffect(() => {
    if (open) {
      wasOpen.current = true;
      return;
    }
    const refresh = wasOpen.current;
    wasOpen.current = false;
    let cancel = false;
    void loadRef.current().then((value) => {
      if (!cancel) applyRef.current(value, refresh);
    });
    return () => {
      cancel = true;
    };
  }, [open]);
}
