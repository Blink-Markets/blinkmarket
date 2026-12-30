import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

test("the website depends on no wallet or chain library", () => {
  const pkg = JSON.parse(readFileSync("apps/web/package.json", "utf8"));
  const forbidden = /^(viem|wagmi|ethers|web3|@rainbow-me\/rainbowkit|connectkit|@reown\/.*|@web3modal\/.*|@walletconnect\/.*|@coinbase\/wallet-sdk|@metamask\/.*)$/;
  for (const name of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })) assert.doesNotMatch(name, forbidden);
});

/** The one file that may talk to a browser wallet, and only to ask for its public address (design decision U29). */
const WALLET_FILE = "apps/web/lib/wallet-address.ts";
/**
 * Signing, sending, switching a chain, asking for a permission or reading accounts unasked: banned everywhere. `enable`,
 * `send` and `sendAsync` are refused on any object, called or taken out of it: a text scan cannot tell whether the object
 * came from a wallet.
 */
const NEVER = /eth_sign|personal_|wallet_|eth_send\w*Transaction|eth_accounts|signTypedData|signMessage|signTransaction|sendTransaction|sendRawTransaction|writeContract|accountsChanged|chainChanged|\.\s*(?:enable|send|sendAsync)\s*(?:\?\.\s*)?\(|[{,]\s*(?:enable|send|sendAsync)\s*(?=[,}:=])[^{}]*\}\s*(?::[^=]{0,200})?=(?![=>])/;
/** Any other way to a wallet or to one of its methods: only WALLET_FILE may name these. */
const ASKING = /eth_\w+|\??\.\s*ethereum\b(?!\.org)|["'`]ethereum["'`]|\{[^{}]*\bethereum\b[^{}]*\}\s*(?::[^=]{0,200})?=|\bethereum\s*:\s*\{|eip6963|\.\s*request\b|\[\s*["'`]request["'`]\s*\]/;
/** In WALLET_FILE: other ways to call a provider, to take its method along, to listen to it or to keep something about it. */
const BEYOND_ASKING = /\bethereum\s*:\s*\{|\[\s*["'`](?:request|send|sendAsync|enable|on|once|addListener|call|apply|bind)["'`]\s*\]|\{[^{}]*\brequest\b[^{}]*\}\s*(?::[^=]{0,200})?=|(?<![.\w])request\s*\(|\bReflect\b|\.\s*(?:on|once|addListener|call|apply|bind)\s*(?:\?\.\s*)?\(|localStorage|sessionStorage|indexedDB|\.cookie\b/;
/** Looking whether a provider has the method calls nothing. */
const LOOK = /typeof \([^()]*\)\.request === "function"/g;

type Source = { path: string; source: string };

function websiteSources(): Source[] {
  const found: Source[] = [];
  function scan(dir: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && !["node_modules", ".next", "out"].includes(entry.name)) scan(join(dir, entry.name));
      else if (entry.isFile() && /\.(ts|tsx|js|jsx|mjs)$/.test(entry.name)) found.push({ path: join(dir, entry.name), source: readFileSync(join(dir, entry.name), "utf8") });
    }
  }
  scan("apps/web");
  return found;
}

/** The website signs and sends nothing, and asks a wallet for one thing, its address, in one place. */
function assertOnlyTheAddressIsAsked(files: readonly Source[]): void {
  assert.equal(files.filter((f) => f.path === WALLET_FILE).length, 1, `the scan must see ${WALLET_FILE}`);
  for (const { path, source } of files) {
    assert.doesNotMatch(source, NEVER, path);
    if (path !== WALLET_FILE) {
      assert.doesNotMatch(source, ASKING, path);
      continue;
    }
    assert.doesNotMatch(source, BEYOND_ASKING, path);
    assert.match(source, /window\.ethereum/, path);
    // The one request, with its method written out; no other method is named anywhere in the file.
    const calls = source.replace(LOOK, "");
    assert.equal(calls.match(/\.\s*request\b/g)?.length, 1, `${path}: one request`);
    assert.match(calls, /\.request\(\{ method: "eth_requestAccounts" \}\)/, path);
    for (const [method] of source.matchAll(/eth_\w+/g)) assert.equal(method, "eth_requestAccounts", path);
  }
}

test("no website source signs or sends anything, and one file alone asks a wallet, for its address only", () => {
  const files = websiteSources();
  assert.ok(files.length > 50, "the scan must see the website sources");
  assertOnlyTheAddressIsAsked(files);
});

test("the wallet guard refuses every other request, wherever it is written", () => {
  const files = websiteSources();
  const wallet = files.find((f) => f.path === WALLET_FILE)!.source;
  const other = files.find((f) => f.path !== WALLET_FILE)!;
  const changed = (path: string, source: string) => files.map((f) => (f.path === path ? { path, source } : f));
  for (const [found, planted] of [
    ['method: "eth_requestAccounts"', 'method: "eth_sign"'],
    ['method: "eth_requestAccounts"', 'method: "eth_chainId"'],
    ['method: "eth_requestAccounts"', 'method: asked'],
  ] as const) {
    assert.ok(wallet.includes(found));
    assert.throws(() => assertOnlyTheAddressIsAsked(changed(WALLET_FILE, wallet.replace(found, planted))), planted);
  }
  const forbidden = [
    'provider.request({ method: "eth_requestAccounts" });',
    'provider.request({ method: "eth_chainId" });',
    'provider["request"](args);',
    'const method = "eth_call";',
    'send("eth_sign");',
    'send("eth_signTypedData_v4");',
    'send("personal_sign");',
    'send("wallet_switchEthereumChain");',
    'send("wallet_requestPermissions");',
    'send("eth_sendTransaction");',
    'send("eth_sendRawTransaction");',
    'send("eth_accounts");',
    'provider.on("accountsChanged", read);',
    'writeContract(call);',
  ];
  for (const planted of forbidden) {
    assert.throws(() => assertOnlyTheAddressIsAsked(changed(WALLET_FILE, `${wallet}\n${planted}`)), `${WALLET_FILE}: ${planted}`);
    assert.throws(() => assertOnlyTheAddressIsAsked(changed(other.path, `${other.source}\n${planted}`)), `${other.path}: ${planted}`);
  }
  for (const planted of ["provider.enable();", "provider.sendAsync(args);", "provider.send(args);", "provider.on(name, read);", "localStorage.setItem(key, uuid);", "const call = provider.request;", "const { request } = provider;", "request({ method: asked });", "provider?.request(args);"])
    assert.throws(() => assertOnlyTheAddressIsAsked(changed(WALLET_FILE, `${wallet}\n${planted}`)), planted);
  for (const planted of ["window.ethereum", "(window as any).ethereum", 'globalThis["ethereum"]', "const { ethereum } = window;", '"eip6963:requestProvider"', '"eth_requestAccounts"'])
    assert.throws(() => assertOnlyTheAddressIsAsked(changed(other.path, `${other.source}\n${planted}`)), planted);
  assert.throws(() => assertOnlyTheAddressIsAsked(files.filter((f) => f.path !== WALLET_FILE)), "the file is gone");
});

// Ways an ordinary line of code reaches a wallet without the words the plain cases use. A static scan cannot stop code
// that hides on purpose, a name put together from pieces say; review does.
test("the wallet guard sees a wallet reached in other ordinary ways", () => {
  const files = websiteSources();
  const wallet = files.find((f) => f.path === WALLET_FILE)!;
  const other = files.find((f) => f.path !== WALLET_FILE)!;
  const passes = ({ path, source }: Source, planted: string) => {
    try {
      assertOnlyTheAddressIsAsked(files.map((f) => (f.path === path ? { path, source: `${source}\n${planted}` } : f)));
      return true;
    } catch (error) {
      assert.ok(error instanceof assert.AssertionError);
      return false;
    }
  };
  const elsewhere = [
    "const { ethereum }: Window = window; (ethereum as any).enable();",
    'const { ethereum: e }: any = window; const { request: r }: any = e; r({ method: "web3_clientVersion" })',
    'Reflect.get(window, "ethereum").enable()',
    'const key = "ethereum"; (window as any)[key].enable()',
    "const name = 'ethereum';",
    "wallet.enable();",
    "provider.send(args);",
    "provider?.sendAsync?.(args);",
    "const { ethereum: { request: r } }: any = window; r({ method: asked })",
    "const { ethereum: { enable } }: any = window; enable()",
    "const { enable } = provider as any; enable()",
    "const { send: post, sendAsync }: any = provider; post(args)",
  ];
  const inTheWalletFile = [
    "const { request: r }: Provider = provider; r({ method: asked })",
    'provider["send"](args)',
    'provider["sendAsync"](args)',
    'provider["enable"]()',
    'provider["on"](name, read)',
    "provider.addListener(name, read)",
    'provider["addListener"](name, read)',
    "provider.once(name, read)",
    "provider['once'](name, read)",
    "const { ethereum: { request: r } }: any = window; r({ method: asked })",
    "const { ethereum: { enable } }: any = window; enable()",
    "const { enable } = provider as any; enable()",
    "const { sendAsync }: any = provider; sendAsync(args)",
  ];
  assert.deepEqual(
    [...elsewhere.filter((planted) => passes(other, planted)), ...inTheWalletFile.filter((planted) => passes(wallet, planted))],
    [],
    "got past the guard",
  );
});

test("no website source imports @blink/client or a chain library, and the browser reader exists", () => {
  // The browser reads the public API with its own small reader (apps/web/lib/api/reader.ts), not with the agent client.
  const forbidden = /(?:from\s*|import\s*\(?|require\(\s*)["'](?:@blink\/client|viem|wagmi|ethers)(?:\/[^"']*)?["']/;
  let scanned = 0;
  function scan(dir: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && !["node_modules", ".next", "out"].includes(entry.name)) scan(join(dir, entry.name));
      else if (entry.isFile() && /\.(ts|tsx|js|jsx|mjs)$/.test(entry.name)) {
        scanned++;
        assert.doesNotMatch(readFileSync(join(dir, entry.name), "utf8"), forbidden, join(dir, entry.name));
      }
    }
  }
  scan("apps/web");
  assert.ok(scanned > 50, "the scan must see the website sources");
  assert.ok(readFileSync("apps/web/lib/api/reader.ts", "utf8").length > 0, "the scan covers the reader");
});

test("no protocol contract has an owner, admin, pause or upgrade function", () => {
  let checked = 0;
  for (const file of readdirSync("contracts/src/protocol").filter((f) => f.endsWith(".sol"))) {
    const source = readFileSync(`contracts/src/protocol/${file}`, "utf8");
    if (!/\bcontract\s+\w+/.test(source)) continue;
    const abi = JSON.parse(readFileSync(`contracts/artifacts/${file.replace(/\.sol$/, ".json")}`, "utf8")).abi;
    const functions = abi.filter((item: { type: string }) => item.type === "function");
    assert.ok(functions.length > 0, `${file}: the artifact has no functions`);
    for (const item of functions) assert.doesNotMatch(item.name, /owner|admin|pause|upgrade|rescue|sweep|emergency/i, file);
    checked++;
  }
  assert.ok(checked > 0, "the check must see the protocol contracts");
});
