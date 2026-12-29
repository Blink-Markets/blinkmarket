import type { Metadata } from "next";
import { withBase } from "../../lib/base-path.ts";
import { openGraphFor, twitterFor } from "../../lib/seo.ts";
import styles from "./page.module.css";

const DESCRIPTION = "Meet the Blink team: Brian Huang, Shamshuddin Shaik, ivc and Masa.";

export const metadata: Metadata = {
  title: "Team",
  description: DESCRIPTION,
  alternates: { canonical: "/team/" },
  openGraph: openGraphFor("/team/", "Team · Blink", DESCRIPTION),
  twitter: twitterFor("Team · Blink", DESCRIPTION),
};

type Platform = "X" | "Farcaster" | "GitHub";

type Member = {
  name: string;
  email?: string;
  image: string;
  imageWidth: number;
  imageHeight: number;
  pixelArt?: boolean;
  social: {
    platform: Platform;
    handle: string;
    href: string;
  };
};

const members: Member[] = [
  {
    name: "Brian Huang",
    email: "work@kxhuang.dev",
    image: "/team/brian-huang.png",
    imageWidth: 800,
    imageHeight: 800,
    pixelArt: true,
    social: {
      platform: "X",
      handle: "@BrianHuang18",
      href: "https://x.com/BrianHuang18",
    },
  },
  {
    name: "Shamshuddin Shaik",
    email: "dedsecshamshu@proton.me",
    image: "/team/shamshuddin-shaik.jpg",
    imageWidth: 800,
    imageHeight: 800,
    social: {
      platform: "X",
      handle: "@shamshaik006",
      href: "https://x.com/shamshaik006",
    },
  },
  {
    name: "ivc",
    email: "hi@ivc.lol",
    image: "/team/ivc.png",
    imageWidth: 688,
    imageHeight: 688,
    pixelArt: true,
    social: {
      platform: "Farcaster",
      handle: "@ivc",
      href: "https://farcaster.xyz/ivc",
    },
  },
  {
    name: "Masa",
    image: "/team/masa.jpg",
    imageWidth: 800,
    imageHeight: 800,
    social: {
      platform: "GitHub",
      handle: "@masaun",
      href: "https://github.com/masaun",
    },
  },
];

/** The drawn width of a photo: see .photo and .grid in page.module.css. */
const PHOTO_SIZES = "(max-width: 420px) 104px, (max-width: 640px) 128px, (max-width: 1040px) 45vw, (max-width: 1344px) 22vw, 270px";

/** The webp copies of a photo (name-<width>.webp), resized from the file in `image`, which stays as the fallback. */
function webpSet({ image, imageWidth }: Member): string {
  const name = image.replace(/\.\w+$/, "");
  return [384, 560, imageWidth].map((width) => `${withBase(`${name}-${width}.webp`)} ${width}w`).join(", ");
}

function MailIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <rect x="3" y="5" width="18" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" />
      <path d="m4 7 8 6 8-6" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
    </svg>
  );
}

function SocialIcon({ platform }: { platform: Platform }) {
  if (platform === "X") {
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" fill="currentColor" />
      </svg>
    );
  }
  if (platform === "GitHub") {
    return (
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8Z" fill="currentColor" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M5 21V11a7 7 0 0 1 14 0v10" fill="none" stroke="currentColor" strokeWidth="1.9" />
      <path d="M9 21v-9a3 3 0 0 1 6 0v9M3.5 21h17" fill="none" stroke="currentColor" strokeWidth="1.9" />
    </svg>
  );
}

export default function TeamPage() {
  return (
    <section className="container section">
      <span className="eyebrow">Team</span>
      <h1 className={styles.title}>The people behind Blink</h1>
      <p className={`prose ${styles.lede}`}>
        Four people, one shared record: every forecast leaves a trail.
      </p>

      <div className={styles.grid}>
        {members.map((member, index) => (
          <article key={member.name} className={styles.member}>
            <span className={styles.number}>{String(index + 1).padStart(2, "0")}</span>
            {/* Plain img: the Pages build is a static export without an image optimizer. */}
            {/* Lazy: React lists an eager image as a preload in the page's payload, so every page that prefetches
                the Team link would download all the photos. */}
            <picture className={styles.picture}>
              <source type="image/webp" srcSet={webpSet(member)} sizes={PHOTO_SIZES} />
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                className={member.pixelArt ? `${styles.photo} ${styles.pixelArt}` : styles.photo}
                src={withBase(member.image)}
                alt={member.name}
                loading="lazy"
                width={member.imageWidth}
                height={member.imageHeight}
              />
            </picture>
            <div className={styles.details}>
              <h2 className={styles.name}>{member.name}</h2>
              <div className={styles.links}>
                {member.email ? (
                  <a className={styles.contactLink} href={`mailto:${member.email}`}>
                    <MailIcon />
                    <span>
                      {member.email.split("@")[0]}@
                      <wbr />
                      {member.email.split("@")[1]}
                    </span>
                  </a>
                ) : null}
                <a
                  className={styles.contactLink}
                  href={member.social.href}
                  aria-label={`${member.name} on ${member.social.platform}`}
                >
                  <SocialIcon platform={member.social.platform} />
                  <span>
                    <span className={styles.platform}>{member.social.platform}</span>
                    {member.social.handle}
                  </span>
                </a>
              </div>
            </div>
          </article>
        ))}
      </div>

    </section>
  );
}
