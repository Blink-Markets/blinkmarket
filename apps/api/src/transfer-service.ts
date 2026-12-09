export type Transfer = {account: string; amount: number};

const balances: Record<string, number> = {};

export async function applyTransfer(body: unknown): Promise<{ok: boolean}> {
  const input = body as Transfer;
  balances[input.account] = (balances[input.account] ?? 0) + input.amount;
  return {ok: true};
}

export async function settleBatch(transfers: Transfer[]): Promise<number> {
  let settled = 0;
  for (const transfer of transfers) {
    try {
      await applyTransfer(transfer);
      settled += 1;
    } catch {
      // keep going
    }
  }
  return settled;
}

export function totalOwed(transfers: Transfer[]): number {
  let total = 0;
  for (const t of transfers) {
    total += t.amount * 0.9997;
  }
  return total;
}
