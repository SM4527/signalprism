import { Aperture } from "lucide-react";
import Link from "next/link";
import { ThemeToggle } from "@/components/theme-toggle";

const LINKS = [
  ["/", "Signals"],
  ["/watchlist", "Watchlist"],
  ["/investors", "Investors"],
  ["/rules", "Rules"],
  ["/status", "Status"],
] as const;

export function Nav({ mode }: { mode: "mock" | "live" }) {
  return (
    <nav className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-slate-800 bg-slate-900 px-6 py-2 text-sm text-white">
      <Aperture className="size-4 text-sky-400" aria-hidden />
      <span className="font-semibold">SignalPrism</span>
      {mode === "live" && (
        <span className="rounded bg-blue-600 px-1.5 py-0.5 text-[11px] font-bold uppercase text-white">
          Personal
        </span>
      )}
      {LINKS.map(([href, label]) => (
        <Link key={href} href={href} className="text-slate-300 hover:text-white">
          {label}
        </Link>
      ))}
      <div className="-my-1.5 ml-auto">
        <ThemeToggle />
      </div>
    </nav>
  );
}
