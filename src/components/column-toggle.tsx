"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { COLUMNS_COOKIE } from "@/lib/columns";

/** Which optional Signals columns to show (pe, pebuy, dma, r30, r90); remembered in a cookie so the server renders them without a flash. */
export function ColumnToggle({ initial, benchmark }: { initial: string[]; benchmark: string }) {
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
      <label className="flex items-center gap-1" title="Price return 30 days after the first close following the filing, minus the benchmark's, in percentage points">
        <input type="checkbox" checked={on.includes("r30")} onChange={(e) => toggle("r30", e.target.checked)} /> 30d vs {benchmark}
      </label>
      <label className="flex items-center gap-1" title="Price return 90 days after the first close following the filing, minus the benchmark's, in percentage points">
        <input type="checkbox" checked={on.includes("r90")} onChange={(e) => toggle("r90", e.target.checked)} /> 90d vs {benchmark}
      </label>
    </fieldset>
  );
}
