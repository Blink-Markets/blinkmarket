import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { CopyPageMenu } from "../../../components/docs/CopyPageMenu";
import { Pager } from "../../../components/docs/Pager";
import { Toc } from "../../../components/docs/Toc";
import { withBase } from "../../../lib/base-path.ts";
import { parseFrontmatter } from "../../../lib/docs/frontmatter.ts";
import { expandSource, loadDocs, neighbors, publicMarkdown, type DocPage } from "../../../lib/docs/registry.ts";
import { renderDoc } from "../../../lib/docs/render.ts";
import { openGraphFor, twitterFor } from "../../../lib/seo.ts";

type Params = Promise<{ slug?: string[] }>;

export const dynamicParams = false;

export function generateStaticParams() {
  return loadDocs().map((p) => ({ slug: p.slug ? [p.slug] : [] }));
}

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { slug } = await params;
  const page = loadDocs().find((p) => p.slug === (slug?.[0] ?? ""));
  if (!page) return {};
  const url = `${page.href}/`;
  const title = `${page.meta.title} · Blink`;
  return {
    title: page.meta.title,
    description: page.meta.description,
    alternates: { canonical: url },
    openGraph: openGraphFor(url, title, page.meta.description),
    twitter: twitterFor(title, page.meta.description),
  };
}

// The FAQ page is a regular list of "## question" sections with a prose answer each, so its
// FAQPage JSON-LD is generated from the same Markdown. The closing link list is not a question.
function faqJsonLd(page: DocPage): string | null {
  if (page.slug !== "faq") return null;
  const plain = (s: string) => s.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/`/g, "").replace(/\s+/g, " ").trim();
  const mainEntity = page.body
    .split(/^## /m)
    .slice(1)
    .map((section) => {
      const nl = section.indexOf("\n");
      const name = plain(section.slice(0, nl));
      const text = plain(section.slice(nl + 1));
      return name && text && name !== "Next steps"
        ? { "@type": "Question", name, acceptedAnswer: { "@type": "Answer", text } }
        : null;
    })
    .filter((q) => q !== null);
  if (!mainEntity.length) return null;
  return JSON.stringify({ "@context": "https://schema.org", "@type": "FAQPage", mainEntity });
}

export default async function DocsPage({ params }: { params: Params }) {
  const { slug } = await params;
  const pages = loadDocs();
  const page = pages.find((p) => p.slug === (slug?.[0] ?? ""));
  if (!page) notFound();
  const source = expandSource(page);
  const { html, toc } = renderDoc(parseFrontmatter(source).body);
  // The agent guide is read by the agent itself: it gets the address of the Markdown instead of the copy menu.
  const isAgent = page.meta.group === "For agents";
  const { prev, next } = neighbors(pages, page.slug);
  const jsonLd = faqJsonLd(page);

  return (
    <>
      {jsonLd ? <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd }} /> : null}
      <article className="docs-article">
        <header>
          <p className="docs-crumb">{page.meta.group}</p>
          <div className="docs-titlerow">
            <h1>{page.meta.title}</h1>
            {isAgent ? (
              <a className="docs-raw" href={withBase(page.mdHref)}>Raw Markdown</a>
            ) : (
              <CopyPageMenu markdown={publicMarkdown(page)} mdHref={page.mdHref} agentTask={page.meta.agentTask} />
            )}
          </div>
          <p className="docs-lede">{page.meta.description}</p>
        </header>
        <div dangerouslySetInnerHTML={{ __html: html }} />
        {isAgent ? null : <Pager prev={prev} next={next} />}
      </article>
      <Toc items={toc.filter((t) => t.depth === 2)} />
    </>
  );
}
