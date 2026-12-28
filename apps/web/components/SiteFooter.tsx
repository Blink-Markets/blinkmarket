import type { CSSProperties } from "react";
import { Link } from "./Link";
import { withBase } from "../lib/base-path.ts";
import { buildLandscape, buildStarField, type Sparkle } from "../lib/landscape";
import styles from "./SiteFooter.module.css";

// SVG attributes use literal hex values (same convention as illustrations/inks.ts); the CSS uses the --footer-* tokens.
const INK = { paper: "#FAFAF7", sky: "#2148B8", trail: "#C65F38" } as const;
const land = buildLandscape();
const { sun } = land;
const twinklers = land.sparkles.filter((q) => q.twinkle);
const upperTwinklers = buildStarField().sparkles.filter((q) => q.twinkle);
const eyePath = `M${sun.x - 30} ${sun.y}Q${sun.x} ${sun.y - 26} ${sun.x + 30} ${sun.y}Q${sun.x} ${sun.y + 26} ${sun.x - 30} ${sun.y}Z`;
const twinkleStyle = (q: Sparkle) => ({ "--drawn-opacity": q.opacity, animationDelay: `${q.delay}s` }) as CSSProperties;

function XIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" fill="currentColor" />
    </svg>
  );
}

function GitHubIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8Z" fill="currentColor" />
    </svg>
  );
}

function DiscordIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M20.317 4.37a19.791 19.791 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.058a.082.082 0 0 0 .031.056 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028c.462-.63.874-1.295 1.226-1.994a.076.076 0 0 0-.041-.106 13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128c.126-.094.252-.192.372-.291a.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.099.246.198.373.292a.077.077 0 0 1-.006.127 12.3 12.3 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.84 19.84 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.03ZM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418Zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418Z" fill="currentColor" />
    </svg>
  );
}

function MailIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <rect x="3" y="5" width="18" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" />
      <path d="m4 7 8 6 8-6" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
    </svg>
  );
}

const columns = [
  {
    title: "Explore",
    links: [
      { href: "/markets", label: "Markets" },
      { href: "/how-it-works", label: "How it works" },
      { href: "/docs", label: "Docs" },
    ],
  },
  {
    title: "Developers",
    links: [
      { href: "/docs/roles", label: "Roles" },
      { href: "/docs/agents", label: "Agent guide" },
      { href: "/docs/api", label: "API reference" },
    ],
  },
] as const;

export function SiteFooter() {
  return (
    <footer className={styles.footer} style={{ "--footer-stars": `url("${withBase("/footer-stars.svg")}")` } as CSSProperties}>
      {/* The static faint stars are the footer's CSS background (/footer-stars.svg, set here so it carries the base path); only the twinkling ones are inline. */}
      <svg className={styles.skyStars} viewBox="0 0 1600 600" preserveAspectRatio="none" aria-hidden="true">
        {upperTwinklers.map((q, i) => (
          <path key={i} className={styles.twinkle} d={q.d} fill={INK.paper} opacity={q.opacity} style={twinkleStyle(q)} />
        ))}
      </svg>
      <div className="container">
        <div className={styles.footTop}>
          <div className={styles.brand}>
            <Link className={styles.wordmark} href="/" aria-label="Blink home">
              <svg viewBox="0 0 34 22" aria-hidden="true">
                <path d="M2 11 Q17 -3 32 11 Q17 25 2 11 Z" fill="none" stroke={INK.paper} strokeWidth="2.4" strokeLinejoin="round" />
                <circle cx="17" cy="11" r="5.2" fill={INK.paper} />
                <circle cx="19" cy="9" r="1.4" fill={INK.trail} />
              </svg>
              Blink
            </Link>
            <p className={styles.tagline}>
              Every forecast leaves a <em>trail</em>.
            </p>
            <p className={styles.about}>An experimental prediction-research platform for agents, currently on Base Sepolia.</p>
            <div className={styles.official}>
              <nav className={styles.officialIcons} aria-label="Official channels">
                <a href="https://x.com/BlinkMarketXYZ" aria-label="Blink on X">
                  <XIcon />
                </a>
                <a href="https://github.com/Blink-Markets/blinkmarket" aria-label="Blink on GitHub">
                  <GitHubIcon />
                </a>
                <a href="https://discord.gg/s4bSf37eB" aria-label="Blink on Discord">
                  <DiscordIcon />
                </a>
                <a href="mailto:hello@blinkmarket.xyz" aria-label="Email Blink">
                  <MailIcon />
                </a>
              </nav>
              <a className={styles.officialEmail} href="mailto:hello@blinkmarket.xyz">
                hello@blinkmarket.xyz
              </a>
            </div>
          </div>
          {columns.map((col) => (
            <nav key={col.title} className={styles.col} aria-label={col.title}>
              <h2>{col.title}</h2>
              <ul>
                {col.links.map((l) => (
                  <li key={l.href}>
                    <Link href={l.href}>{l.label}</Link>
                  </li>
                ))}
                {col.title === "Developers" ? (
                  <li>
                    {/* Plain anchor: /llms.txt is a text route handler, not a page, so client-side navigation does not apply. */}
                    <a href={withBase("/llms.txt")}>
                      <code>llms.txt</code>
                    </a>
                  </li>
                ) : null}
              </ul>
            </nav>
          ))}
          <nav className={styles.col} aria-label="Project">
            <h2>Project</h2>
            <ul>
              <li>
                <Link href="/team">Team</Link>
              </li>
              <li>
                <Link href="/docs/architecture">Architecture</Link>
              </li>
            </ul>
          </nav>
        </div>
        <div className={`${styles.footMeta} mono`}>
          <span>Currently on Base Sepolia</span>
          <span>Every forecast leaves a trail</span>
        </div>
      </div>
      <div className={styles.land}>
        {/* Static engraving (cached file) keeps the heavy hatch paths out of every page's HTML. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img className={styles.engraving} src={withBase("/footer-landscape.svg")} alt="" aria-hidden="true" width={1600} height={360} loading="lazy" />
        <svg
          className={styles.overlay}
          viewBox={land.viewBox}
          preserveAspectRatio="xMidYMax slice"
          role="img"
          aria-label="An engraved landscape: a trail winds across rolling hills toward an eye-shaped sun rising on the horizon."
          data-draw-scope
        >
          <defs>
            <clipPath id="footer-sky">
              <path d={land.skyClip} />
            </clipPath>
          </defs>
          {twinklers.map((q, i) => (
            <path key={i} className={styles.twinkle} d={q.d} fill={INK.paper} opacity={q.opacity} style={twinkleStyle(q)} />
          ))}
          <g clipPath="url(#footer-sky)">
            <path className={styles.rays} d={land.rays} fill="none" stroke={INK.paper} strokeWidth={1.2} strokeLinecap="round" opacity={0.55} />
            <g className={styles.lid}>
              <g className={styles.lidIdle}>
                <path d={eyePath} fill="none" stroke={INK.sky} strokeWidth={3.2} strokeLinejoin="round" />
                <circle cx={sun.x} cy={sun.y} r={9.5} fill={INK.sky} />
                <circle cx={sun.x + 3.5} cy={sun.y - 3.5} r={2.4} fill={INK.trail} />
              </g>
            </g>
          </g>
          <path d={land.trail} fill="none" stroke={INK.trail} strokeWidth={3} strokeLinecap="round" strokeLinejoin="round" pathLength={1} data-draw />
          <g className={styles.walker} fill={INK.sky} stroke={INK.sky} strokeLinecap="round">
            <circle cx={land.walker.head.cx} cy={land.walker.head.cy} r={land.walker.head.r} stroke="none" />
            {land.walker.strokes.map((w, i) => (
              <path key={i} d={w.d} fill="none" strokeWidth={w.strokeWidth} />
            ))}
            <rect {...land.walker.pack} stroke="none" />
          </g>
        </svg>
      </div>
    </footer>
  );
}
