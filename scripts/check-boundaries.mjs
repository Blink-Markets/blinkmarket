import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import ts from "typescript";
const allowed = {
  schemas: [],
  domain: ["schemas"],
  ports: ["schemas", "domain"],
  application: ["schemas", "domain", "ports"],
  adapters: ["schemas", "ports"],
  runtime: [],
  client: ["schemas"],
  // Pure reference model of Mechanism R: no dependency, no I/O, imported by no app or service.
  "mechanism-model": [],
};
function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)],
  );
}
const errors = [];
for (const [name, dependencies] of Object.entries(allowed)) {
  const pkg = JSON.parse(readFileSync(`packages/${name}/package.json`, "utf8"));
  for (const dep of Object.keys(pkg.dependencies ?? {})) {
    if (dep.startsWith("@blink/") && !dependencies.includes(dep.slice(7)))
      errors.push(`${name} -> ${dep}`);
  }
  for (const path of files(`packages/${name}/src`).filter((p) =>
    /\.ts$/.test(p),
  )) {
    const source = readFileSync(path, "utf8");
    for (const match of source.matchAll(
      /(?:from\s*|import\s*\(?)["']([^"']+)["']/g,
    )) {
      const dep = match[1];
      // These packages expose TS source to the web bundler, not emitted JS.
      // Node/tsx can remap .js to .ts, but the current Turbopack config does not.
      if (
        ["domain", "schemas", "client"].includes(name) &&
        dep.startsWith(".") && dep.endsWith(".js") &&
        !existsSync(join(dirname(path), dep)) &&
        existsSync(join(dirname(path), dep.slice(0, -3) + ".ts"))
      )
        errors.push(`${path}: source-exported package must reference the actual .ts file: ${dep}`);
      if (dep.startsWith("@blink/") && !dependencies.includes(dep.slice(7)))
        errors.push(`${path} -> ${dep}`);
      if (dep.includes("/apps/") || dep.includes("../.."))
        errors.push(`${path}: cross-package relative import ${dep}`);
      if (
        ["domain", "schemas", "ports"].includes(name) &&
        /^(fastify|next|pg|viem|node:)/.test(dep)
      )
        errors.push(`${path}: infrastructure leak ${dep}`);
    }
  }
}
for (const name of ["web", "worker"]) {
  const pkg = JSON.parse(readFileSync(`apps/${name}/package.json`, "utf8"));
  if (Object.keys(pkg.dependencies ?? {}).some((d) => d.includes("signer")))
    errors.push(`${name}: signer dependency`);
}
// Reference agents stand in for outside developers: public surfaces only (spec section 8).
if (existsSync("examples/agents/src")) {
  const root = resolve("examples/agents") + sep;
  const publicImport = /^(@blink\/client(\/templates\/gm-lt-v1)?|viem(\/.*)?|node:.*)$/;
  for (const path of files("examples/agents/src").filter((p) => /\.[cm]?[jt]sx?$/.test(p))) {
    const source = readFileSync(path, "utf8");
    // The TypeScript scanner finds every static import and export, `import()` and `require()` the
    // way the compiler does, whatever the spacing, comments or file extension.
    for (const { fileName: dep } of ts.preProcessFile(source, true, true).importedFiles) {
      const inside = dep.startsWith(".") && (resolve(dirname(path), dep) + sep).startsWith(root);
      if (!inside && !publicImport.test(dep))
        errors.push(`${path}: an example may import only @blink/client, viem, node:* and its own files, not ${dep}`);
    }
    for (const forbidden of ["contracts/out", "packages/", "apps/"])
      if (source.includes(forbidden))
        errors.push(`${path}: an example must not name ${forbidden}`);
    if (/\bparseAbi\s*\(/.test(source))
      errors.push(`${path}: an example takes its ABIs from agentAbi, not parseAbi`);
  }
}
// The LLM demo also acts as an outside developer, with its SDK as an additional public dependency.
if (existsSync("examples/llm-agent/src")) {
  const root = resolve("examples/llm-agent") + sep;
  const publicImport = /^(@anthropic-ai\/sdk(\/.*)?|zod|@blink\/client|viem(\/.*)?|node:.*)$/;
  for (const path of files("examples/llm-agent/src").filter((p) => /\.[cm]?[jt]sx?$/.test(p))) {
    for (const { fileName: dep } of ts.preProcessFile(readFileSync(path, "utf8"), true, true).importedFiles) {
      const inside = dep.startsWith(".") && (resolve(dirname(path), dep) + sep).startsWith(root);
      if (!inside && !publicImport.test(dep)) errors.push(`${path}: forbidden LLM demo import ${dep}`);
    }
  }
}
// The video is a package of its own, outside the workspace, and must not become an application dependency.
for (const root of ["apps", "packages", "examples"]) {
  if (!existsSync(root)) continue;
  const manifests = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return entry.name === "node_modules" || entry.name.startsWith(".") ? [] : manifests(join(dir, entry.name));
    return entry.name === "package.json" ? [join(dir, entry.name)] : [];
  });
  for (const path of manifests(root)) {
    const pkg = JSON.parse(readFileSync(path, "utf8"));
    for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"])
      if (pkg[field]?.["@blink/video"]) errors.push(`${path}: forbidden dependency @blink/video`);
  }
}
if (existsSync("video/src")) {
  const root = resolve("video/src") + sep;
  for (const path of files("video/src").filter((p) => /\.[cm]?[jt]sx?$/.test(p))) {
    for (const { fileName: dep } of ts.preProcessFile(readFileSync(path, "utf8"), true, true).importedFiles) {
      const target = resolve(dirname(path), dep);
      const inside = dep.startsWith(".") && (target + sep).startsWith(root);
      if (!inside && !/^(remotion|@remotion\/[^/]+|react)(\/.*)?$/.test(dep))
        errors.push(`${path}: forbidden video import ${dep}`);
    }
  }
}
// Nothing outside the video imports from it (P4 final-review Important 2).
const videoRoot = resolve("video") + sep;
for (const root of ["apps", "packages", "examples"]) {
  if (!existsSync(root)) continue;
  const sources = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return ["node_modules", ".next", "out"].includes(entry.name) ? [] : sources(join(dir, entry.name));
    return /\.[cm]?[jt]sx?$/.test(entry.name) ? [join(dir, entry.name)] : [];
  });
  for (const path of sources(root)) {
    for (const { fileName: dep } of ts.preProcessFile(readFileSync(path, "utf8"), true, true).importedFiles) {
      const inside = dep.startsWith(".") && (resolve(dirname(path), dep) + sep).startsWith(videoRoot);
      if (inside || dep === "@blink/video" || dep.startsWith("@blink/video/"))
        errors.push(`${path}: imports the video package ${dep}`);
    }
  }
}
if (errors.length) {
  console.error(errors.join("\n"));
  process.exit(1);
}
console.log(
  "Package dependency boundaries passed (static import/manifest check, not a security sandbox).",
);
