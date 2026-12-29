"use client";

import NextLink from "next/link";
import { useRouter } from "next/navigation";
import type { ComponentProps } from "react";

type Props = Omit<ComponentProps<typeof NextLink>, "href" | "prefetch" | "onPointerEnter" | "onFocus"> & { href: string };

// The link between the pages of this site. next/link fetches the page of every link on screen, and preloads that page's
// styles and fonts with it; the browser warns about each one the open page does not use. Here a page is fetched when
// the pointer, the keyboard or a finger reaches its link (pointerenter fires as the finger comes down), and once: the
// router keeps it. Only the pages of the header, and the market page where its rows are, are fetched before that (lib/when-idle.ts).
export function Link({ href, ...rest }: Props) {
  const router = useRouter();
  // The pages are static, so a query or a fragment changes nothing in what is fetched: all rows of a list share one page.
  const reach = () => router.prefetch(href.replace(/[?#].*$/, ""));
  return <NextLink {...rest} href={href} prefetch={false} onPointerEnter={reach} onFocus={reach} />;
}
