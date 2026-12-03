"use client";

import { useEffect, useState } from "react";
import type { Features } from "@/lib/features";

/**
 * The signed-in user's own paid bundles. `initial` (from a server parent) is used as is; without it they are
 * fetched once from GET /api/account/features. null while unknown (nothing is blocked then; the server still is).
 */
export function useFeatures(initial?: Features | null): Features | null {
  const [features, setFeatures] = useState<Features | null>(initial ?? null);
  const given = initial !== undefined;
  useEffect(() => {
    if (given) return;
    let alive = true;
    fetch("/api/account/features", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((b: { features?: Features } | null) => {
        if (alive && b?.features) setFeatures(b.features);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [given]);
  return given ? (initial ?? null) : features;
}
