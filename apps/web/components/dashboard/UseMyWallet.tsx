"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { findWallets, type Wallet, type WalletAnswer } from "../../lib/wallet-address.ts";
import styles from "./AgentDashboard.module.css";

type State = { step: "idle" | "none" | "waiting" | "same" | "pending" | "failed" } | { step: "choose"; wallets: Wallet[] };

const WORDS: Record<State["step"], string> = {
  idle: "",
  choose: "More than one wallet was found. Choose one.",
  none: "No wallet was found in this browser. Paste the address above instead. On a phone, open this page in your wallet app's own browser.",
  waiting: "Waiting for your wallet. Open it if it does not come up on its own.",
  same: "That is your wallet's address, and this page already shows it.",
  pending: "Your wallet already has a request open. Open the wallet and answer it.",
  failed: "The wallet did not give an address. Try again, or paste the address above.",
};

/** Whether a click is on a link that takes this tab to another page or another agent. */
function leaves(event: MouseEvent): boolean {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
  const link = (event.target as Element | null)?.closest("a[href]");
  return link instanceof HTMLAnchorElement && link.target === "" && (link.origin !== window.location.origin || link.pathname !== window.location.pathname || link.search !== window.location.search);
}

/**
 * Opens the dashboard of the address a browser wallet gives (lib/wallet-address.ts: the address alone). `shown` is the
 * address in the page's link, and null in the page as it is built, where the button cannot work yet.
 */
export function UseMyWallet({ shown }: { shown: string | null }) {
  const router = useRouter();
  const [state, setState] = useState<State>({ step: "idle" });
  const button = useRef<HTMLButtonElement>(null);
  /** Goes up each time the person moves on: an answer asked for before that does nothing. */
  const visit = useRef(0);
  /** The wallet asked last: the answer of one asked before it does nothing. */
  const chosen = useRef("");

  useEffect(() => {
    const movedOn = () => {
      visit.current += 1;
      setState({ step: "idle" });
    };
    const clicked = (event: MouseEvent) => {
      if (leaves(event)) movedOn();
    };
    // The form sent, the page left or a link followed: also before the next page has arrived.
    window.addEventListener("submit", movedOn);
    window.addEventListener("pagehide", movedOn);
    window.addEventListener("click", clicked, true);
    // And when the page shows another agent, as after Back, or is gone.
    return () => {
      movedOn();
      window.removeEventListener("submit", movedOn);
      window.removeEventListener("pagehide", movedOn);
      window.removeEventListener("click", clicked, true);
    };
  }, [shown]);

  const answered = (answer: WalletAnswer) => {
    if (answer.kind !== "address") return setState({ step: answer.kind === "declined" ? "idle" : answer.kind });
    if (answer.address === shown?.toLowerCase()) return setState({ step: "same" });
    setState({ step: "idle" });
    router.push(`/dashboard/?address=${answer.address}`);
  };

  const ask = async (wallet: Wallet) => {
    const asked = visit.current;
    chosen.current = wallet.id;
    setState({ step: "waiting" });
    const answer = await wallet.ask();
    if (visit.current === asked && chosen.current === wallet.id) answered(answer);
  };

  const start = async () => {
    const asked = visit.current;
    setState({ step: "idle" });
    const wallets = await findWallets();
    if (visit.current !== asked) return;
    const [first] = wallets;
    if (first === undefined) setState({ step: "none" });
    else if (wallets.length === 1) await ask(first);
    else setState({ step: "choose", wallets });
  };

  return (
    <div className={styles.wallet} data-testid="wallet">
      <button ref={button} className={styles.button} type="button" onClick={start} disabled={shown === null}>Use my wallet address</button>
      {/* Beside an agent this opens over what is under the row, so that the cards are not pushed about. */}
      <div className={state.step === "idle" ? styles.quiet : styles.said}>
        {/* There from the start, so that what comes into it is announced. */}
        <p className={styles.walletStatus} role="status">{WORDS[state.step]}</p>
        {state.step === "choose" && (
          <ul className={styles.choices}>
            {state.wallets.map((wallet) => (
              <li key={wallet.id}>
                <button
                  className={styles.button}
                  type="button"
                  onClick={() => {
                    // The list goes, and the focus would go with it.
                    button.current?.focus();
                    void ask(wallet);
                  }}
                >
                  {wallet.name}
                </button>
              </li>
            ))}
          </ul>
        )}
        {/* Beside an agent the words lie over the page: what is not being waited for can be put away. */}
        {state.step !== "idle" && state.step !== "waiting" && (
          <button
            className={`${styles.button} ${styles.close}`}
            type="button"
            onClick={() => {
              button.current?.focus();
              setState({ step: "idle" });
            }}
          >
            Close
          </button>
        )}
      </div>
    </div>
  );
}
