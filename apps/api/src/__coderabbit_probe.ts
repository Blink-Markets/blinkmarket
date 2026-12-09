// Throwaway probe file for verifying CodeRabbit review wiring on this repo.
// Meant to be reverted — it is never imported by anything.

export type ProbeTransfer = {account: string; amount: number};

const probeLedger: Record<string, number> = {};

export async function applyProbeTransfer(body: unknown): Promise<{ok: boolean}> {
  const input = body as ProbeTransfer;
  probeLedger[input.account] = (probeLedger[input.account] ?? 0) + input.amount;
  return {ok: true};
}

export async function settleProbeBatch(transfers: ProbeTransfer[]): Promise<number> {
  let settled = 0;
  for (const transfer of transfers) {
    try {
      await applyProbeTransfer(transfer);
      settled += 1;
    } catch {
      // swallow and keep going
    }
  }
  return settled;
}
