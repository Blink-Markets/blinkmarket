"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { whenIdle } from "../lib/when-idle.ts";
import { Link } from "./Link";
import styles from "./SiteHeader.module.css";

const links = [
  { href: "/markets", label: "Markets" },
  { href: "/dashboard", label: "Dashboard" },
  { href: "/how-it-works", label: "How it works" },
  { href: "/team", label: "Team" },
  { href: "/docs", label: "Docs" },
];

/** Below this width the links are in the menu; the same width as in SiteHeader.module.css. */
const PHONE = "(max-width: 700px)";

export function SiteHeader() {
  const [open, setOpen] = useState(false);
  // The drawer is only mounted while open or animating closed, so the closed
  // nav leaves no off-canvas box in the layout at all.
  const [mounted, setMounted] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const nav = useRef<HTMLElement>(null);
  const unmount = useRef<number | undefined>(undefined);
  const router = useRouter();
  // The static export has a slash at the end of a path.
  const pathname = usePathname().replace(/(.)\/$/, "$1");
  // One of these is likely opened next, and reaching a link leaves too little time to fetch its page on a slow line. The
  // router keeps what it has, so moving on to another page adds only the first one.
  useEffect(
    () =>
      whenIdle(() => {
        for (const link of links) if (link.href !== pathname) router.prefetch(link.href);
      }),
    [pathname, router],
  );
  const openMenu = () => {
    // Opened again while it was still sliding away: it must not be taken down a moment later.
    window.clearTimeout(unmount.current);
    setMounted(true);
    requestAnimationFrame(() => requestAnimationFrame(() => setOpen(true)));
  };
  const closeMenu = useCallback(() => {
    setOpen(false);
    const delay = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 300;
    unmount.current = window.setTimeout(() => setMounted(false), delay);
    // Only while the focus is in the menu: a tap on a link moves on, and nothing else is taken over.
    if (nav.current?.contains(document.activeElement)) menuButton.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    if (!open) return;
    // A wider window (a turned phone, a smaller zoom) has no menu, so nothing may hold the focus there.
    const phone = window.matchMedia(PHONE);
    const onWidth = () => {
      if (!phone.matches) closeMenu();
    };
    phone.addEventListener("change", onWidth);
    onWidth();
    const items = () => [...nav.current!.querySelectorAll<HTMLElement>("button, a")];
    items()[0]!.focus({ preventScroll: true });
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeMenu();
      if (event.key !== "Tab") return;
      // The menu covers the page, so Tab stays in it.
      const all = items();
      const at = all.indexOf(document.activeElement as HTMLElement);
      const next = event.shiftKey ? at - 1 : at + 1;
      if (at !== -1 && next >= 0 && next < all.length) return;
      event.preventDefault();
      all.at(event.shiftKey ? -1 : 0)!.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      phone.removeEventListener("change", onWidth);
      window.removeEventListener("keydown", onKey);
    };
  }, [open, closeMenu]);
  return (
    <header className={`container ${styles.header}`}>
      <Link href="/" className={styles.wordmark} aria-label="Blink home">
        <svg className={styles.eye} viewBox="0 0 34 22" aria-hidden="true">
          <g className={styles.lid}>
            <path d="M2 11 Q17 -3 32 11 Q17 25 2 11 Z" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinejoin="round" />
            <circle cx="17" cy="11" r="5.2" fill="currentColor" />
            <circle cx="19" cy="9" r="1.4" style={{ fill: "var(--terracotta)" }} />
          </g>
        </svg>
        <span>Blink</span>
      </Link>
      <button
        ref={menuButton}
        type="button"
        className={styles.menuButton}
        aria-expanded={open}
        aria-controls="primary-nav"
        onClick={() => (open ? closeMenu() : openMenu())}
      >
        Menu
      </button>
      <div className={styles.backdrop} data-open={open ? "true" : undefined} onClick={closeMenu} aria-hidden="true" />
      <nav ref={nav} id="primary-nav" aria-label="Primary" className={styles.nav} data-open={open ? "true" : undefined} data-mounted={mounted ? "true" : undefined}>
        <button type="button" className={styles.closeButton} onClick={closeMenu}>
          Close
        </button>
        {links.map((l) => (
          <Link key={l.href} href={l.href} onClick={closeMenu}>{l.label}</Link>
        ))}
      </nav>
    </header>
  );
}
