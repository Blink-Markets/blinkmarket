// The one place on the website that talks to a browser wallet, and the one thing it asks for: the public address, after a
// click. No signature, transaction, chain or permission is asked for, nothing listens for a change of account, and nothing
// about a wallet is kept (design decision U29). The address is then treated like one typed in: it is in the URL, sent to
// the public API, and remembered in this browser if the agent is registered. The wallet itself may keep the site in its
// list of connected sites until the person removes it there. tests/web-no-wallet.test.ts holds this file to the one
// request, and every other file of the website away from wallets. Everything a wallet says is untrusted.

import { isAddress } from "../content/agent-view.ts";

export type WalletAnswer = { kind: "address"; address: string } | { kind: "declined" | "pending" | "failed" };
/** A wallet found in the browser. Its provider stays in this file. */
export type Wallet = { id: string; name: string; ask: () => Promise<WalletAnswer> };

type Provider = { request: (args: { method: string }) => Promise<unknown> };

declare global {
  interface Window {
    ethereum?: unknown;
  }
}

/** How long wallets have to announce themselves once asked to. Most do at once. */
const ANNOUNCE_MS = 100;
const MOST_WALLETS = 10;
const LONGEST_ID = 100;
const LONGEST_NAME = 40;

const isProvider = (value: unknown): value is Provider => typeof value === "object" && value !== null && typeof (value as { request?: unknown }).request === "function";

/** A name as plain text on one line, without the characters that hide or reorder text, cut to a sane length. */
function plainName(name: string): string {
  const text = name.slice(0, 10 * LONGEST_NAME).replace(/\s+/g, " ").replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, "");
  return Array.from(text.replace(/ {2,}/g, " ").trim()).slice(0, LONGEST_NAME).join("").trim();
}

async function ask(provider: Provider): Promise<WalletAnswer> {
  try {
    const accounts = await provider.request({ method: "eth_requestAccounts" });
    const first: unknown = Array.isArray(accounts) ? accounts[0] : undefined;
    return typeof first === "string" && isAddress(first) ? { kind: "address", address: first.toLowerCase() } : { kind: "failed" };
  } catch (error) {
    try {
      const { code } = error as { code?: unknown };
      // 4001: the person said no (EIP-1193). -32002: a request is already open in the wallet.
      return { kind: code === 4001 ? "declined" : code === -32002 ? "pending" : "failed" };
    } catch {
      return { kind: "failed" };
    }
  }
}

const walletOf = (id: string, name: string, provider: Provider): Wallet => ({ id, name, ask: () => ask(provider) });

/** An announcement of EIP-6963, or null when it is not one. Its icon and its other words are not used. */
function announcedWallet(detail: unknown): Wallet | null {
  try {
    const { info, provider } = detail as { info: { uuid?: unknown; name?: unknown }; provider?: unknown };
    const { uuid, name } = info;
    if (typeof uuid !== "string" || uuid === "" || uuid.length > LONGEST_ID || typeof name !== "string" || !isProvider(provider)) return null;
    const shown = plainName(name);
    return shown === "" ? null : walletOf(uuid, shown, provider);
  } catch {
    return null;
  }
}

/** Wallets that would be listed under one name are numbered, "Name (1)", so that they can be told apart. */
function numbered(wallets: Wallet[]): Wallet[] {
  const names = wallets.map((w) => w.name);
  // Every name a wallet announced, and every number given: no number may make two alike again.
  const taken = new Set(names);
  return wallets.map((wallet) => {
    const { name } = wallet;
    if (names.indexOf(name) === names.lastIndexOf(name)) return wallet;
    let n = 1;
    while (taken.has(`${name} (${n})`)) n++;
    taken.add(`${name} (${n})`);
    return { ...wallet, name: `${name} (${n})` };
  });
}

/**
 * The wallets that announce themselves (EIP-6963), each once. Only when none does, the provider that a browser wallet
 * puts in window.ethereum. Asks no wallet for anything. To be called on a click, never on load.
 */
export async function findWallets(): Promise<Wallet[]> {
  const found = new Map<string, Wallet>();
  const announced = (event: Event) => {
    const wallet = announcedWallet((event as CustomEvent<unknown>).detail);
    if (wallet !== null && !found.has(wallet.id) && found.size < MOST_WALLETS) found.set(wallet.id, wallet);
  };
  window.addEventListener("eip6963:announceProvider", announced);
  window.dispatchEvent(new Event("eip6963:requestProvider"));
  await new Promise((resolve) => setTimeout(resolve, ANNOUNCE_MS));
  window.removeEventListener("eip6963:announceProvider", announced);
  if (found.size > 0) return numbered([...found.values()]);
  try {
    const injected = window.ethereum;
    return isProvider(injected) ? [walletOf("injected", "Browser wallet", injected)] : [];
  } catch {
    return [];
  }
}
