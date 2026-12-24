import { execFileSync } from "node:child_process";
import { posix } from "node:path";
import type { Finding } from "./check-test-hygiene.ts";

// "A path named in the repository's own text exists": backticked paths and relative links in
// Markdown, the triggers and named files of scripts/reliability-checks.mjs, and the patterns of
// .github/CODEOWNERS. tests/repo-conventions.test.ts holds the samples, the scan and the
// allowlist.

export type PathKind = "missing-path" | "line-out-of-range";

export interface Repo {
  /** Tracked files, repository-relative. */
  files: readonly string[];
  /** Which of `paths` .gitignore excludes: generated or local files, which no checkout holds. */
  ignored(paths: readonly string[]): ReadonlySet<string>;
  /** Lines of a tracked file. */
  lines(path: string): number;
}

export function gitIgnored(paths: readonly string[], cwd = "."): Set<string> {
  // Paths through node_modules cross symlinks, which check-ignore refuses; they are dependencies.
  const asked = paths.filter((path) => path !== "" && !path.startsWith("..") && !path.includes("node_modules"));
  if (asked.length === 0) return new Set();
  try {
    // Only the repository's own ignore rules: a machine's global excludes must not change a result.
    const out = execFileSync("git", ["-c", "core.excludesFile=/dev/null", "check-ignore", "--verbose", "--no-index", "--stdin"], {
      cwd,
      input: asked.join("\n"),
      encoding: "utf8",
    });
    // `source:line:pattern<tab>path`. A checkout's .git/info/exclude is local too, and `!` keeps a file.
    return new Set(out.split("\n").flatMap((line) => /^[^\t]*\.gitignore:\d+:(?!!)[^\t]*\t(.+)$/.exec(line)?.[1] ?? []));
  } catch (error) {
    if ((error as { status?: number }).status === 1) return new Set(); // nothing is ignored
    throw error;
  }
}

const extension = /\.(ts|tsx|mts|cts|mjs|cjs|js|jsx|md|json|sol|yml|yaml|sql|sh|css|html|toml)$/;

interface Reference {
  line: number;
  raw: string;
  /** The path as written, without a line number, anchor or trailing slash. */
  path: string;
  /** The first and last line it cites (`File.sol:413`, `file.ts:20-29`). */
  cited: number | undefined;
  /** A Markdown link resolves from its own directory; a backticked path may be written shorter. */
  link: boolean;
}

/** `a/{b,c}.ts` -> `a/b.ts`, `a/c.ts`. */
function expanded(path: string): string[] {
  const braces = /\{([^{}]*)\}/.exec(path);
  if (!braces) return [path];
  const before = path.slice(0, braces.index);
  const after = path.slice(braces.index + braces[0].length);
  return braces[1]!.split(",").flatMap((option) => expanded(before + option + after));
}

/** The inline code spans and relative links of a Markdown text, outside fenced blocks. */
function markdownReferences(markdown: string): Reference[] {
  const found: Reference[] = [];
  let fence: string | undefined;
  markdown.split("\n").forEach((text, index) => {
    const [, marker, rest] = /^\s*(`{3,}(?!.*`)|~{3,})(.*)$/.exec(text) ?? [];
    if (marker) {
      if (fence === undefined) fence = marker;
      else if (marker.startsWith(fence) && rest!.trim() === "") fence = undefined;
      return;
    }
    if (fence !== undefined) return;
    const add = (raw: string, link: boolean) => {
      const numbered = /^(.*?):(\d+)(?:[-–](\d+))?$/.exec(raw);
      const path = (numbered ? numbered[1]! : raw).replace(/#.*$/, "").replace(/\/$/, "");
      if (path !== "") found.push({ line: index + 1, raw, path, cited: numbered ? Number(numbered[3] ?? numbered[2]) : undefined, link });
    };
    for (const match of text.matchAll(/`([^`]+)`/g)) add(match[1]!, false);
    for (const match of text.replace(/`[^`]*`/g, "").matchAll(/\]\(([^()\s]+)\)/g)) add(match[1]!, true);
  });
  return found;
}

function directories(files: readonly string[]): Set<string> {
  const found = new Set<string>();
  for (const file of files) {
    for (let at = posix.dirname(file); at !== "."; at = posix.dirname(at)) found.add(at);
  }
  return found;
}

const asPattern = (glob: string): RegExp =>
  new RegExp(
    "^" +
      glob
        .split("**")
        .map((part) => part.split("*").map((text) => text.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*"))
        .join(".*") +
      "$",
  );

interface Index {
  repo: Repo;
  entries: readonly string[];
  set: ReadonlySet<string>;
  topLevel: ReadonlySet<string>;
}

function indexOf(repo: Repo): Index {
  const entries = [...repo.files, ...directories(repo.files)];
  return { repo, entries, set: new Set(entries), topLevel: new Set(entries.filter((entry) => !entry.includes("/"))) };
}

/** Whether `reference` is meant as a path of this repository, and not a route, package or word. */
function isPath({ path, link }: Reference, index: Index): boolean {
  if (/[\s<>$…|=("']/.test(path) || /^[a-z][a-z0-9+.-]*:/i.test(path) || /^[/@]/.test(path)) return false;
  if (path.includes("node_modules/")) return false;
  if (link) return true;
  const first = path.split("/")[0]!;
  if (path.includes("/") && (index.topLevel.has(first) || first === "." || first === "..")) return true;
  // A bare `.ts` or `*.md` names a kind of file, and a bare `-g4.test.ts` the end of a name.
  return extension.test(path) && !(/^[-.*]/.test(path) && !path.includes("/"));
}

/** The tracked entries `path` can mean: from the root, from `from`, or as the end of a path. */
function matches(path: string, from: string, link: boolean, index: Index): string[] {
  const local = posix.normalize(posix.join(posix.dirname(from), path));
  if (link) return index.set.has(local) || local === "." ? [local] : [];
  const forms = [posix.normalize(path), local];
  if (path.includes("*")) {
    const patterns = [...forms, "**/" + path].map(asPattern);
    return index.entries.filter((entry) => patterns.some((pattern) => pattern.test(entry)));
  }
  const exact = forms.filter((form) => index.set.has(form));
  return exact.length > 0 ? exact : index.entries.filter((entry) => entry.endsWith("/" + path));
}

/**
 * The references of the document `doc` that point nowhere. `generated` names files that are
 * written at run time and that documents may name although no checkout holds them.
 */
export function brokenReferences(doc: string, markdown: string, repo: Repo, generated: ReadonlySet<string> = new Set()): Finding<PathKind>[] {
  const index = indexOf(repo);
  const broken: Finding<PathKind>[] = [];
  const unresolved: Reference[] = [];
  for (const reference of markdownReferences(markdown)) {
    if (!isPath(reference, index) || generated.has(reference.path)) continue;
    const found = expanded(reference.path).map((path) => matches(path, doc, reference.link, index));
    if (found.some((list) => list.length === 0)) {
      unresolved.push(reference);
      continue;
    }
    if (reference.cited !== undefined) {
      const inside = found.flat().some((file) => repo.files.includes(file) && repo.lines(file) >= reference.cited!);
      if (!inside) broken.push({ line: reference.line, kind: "line-out-of-range", text: reference.raw });
    }
  }
  // `dir/` as well: a rule written for a directory does not match the bare name of a missing one.
  const forms = (reference: Reference) =>
    expanded(reference.path)
      .flatMap((path) => [path, posix.normalize(posix.join(posix.dirname(doc), path))])
      .flatMap((path) => [path, path + "/"]);
  const ignored = repo.ignored(unresolved.flatMap(forms));
  for (const reference of unresolved) {
    if (!forms(reference).some((form) => ignored.has(form))) {
      broken.push({ line: reference.line, kind: "missing-path", text: reference.raw });
    }
  }
  return broken.sort((a, b) => a.line - b.line);
}

/** The repository-relative files named in a sentence, such as "(tests/a.test.ts, tests/b.test.ts)". */
export function pathsInProse(text: string, repo: Repo): string[] {
  const index = indexOf(repo);
  return [...text.matchAll(/(?<![\w/.-])(?:[\w.-]+\/)+[\w.-]*[\w-]/g)]
    .map((match) => match[0])
    .filter((path) => index.topLevel.has(path.split("/")[0]!) && extension.test(path));
}

/** `a/**\/b` -> itself and `a/b`. */
function withoutDirectories(glob: string): string[] {
  const found = /(^|\/)\*\*\//.exec(glob);
  if (!found) return [glob];
  const before = glob.slice(0, found.index) + found[1];
  return withoutDirectories(glob.slice(found.index + found[0].length)).flatMap((rest) => [`${before}**/${rest}`, before + rest]);
}

/** CODEOWNERS patterns that match no tracked file. */
export function deadOwnerPatterns(codeowners: string, files: readonly string[]): string[] {
  return codeowners
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => line.split(/\s+/)[0]!)
    .filter((pattern) => {
      // GitHub reads these as .gitignore does: a slash before the end anchors a pattern to the root,
      // and a leading or inner `**/` also stands for no directory at all.
      const body = pattern.replace(/^\//, "").replace(/\/$/, "");
      const written = pattern.startsWith("/") || body.includes("/") ? [body] : [body, `**/${body}`];
      const matchers = written.flatMap(withoutDirectories).map(asPattern);
      const match = (path: string) => matchers.some((matcher) => matcher.test(path));
      // A pattern matches a file, or a directory and so everything below it.
      return !files.some((file) => {
        if (!pattern.endsWith("/") && match(file)) return true;
        for (let at = posix.dirname(file); at !== "."; at = posix.dirname(at)) if (match(at)) return true;
        return false;
      });
    });
}
