"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";

type Group = { group: string; pages: { href: string; title: string }[] };

export function Sidebar({ groups }: { groups: Group[] }) {
  // The static export uses trailingSlash, where usePathname() returns "/docs/agents/"; compare without it.
  const pathname = usePathname().replace(/(.)\/$/, "$1");
  const ref = useRef<HTMLDetailsElement>(null);
  const current = groups.flatMap((g) => g.pages).find((p) => p.href === pathname);

  // Closed by default (no open-then-close jump on mobile). At >=768px the nav is always shown:
  // CSS does it via ::details-content; this keeps it open for browsers without that selector.
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 768px)");
    const sync = () => {
      if (ref.current) ref.current.open = mq.matches;
    };
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, [pathname]);

  return (
    <aside className="docs-sidebar">
      <nav aria-label="Docs navigation">
      <details ref={ref} className="docs-nav">
        <summary>Menu · {current?.title ?? "Docs"}</summary>
        <div className="docs-navgroups">
          {groups.map((g) => (
            <div className="docs-navgroup" key={g.group}>
              <p className="docs-navgroup-label">{g.group}</p>
              <ul>
                {g.pages.map((p) => (
                  <li key={p.href}>
                    <PageLink href={p.href} current={pathname === p.href} title={p.title} />
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </details>
      </nav>
    </aside>
  );
}

// Every page of the docs is on screen in the sidebar, and prefetching them all is about 270 KB. One is fetched
// when the pointer or the keyboard reaches its link.
function PageLink({ href, current, title }: { href: string; current: boolean; title: string }) {
  const [reached, setReached] = useState(false);
  const reach = () => setReached(true);
  return (
    <Link href={href} prefetch={reached ? null : false} onPointerEnter={reach} onFocus={reach} aria-current={current ? "page" : undefined}>
      {title}
    </Link>
  );
}
