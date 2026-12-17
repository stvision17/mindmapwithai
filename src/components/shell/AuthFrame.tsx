import { brand } from "@/brand";
import { Logo } from "./Logo";

/** Logged-out pages: brand illustration beside a form card (stacked on narrow screens). */
export function AuthFrame({ children }: { children: React.ReactNode }) {
  return (
    <main className="grid min-h-dvh flex-1 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]">
      <aside className="relative hidden overflow-hidden border-r border-border bg-primary-soft lg:flex lg:flex-col lg:justify-between lg:p-12">
        <Logo />
        <MindmapIllustration />
        <div>
          <p className="text-[1.75rem] leading-snug font-bold tracking-tight text-primary-soft-foreground">
            {brand.loginHeadline[0]}
            <br />
            {brand.loginHeadline[1]}
          </p>
          <p className="mt-3 max-w-md text-primary-soft-foreground/80">{brand.loginTags}</p>
          {brand.company && (
            <p className="mt-8 text-xs font-semibold tracking-[0.14em] text-primary-soft-foreground/70">{brand.company}</p>
          )}
        </div>
      </aside>
      <div className="flex items-center justify-center px-4 py-10 sm:px-8">
        <div className="w-full max-w-sm">
          <div className="mb-8 lg:hidden">
            <Logo />
          </div>
          <div className="space-y-5">{children}</div>
        </div>
      </div>
    </main>
  );
}

const NODES = [
  { x: 330, y: 70, w: 112, label: 0, b: 1 },
  { x: 360, y: 160, w: 100, label: 1, b: 4 },
  { x: 330, y: 250, w: 112, label: 2, b: 2 },
  { x: 40, y: 95, w: 92, label: 3, b: 6 },
  { x: 30, y: 225, w: 100, label: 4, b: 3 },
];

function MindmapIllustration() {
  const cx = 240;
  const cy = 170;
  return (
    <svg viewBox="0 0 480 340" aria-hidden className="mx-auto my-10 w-full max-w-lg">
      {NODES.map((n) => {
        const right = n.x > cx;
        const ex = right ? n.x : n.x + n.w;
        const ey = n.y + 18;
        const sx = right ? cx + 62 : cx - 62;
        const mx = (sx + ex) / 2;
        return (
          <path
            key={n.label}
            d={`M${sx} ${cy} C${mx} ${cy} ${mx} ${ey} ${ex} ${ey}`}
            fill="none"
            stroke={`var(--branch-${n.b})`}
            strokeWidth="3"
            strokeLinecap="round"
          />
        );
      })}
      <rect x={cx - 66} y={cy - 26} width="132" height="52" rx="26" fill="var(--primary)" />
      <text x={cx} y={cy + 6} textAnchor="middle" fontSize="17" fontWeight="700" fill="var(--primary-foreground)">
        {brand.loginArt.center}
      </text>
      {NODES.map((n) => (
        <g key={n.label}>
          <rect x={n.x} y={n.y} width={n.w} height="36" rx="12" fill="var(--card)" stroke={`var(--branch-${n.b})`} strokeWidth="2" />
          <circle cx={n.x + 16} cy={n.y + 18} r="4.5" fill={`var(--branch-${n.b})`} />
          <text x={n.x + 28} y={n.y + 23} fontSize="14" fontWeight="600" fill="var(--foreground)">
            {brand.loginArt.labels[n.label]}
          </text>
        </g>
      ))}
    </svg>
  );
}
