"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { COLUMNS_COOKIE } from "@/lib/columns";

/** Which optional Signals columns to show (pe, pebuy, dma); remembered in a cookie so the server renders them without a flash. */
export function ColumnToggle({ initial }: { initial: string[] }) {
  const router = useRouter();
  const [on, setOn] = useState<string[]>(initial);

  function toggle(col: string, checked: boolean) {
    const next = checked ? [...new Set([...on, col])] : on.filter((c) => c !== col);
    setOn(next);
    document.cookie = `${COLUMNS_COOKIE}=${next.join(",")}; path=/; max-age=31536000; SameSite=Lax`;
    router.refresh();
  }

  return (
    <fieldset className="flex items-center gap-3 text-sm" data-testid="column-toggle">
      <legend className="sr-only">Optional columns</legend>
      <span className="text-muted-foreground">Columns:</span>
      <label className="flex items-center gap-1">
        <input type="checkbox" checked={on.includes("pe")} onChange={(e) => toggle("pe", e.target.checked)} /> P/E
      </label>
      <label className="flex items-center gap-1" title="Price the insider paid ÷ trailing EPS">
        <input type="checkbox" checked={on.includes("pebuy")} onChange={(e) => toggle("pebuy", e.target.checked)} /> P/E (buy)
      </label>
      <label className="flex items-center gap-1">
        <input type="checkbox" checked={on.includes("dma")} onChange={(e) => toggle("dma", e.target.checked)} /> vs 200-DMA
      </label>
    </fieldset>
  );
}
