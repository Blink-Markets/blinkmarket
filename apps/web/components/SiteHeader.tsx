"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import styles from "./SiteHeader.module.css";

const links = [
  { href: "/markets", label: "Markets" },
  { href: "/how-it-works", label: "How it works" },
  { href: "/docs", label: "Docs" },
];

export function SiteHeader() {
  const [open, setOpen] = useState(false);
  // The drawer is only mounted while open or animating closed, so the closed
  // nav leaves no off-canvas box in the layout at all.
  const [mounted, setMounted] = useState(false);
  const openMenu = () => {
    setMounted(true);
    requestAnimationFrame(() => requestAnimationFrame(() => setOpen(true)));
  };
  const closeMenu = useCallback(() => {
    setOpen(false);
    const delay = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 300;
    window.setTimeout(() => setMounted(false), delay);
  }, []);
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeMenu();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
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
        type="button"
        className={styles.menuButton}
        aria-expanded={open}
        aria-controls="primary-nav"
        onClick={() => (open ? closeMenu() : openMenu())}
      >
        Menu
      </button>
      <div className={styles.backdrop} data-open={open ? "true" : undefined} onClick={closeMenu} aria-hidden="true" />
      <nav id="primary-nav" aria-label="Primary" className={styles.nav} data-open={open ? "true" : undefined} data-mounted={mounted ? "true" : undefined}>
        <button type="button" className={styles.closeButton} onClick={closeMenu}>
          Close
        </button>
        {links.map((l) => (
          <Link key={l.href} href={l.href} onClick={closeMenu}>{l.label}</Link>
        ))}
        <a href="https://github.com/Blink-Markets/blinkmarket" onClick={closeMenu}>GitHub</a>
      </nav>
    </header>
  );
}
