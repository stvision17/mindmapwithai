"use client";

import { useEffect, useSyncExternalStore } from "react";

const noopSubscribe = () => () => {};

/**
 * False during SSR and while React hydrates; true once this component is interactive. Also
 * marks `<html data-hydrated>` (e2e waits on it). Auth forms keep their submit button disabled
 * until then, so a press before hydration cannot fall through to a native form post.
 */
export function useHydrated(): boolean {
  const hydrated = useSyncExternalStore(noopSubscribe, () => true, () => false);
  useEffect(() => {
    document.documentElement.dataset.hydrated = "true";
  }, []);
  return hydrated;
}
