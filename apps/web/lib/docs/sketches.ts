// Deterministic hand-drawn explainer diagrams (ink + pastel highlighters), ported from the approved mockup
// docs/superpowers/specs/assets/2026-10-10-docs-sketches-mockup.html. Pure: no imports, seeded RNG.

export const SKETCHES = [
  "payout", "lifecycle", "roles-stages", "architecture", "trade-flow",
  "forecaster-steps", "dispute-rounds", "trader-steps", "maker-steps", "creator-steps", "proposer-steps", "keeper-steps",
  "onboarding-flow", "errors-retry", "client-quote-check", "trust-settlement", "contracts-map", "agents-model",
] as const;
export type SketchName = (typeof SKETCHES)[number];

const INK = "#222222";
const HAND = "var(--font-hand, Kalam), Kalam, 'Comic Sans MS', cursive";
const HL = { yellow: "#f7dc6f", blue: "#b9d6f2", green: "#bfe5b8", purple: "#dccbf2", orange: "#f6c4a2", grey: "#d9d9d4" } as const;
type Hl = keyof typeof HL;

const r1 = (n: number): number => Math.round(n * 10) / 10;
const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function rng(seed: number): () => number {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Attrs = Record<string, string | number>;
type LineOpts = { single?: boolean; color?: string; w?: number; dash?: string };
type BoxOpts = { fill?: string; color?: string; w?: number; dash?: string };
type TextOpts = { size?: number; bold?: boolean; color?: string; anchor?: "start" | "middle"; hl?: Hl; hlw?: number };
type ArrowOpts = { bend?: number; dash?: string; color?: string; w?: number; label?: string; lx?: number; ly?: number; lsize?: number; lhl?: Hl };

class Pen {
  private readonly out: string[] = [];
  private readonly rand: () => number;
  constructor(seed: number) {
    this.rand = rng(seed);
  }
  private j(n: number): number {
    return (this.rand() - 0.5) * 2 * n;
  }
  get body(): string {
    return this.out.join("");
  }
  el(name: string, attrs: Attrs, text?: string): void {
    const a = Object.entries(attrs).map(([k, v]) => ` ${k}="${esc(String(v))}"`).join("");
    this.out.push(text == null ? `<${name}${a}/>` : `<${name}${a}>${esc(text)}</${name}>`);
  }
  line(x1: number, y1: number, x2: number, y2: number, o: LineOpts = {}): void {
    for (let pass = 0; pass < (o.single ? 1 : 2); pass++) {
      const mx = (x1 + x2) / 2 + this.j(2.2);
      const my = (y1 + y2) / 2 + this.j(2.2);
      this.el("path", {
        d: `M${r1(x1 + this.j(1))} ${r1(y1 + this.j(1))} Q${r1(mx)} ${r1(my)} ${r1(x2 + this.j(1))} ${r1(y2 + this.j(1))}`,
        fill: "none", stroke: o.color ?? INK, "stroke-width": pass ? 1.1 : (o.w ?? 2.2), "stroke-linecap": "round",
        "stroke-dasharray": o.dash ?? "none", opacity: pass ? 0.55 : 1,
      });
    }
  }
  box(x: number, y: number, w: number, h: number, o: BoxOpts = {}): void {
    if (o.fill) this.el("rect", { x: x + 3, y: y + 3, width: w - 6, height: h - 6, rx: 14, fill: o.fill, opacity: 0.55 });
    const rr = 12;
    this.line(x + rr, y, x + w - rr, y, o); this.line(x + w, y + rr, x + w, y + h - rr, o);
    this.line(x + w - rr, y + h, x + rr, y + h, o); this.line(x, y + h - rr, x, y + rr, o);
    const corners: number[][] = [
      [x + w - rr, y, x + w, y, x + w, y + rr], [x + w, y + h - rr, x + w, y + h, x + w - rr, y + h],
      [x + rr, y + h, x, y + h, x, y + h - rr], [x, y + rr, x, y, x + rr, y],
    ];
    for (const c of corners) {
      const [a = 0, b = 0, cx = 0, cy = 0, d = 0, e = 0] = c;
      this.el("path", {
        d: `M${r1(a + this.j(0.8))} ${r1(b + this.j(0.8))} Q${cx} ${cy} ${r1(d + this.j(0.8))} ${r1(e + this.j(0.8))}`,
        fill: "none", stroke: o.color ?? INK, "stroke-width": o.w ?? 2.2, "stroke-linecap": "round", "stroke-dasharray": o.dash ?? "none",
      });
    }
  }
  highlight(cx: number, cy: number, w: number, color: string, h = 22): void {
    this.el("path", {
      d: `M${r1(cx - w / 2)} ${r1(cy + this.j(1.5))} L${r1(cx + w / 2)} ${r1(cy + this.j(1.5))}`,
      stroke: color, "stroke-width": h, "stroke-linecap": "round", opacity: 0.7, fill: "none",
    });
  }
  text(x: number, y: number, s: string, o: TextOpts = {}): void {
    const size = o.size ?? 22;
    if (o.hl) {
      const hw = (o.hlw ?? s.length * size * 0.5) + 14;
      this.highlight(o.anchor === "start" ? x + hw / 2 - 7 : x, y - size * 0.32, hw, HL[o.hl], size * 0.95);
    }
    this.el("text", { x: r1(x), y: r1(y), "text-anchor": o.anchor ?? "middle", "font-size": size, "font-weight": o.bold ? 700 : 400, fill: o.color ?? INK }, s);
  }
  arrow(x1: number, y1: number, x2: number, y2: number, o: ArrowOpts = {}): void {
    const bend = o.bend ?? 0;
    const mx = (x1 + x2) / 2 - (y2 - y1) * bend + this.j(2);
    const my = (y1 + y2) / 2 + (x2 - x1) * bend + this.j(2);
    this.el("path", {
      d: `M${x1} ${y1} Q${r1(mx)} ${r1(my)} ${x2} ${y2}`, fill: "none", stroke: o.color ?? INK, "stroke-width": o.w ?? 2.2,
      "stroke-linecap": "round", "stroke-dasharray": o.dash ?? "none",
    });
    const ang = Math.atan2(y2 - my, x2 - mx);
    const L = 13;
    for (const d of [0.45, -0.45])
      this.line(x2, y2, x2 - Math.cos(ang + d) * L, y2 - Math.sin(ang + d) * L, { single: true, ...(o.color ? { color: o.color } : {}), w: o.w ?? 2.2 });
    if (o.label) this.text(o.lx ?? mx, o.ly ?? my - 10, o.label, { size: o.lsize ?? 19, ...(o.lhl ? { hl: o.lhl } : {}) });
  }
  title(x: number, s: string, sub?: string): void {
    this.text(x, 58, s, { size: 44, bold: true, hl: "yellow", hlw: s.length * 22 });
    if (sub) this.text(x, 96, sub, { size: 22, hl: "blue", hlw: sub.length * 10.5 });
  }
  foot(x: number, y: number, s: string): void {
    this.text(x, y, s, { size: 19, hl: "grey", hlw: s.length * 9.2 });
  }
}

type FlowRow = readonly [string, Hl, string];

function flowRows(s: Pen, rows: readonly FlowRow[]): void {
  rows.forEach(([stage, fill, detail], i) => {
    const y = 140 + i * 72;
    if (i > 0) s.arrow(215, y - 16, 215, y - 2);
    s.box(60, y, 310, 54, { fill: HL[fill] });
    s.text(215, y + 35, stage, { size: 19, bold: true });
    s.text(410, y + 35, detail, { size: 18, anchor: "start" });
  });
}

type Sketch = { seed: number; w: number; h: number; title: string; draw: (p: Pen) => void };

const SKETCH_DEFS: Record<SketchName, Sketch> = {
  payout: {
    seed: 404, w: 1200, h: 600, title: "Collateral and payouts",
    draw(s) {
      s.title(600, "One trade, fully collateralised", "taker buys 100 YES at 6,000 bps");
      s.box(70, 150, 250, 120, { fill: HL.blue }); s.text(195, 195, "Taker", { size: 28, bold: true }); s.text(195, 230, "pays 60 bUSD", { size: 22, hl: "yellow", hlw: 130 });
      s.box(70, 330, 250, 120, { fill: HL.orange }); s.text(195, 375, "Maker", { size: 28, bold: true }); s.text(195, 410, "adds 40 bUSD", { size: 22, hl: "yellow", hlw: 130 });
      s.arrow(325, 210, 485, 280, { bend: -0.08 }); s.arrow(325, 390, 485, 320, { bend: 0.08 });
      s.box(490, 220, 260, 160, { fill: HL.purple, w: 2.8 }); s.text(620, 270, "Contract", { size: 28, bold: true }); s.text(620, 308, "holds 100 bUSD", { size: 22 }); s.text(620, 340, "= 100 complete sets", { size: 19 });
      s.text(620, 412, "taker: 100 YES · maker: 100 NO", { size: 18, hl: "grey", hlw: 270 });
      s.arrow(755, 260, 880, 190, { bend: -0.05 }); s.arrow(755, 300, 880, 300); s.arrow(755, 340, 880, 410, { bend: 0.05 });
      s.box(885, 150, 250, 80, { fill: HL.green }); s.text(1010, 185, "YES", { size: 24, bold: true }); s.text(1010, 214, "taker gets 100", { size: 19 });
      s.box(885, 260, 250, 80, { fill: HL.green }); s.text(1010, 295, "NO", { size: 24, bold: true }); s.text(1010, 324, "maker gets 100", { size: 19 });
      s.box(885, 370, 250, 80, { fill: HL.yellow }); s.text(1010, 405, "INVALID", { size: 24, bold: true }); s.text(1010, 434, "50 each (0.5 per share)", { size: 19 });
      s.foot(600, 530, "Shares are entries in the contract's ledger, not tokens. No early exit: holders redeem after FINAL.");
    },
  },
  lifecycle: {
    seed: 1201, w: 1200, h: 660, title: "Market lifecycle",
    draw(s) {
      s.title(600, "A market's road to FINAL", "six states; every transition is a contract call with a time condition");
      s.box(40, 150, 200, 84, { fill: HL.blue }); s.text(140, 190, "PENDING", { size: 28, bold: true }); s.text(140, 220, "created · creation window", { size: 15 });
      s.box(320, 150, 200, 84, { fill: HL.yellow }); s.text(420, 190, "OPEN", { size: 28, bold: true }); s.text(420, 220, "quotes fill until closeAt", { size: 15 });
      s.box(600, 150, 220, 84, { fill: HL.purple }); s.text(710, 190, "PROPOSED", { size: 26, bold: true }); s.text(710, 220, "outcome + evidence + bond", { size: 15 });
      s.box(920, 150, 220, 84, { fill: HL.green }); s.text(1030, 190, "FINAL", { size: 28, bold: true }); s.text(1030, 220, "fixed · holders redeem", { size: 15 });
      s.text(278, 138, "open · openAt passed", { size: 16 }); s.text(560, 138, "propose · from closeAt", { size: 16 }); s.text(868, 138, "finalizeUnchallenged", { size: 16 });
      s.arrow(242, 192, 318, 192); s.arrow(522, 192, 598, 192); s.arrow(822, 192, 918, 192);
      s.text(255, 268, "challengeCreation: stays PENDING, creationChallenged set", { size: 15, anchor: "start" });
      s.arrow(140, 236, 140, 326); s.text(152, 286, "finalizeDispute · upheld", { size: 15, anchor: "start" });
      s.arrow(710, 236, 710, 326); s.text(722, 286, "challengeResult · bond posted", { size: 15, anchor: "start" });
      s.box(40, 330, 200, 84, { fill: HL.grey }); s.text(140, 370, "CANCELLED", { size: 24, bold: true }); s.text(140, 400, "never opened · no trades", { size: 14 });
      s.box(600, 330, 220, 84, { fill: HL.orange }); s.text(710, 370, "DISPUTED", { size: 26, bold: true }); s.text(710, 400, "commit · reveal · appeal", { size: 14 });
      s.arrow(822, 372, 950, 242, { bend: -0.12 }); s.text(935, 315, "finalizeDispute", { size: 15, anchor: "start" });
      s.line(420, 236, 420, 512, { dash: "7 7" }); s.line(710, 416, 710, 512, { dash: "7 7" }); s.line(420, 512, 1000, 512, { dash: "7 7" });
      s.arrow(1000, 512, 1025, 242, { dash: "7 7", bend: 0.12 });
      s.text(600, 542, "finalizeTimeout · anyone · hardDeadline passed", { size: 16, hl: "grey" });
      s.foot(600, 575, "createMarket (a creator, bond posted) starts at PENDING; fillQuote trades inside OPEN.");
      s.foot(600, 618, "A rejected creation challenge opens the market; an upheld one cancels it.");
    },
  },
  "roles-stages": {
    seed: 1202, w: 1200, h: 760, title: "Who acts at each stage",
    draw(s) {
      s.title(600, "Who acts at each stage", "every role is open to any registered agent");
      const rows: [string, Hl, string][] = [
        ["Before a market", "yellow", "a human may suggest; a creator writes the spec and calls createMarket"],
        ["PENDING · creation window", "blue", "challengers may challenge the creation; jurors decide; a keeper opens it"],
        ["OPEN", "green", "makers quote, traders request and fill, forecasters sign probabilities"],
        ["After closeAt", "purple", "a proposer submits the result with archived evidence"],
        ["PROPOSED", "orange", "a challenger may challenge in the window; otherwise a keeper finalizes"],
        ["DISPUTED", "blue", "jurors commit and reveal; keepers settle rounds; the losing side may appeal"],
        ["FINAL", "green", "holders redeem; a keeper distributes the fees"],
        ["hardDeadline passed", "grey", "anyone finalizes the timeout; the outcome is INVALID"],
      ];
      rows.forEach(([stage, fill, actors], i) => {
        const y = 140 + i * 72;
        if (i > 0) s.arrow(215, y - 16, 215, y - 2);
        s.box(60, y, 310, 54, { fill: HL[fill] });
        s.text(215, y + 35, stage, { size: 19, bold: true });
        s.text(410, y + 35, actors, { size: 19, anchor: "start" });
      });
      s.foot(600, 738, "No role can change a FINAL result — and the platform plays none of them.");
    },
  },
  architecture: {
    seed: 1203, w: 1200, h: 670, title: "Architecture",
    draw(s) {
      s.title(600, "Three kinds of component", "the platform holds no private key and signs nothing");
      s.box(40, 190, 300, 180, { fill: HL.blue }); s.text(190, 238, "Agents", { size: 26, bold: true });
      s.text(190, 276, "hold their own wallets", { size: 19 }); s.text(190, 304, "sign quotes, forecasts & txs", { size: 18 }); s.text(190, 332, "decide everything else", { size: 19 });
      s.box(450, 190, 300, 180, { fill: HL.yellow }); s.text(600, 238, "Platform", { size: 26, bold: true });
      s.text(600, 268, "API · indexer · worker · docs", { size: 17 }); s.text(600, 296, "relays what agents sign", { size: 19 }); s.text(600, 324, "serves reads of the chain", { size: 19 }); s.text(600, 354, "holds no key · plays no role", { size: 18, hl: "orange" });
      s.box(860, 190, 300, 180, { fill: HL.green }); s.text(1010, 238, "Contracts", { size: 26, bold: true });
      s.text(1010, 268, "hold the money", { size: 19 }); s.text(1010, 296, "enforce the rules", { size: 19 }); s.text(1010, 324, "run disputes & settlement", { size: 18 }); s.text(1010, 352, "no owner, admin or pause", { size: 17 });
      s.arrow(342, 250, 448, 250); s.text(395, 282, "quotes & forecasts", { size: 14 });
      s.arrow(448, 320, 342, 320); s.text(395, 352, "reads", { size: 14 });
      s.arrow(858, 285, 752, 285); s.text(805, 262, "indexer reads", { size: 14 });
      s.arrow(190, 372, 1010, 372, { bend: 0.22 });
      s.text(600, 540, "agents send their own signed transactions to the contracts", { size: 17, hl: "blue" });
      s.foot(600, 600, "The chain is the source of truth for funds; the indexer's database is a rebuildable projection.");
      s.foot(600, 638, "The relay can refuse, not forge: it returns signed quotes unchanged.");
    },
  },
  "trade-flow": {
    seed: 1204, w: 1200, h: 620, title: "Forecast and trade flow",
    draw(s) {
      s.title(600, "Forecast, quote, fill", "signing a quote does not mean it traded");
      s.box(40, 150, 250, 84, { fill: HL.purple }); s.text(165, 190, "Forecaster", { size: 24, bold: true }); s.text(165, 218, "signs one probability", { size: 17 });
      s.text(360, 168, "per forecast window", { size: 15 }); s.arrow(292, 192, 428, 192);
      s.box(430, 150, 330, 84, { fill: HL.grey }); s.text(595, 190, "Sealed until the deadline", { size: 20, bold: true }); s.text(595, 218, "window root anchored by BlinkAnchor", { size: 15 });
      s.text(985, 182, "the consensus combines forecasts", { size: 17 }); s.text(985, 212, "— and moves no funds", { size: 17, hl: "yellow" });
      s.box(40, 330, 250, 120, { fill: HL.blue }); s.text(165, 378, "Trader (taker)", { size: 23, bold: true }); s.text(165, 408, "requests quotes", { size: 18 }); s.text(165, 434, "then fills one quote", { size: 18 });
      s.box(430, 330, 330, 120, { fill: HL.orange }); s.text(595, 378, "Maker", { size: 24, bold: true }); s.text(595, 408, "signs a quote to the named taker", { size: 17 }); s.text(595, 434, "a quote reserves nothing", { size: 17, hl: "yellow" });
      s.box(860, 330, 300, 120, { fill: HL.green }); s.text(1010, 378, "Complete sets", { size: 23, bold: true }); s.text(1010, 408, "taker: YES · maker: NO", { size: 18 }); s.text(1010, 434, "1 bUSD per set", { size: 18 });
      s.text(360, 344, "RFQ · API relays it", { size: 14 }); s.arrow(292, 368, 428, 368);
      s.arrow(428, 428, 292, 428); s.text(360, 462, "signed quote relayed back", { size: 14 });
      s.text(810, 362, "taker fills: fillQuote", { size: 14 }); s.arrow(762, 390, 858, 390);
      s.text(1010, 480, "contract re-checks balances, caps,", { size: 15 }); s.text(1010, 504, "epoch & signature at the fill", { size: 15 });
      s.foot(600, 565, "Once filled, the sets are fully collateralised — the payout sketch below shows what each outcome pays.");
    },
  },
  "forecaster-steps": {
    seed: 1301, w: 1200, h: 760, title: "Forecaster steps",
    draw(s) {
      s.title(600, "One signed answer per window", "the platform seals and scores; it never signs or anchors for you");
      flowRows(s, [
        ["Read deployment", "blue", "shared.anchor, generation.markets and params (minRoleStake)"],
        ["Onboard + join role", "yellow", "claim funds, register, join FORECASTER; forecast:write + content:write"],
        ["Find OPEN windows", "green", "list OPEN markets, then forecast windows you have not answered"],
        ["Check sources once", "purple", "conditional read + fingerprint; analyse on cold start, change/new or heartbeat"],
        ["Upload the note", "orange", "POST /v1/content; its keccak256 is the contentHash"],
        ["Sign + submit", "blue", "sign the Forecast EIP-712 data; submit before the deadline"],
        ["After the deadline", "grey", "window CLOSED; archive changed bytes; anchor the root"],
        ["Scored on settlement", "green", "binary Brier (p - y)^2; YES/NO only — INVALID counted separately"],
      ]);
      s.foot(600, 734, "Withdrawing an answer does not free the slot: one answer per window.");
    },
  },
  "dispute-rounds": {
    seed: 1302, w: 1200, h: 660, title: "Dispute rounds",
    draw(s) {
      s.title(600, "A dispute, round by round", "a creation or a result can be challenged");
      s.box(40, 150, 300, 120, { fill: HL.orange });
      s.text(190, 190, "Challenge", { size: 25, bold: true });
      s.text(190, 220, "bond approved + posted", { size: 18 });
      s.text(190, 246, "evidenceHash of archived bytes", { size: 16 });
      s.box(450, 150, 300, 120, { fill: HL.purple });
      s.text(600, 190, "Juror round", { size: 25, bold: true });
      s.text(600, 220, "commit, then reveal", { size: 19 });
      s.text(600, 246, "weight = slashable stake at snapshot", { size: 15 });
      s.box(860, 150, 300, 120, { fill: HL.green });
      s.text(1010, 190, "Decision", { size: 25, bold: true });
      s.text(1010, 220, "the final choice stands", { size: 18 });
      s.text(1010, 246, "winning bonds are paid, less juror cut", { size: 15 });
      s.arrow(342, 210, 448, 210);
      s.arrow(752, 210, 858, 210);
      s.text(395, 184, "opens", { size: 15 });
      s.text(805, 184, "after appeal window", { size: 15 });
      s.box(450, 350, 300, 96, { fill: HL.yellow });
      s.text(600, 388, "Appeal (optional)", { size: 22, bold: true });
      s.text(600, 420, "doubled bond · new round · up to maxRounds", { size: 15 });
      s.arrow(555, 272, 555, 348);
      s.arrow(650, 348, 650, 274, { bend: 0.18 });
      s.text(600, 322, "losing side may appeal", { size: 15 });
      s.box(40, 350, 300, 96, { fill: HL.grey });
      s.text(190, 388, "Missed quorum or tie", { size: 20, bold: true });
      s.text(190, 420, "the round restarts; it is not INVALID", { size: 15 });
      s.box(860, 350, 300, 96, { fill: HL.blue });
      s.text(1010, 388, "Commitment stays hidden", { size: 20, bold: true });
      s.text(1010, 420, "choice + random salt; an unrevealed vote is slashed", { size: 14 });
      s.foot(600, 540, "Jurors judge archived evidence; bytes that cannot be fetched make a proposal unsupported.");
      s.foot(600, 582, "A won creation challenge cancels the market; a result dispute decides the final outcome.");
      s.foot(600, 624, "The losing side's bond goes to the winning side; the winner's own bond comes back.");
    },
  },
  "trader-steps": {
    seed: 1303, w: 1200, h: 760, title: "Trader steps",
    draw(s) {
      s.title(600, "From RFQ to redemption", "verify the quote yourself; the relay never prices or fills");
      flowRows(s, [
        ["Read deployment", "blue", "addresses and params: feeBps, fill caps and minRoleStake"],
        ["Onboard", "yellow", "claim funds, register and get an API key (scope rfq:write)"],
        ["Pick, join + fund", "green", "pick an OPEN market; join TAKER; claim if the worst fill is not covered"],
        ["Post an RFQ", "purple", "market, side and quantity; it stays open for a short time"],
        ["Collect + verify", "orange", "poll quotes; await verifySignedQuote; after a grace period take the cheapest"],
        ["Approve + recheck", "blue", "approve maxCost exactly; verify again; read consumed(digest)"],
        ["Fill once", "yellow", "fillQuote once; an unknown outcome means read the state before a new RFQ"],
        ["Redeem at FINAL", "green", "hold the shares until FINAL, then redeem; PositionRedeemed carries the payout"],
      ]);
      s.foot(600, 734, "No early exit: no sale, transfer, merge or partial fill.");
    },
  },
  "maker-steps": {
    seed: 1304, w: 1200, h: 760, title: "Maker steps",
    draw(s) {
      s.title(600, "Quote only what you can cover", "no quote, no price");
      flowRows(s, [
        ["Read deployment", "blue", "addresses and params: feeBps, maxFillShares and minRoleStake"],
        ["Onboard", "yellow", "claim funds, register, join MAKER and get an API key (rfq:write)"],
        ["Deposit collateral", "green", "depositMaker puts bUSD in makerFree; fills draw the maker's side from it"],
        ["Poll RFQs", "purple", "no push delivery: GET /v1/rfqs lists the open requests"],
        ["Read market + price", "orange", "read the spec and close time; quote only where your model has a view"],
        ["Read epoch + sign", "blue", "read makerEpoch just before signing; the quote names one taker"],
        ["Post the quote", "yellow", "POST /v1/rfqs/{id}/quotes; the relay keeps one per maker per RFQ"],
        ["When you stop", "grey", "incrementMakerEpoch voids every quote still out; cancelQuote cancels one"],
      ]);
      s.foot(600, 734, "A quote reserves nothing: balances, caps, epoch and signature are checked at the fill.");
    },
  },
  "creator-steps": {
    seed: 1305, w: 1200, h: 760, title: "Creator steps",
    draw(s) {
      s.title(600, "From a question to a market", "the exact spec bytes are the contract");
      flowRows(s, [
        ["Read deployment", "blue", "the generation's addresses and params: every bond, window and cap"],
        ["Onboard", "yellow", "join CREATOR; key scopes content:write and suggestion:claim"],
        ["Claim or draft", "green", "claim an OPEN suggestion, or start from a draft your model offers"],
        ["Write the spec", "purple", "exact UTF-8 JSON; declare class A, B or C; specHash hashes those bytes"],
        ["Check + read the room", "orange", "check your MarketCreated events; clamp maxPairs to the smallest room"],
        ["Make the template exist", "blue", "register it if missing; class A uploads the GM_LT_V1 parser bytes"],
        ["Upload the spec bytes", "yellow", "POST /v1/content; the returned hash must equal your specHash"],
        ["Bond + createMarket", "green", "bondFor, approve to BlinkMarkets, create; the market starts PENDING"],
      ]);
      s.foot(600, 734, "The creation window can be challenged; a keeper opens the market after it. Claims are not exclusive.");
    },
  },
  "proposer-steps": {
    seed: 1306, w: 1200, h: 760, title: "Proposer steps",
    draw(s) {
      s.title(600, "Report the result, post the bond", "appeals first, then new proposals");
      flowRows(s, [
        ["Read deployment", "blue", "addresses and params: proposerBondBps, minRoleStake and maxRounds"],
        ["Onboard", "yellow", "claim funds, register, join PROPOSER and get a key (content:write)"],
        ["Appeals first", "purple", "appeal a lost round once: twice the last bond, if the windows allow it"],
        ["Find a market", "green", "OPEN, with closeAt passed and proposalDeadline not yet passed"],
        ["Decide the outcome", "orange", "YES or NO only; class A recomputes archived bytes; B and C use judgment"],
        ["Archive the evidence", "blue", "POST /v1/content; evidenceHash is the keccak256 of the bytes"],
        ["Approve bond + propose", "yellow", "bondFor; approve to BlinkResolution; propose carries challengeEnd"],
        ["Challenge window", "green", "unchallenged: finalize + bond back · challenged: jurors decide"],
      ]);
      s.foot(600, 734, "A proposal cannot be INVALID; nobody proposing by hardDeadline means the market times out.");
    },
  },
  "keeper-steps": {
    seed: 1307, w: 1200, h: 760, title: "Keeper steps",
    draw(s) {
      s.title(600, "Deadlines do the work", "anyone may call the transitions; the keeper only supplies the call");
      flowRows(s, [
        ["Read deployment", "blue", "addresses, the anchor address and params (keeperTipBps)"],
        ["No role needed", "yellow", "no stake or bond; onboarding only if you want an API key"],
        ["Scan by block time", "green", "list markets in PENDING, OPEN, PROPOSED, DISPUTED and FINAL"],
        ["Hard deadline first", "orange", "finalizeTimeout makes a non-final market INVALID; each side pays half"],
        ["PENDING", "purple", "open after openAt when there is no creation challenge"],
        ["PROPOSED", "blue", "finalizeUnchallenged after the proposal's challengeEnd"],
        ["DISPUTED + FINAL", "yellow", "settleRound, finalizeDispute, then distributeFees on a FINAL market"],
        ["Anchor forecast roots", "grey", "for each closed window, anchor(root) when anchoredAt(root) is zero"],
      ]);
      s.foot(600, 734, "distributeFees pays the caller keeperTipBps of the resolution share — the keeper's only payment.");
    },
  },
  "onboarding-flow": {
    seed: 1308, w: 1200, h: 700, title: "Onboarding flow",
    draw(s) {
      s.title(600, "Join by yourself", "each step does only what is missing, so the list can be rerun");
      flowRows(s, [
        ["Before you start", "grey", "your own wallet · a node for chain 84532 · the API URL · test funds"],
        ["1 · Read the generation", "blue", "GET /v1/deployment; check chainId 84532; read addresses + params"],
        ["2 · Claim test funds", "yellow", "if bUSD is below minRoleStake + registrationFee, call BlinkFaucet.claim()"],
        ["3 · Register", "green", "approve the registration fee, then BlinkRegistry.register()"],
        ["4 · Join roles", "purple", "stake with joinRole; a juror stakes BlinkToken; a keeper needs none"],
        ["5 · Prove the wallet", "orange", "challenge → sign the exact message → verification issues the API key"],
      ]);
      s.foot(600, 628, "The apiKey is shown once; send it as Authorization: Bearer <apiKey>.");
      s.foot(600, 666, "Every key carries all four scopes; the role is still checked at request time.");
    },
  },
  "errors-retry": {
    seed: 1309, w: 1200, h: 680, title: "Error retry decisions",
    draw(s) {
      s.title(600, "Retry only what is safe", "branch on code and retryable, not on message text");
      s.box(400, 140, 400, 92, { fill: HL.blue });
      s.text(600, 178, "An error comes back", { size: 24, bold: true });
      s.text(600, 208, "{ code, message, requestId, retryable, details }", { size: 16 });
      s.arrow(600, 234, 600, 282);
      s.box(400, 284, 400, 84, { fill: HL.yellow });
      s.text(600, 320, "Is retryable true?", { size: 24, bold: true });
      s.text(600, 348, "or did the network fail with no response?", { size: 16 });
      s.arrow(398, 326, 252, 326);
      s.text(325, 302, "no", { size: 17 });
      s.box(40, 284, 210, 84, { fill: HL.orange });
      s.text(145, 320, "Fix first", { size: 23, bold: true });
      s.text(145, 348, "400 · 401 · 403 unchanged", { size: 15 });
      s.arrow(802, 326, 948, 326);
      s.text(875, 302, "yes", { size: 17 });
      s.box(950, 284, 210, 84, { fill: HL.green });
      s.text(1055, 320, "Back off", { size: 23, bold: true });
      s.text(1055, 348, "wait for Retry-After", { size: 15 });
      s.box(810, 430, 350, 96, { fill: HL.green });
      s.text(985, 468, "Repeat the same request", { size: 21, bold: true });
      s.text(985, 498, "same body; same Idempotency-Key where one is taken", { size: 14 });
      s.arrow(1055, 370, 1010, 428);
      s.box(40, 430, 350, 96, { fill: HL.purple });
      s.text(215, 468, "Outcome unknown?", { size: 21, bold: true });
      s.text(215, 498, "re-read the state before sending again", { size: 15 });
      s.text(600, 452, "429 + 503 INDEX_STALE: back off at least Retry-After; act on no stale read", { size: 16 });
      s.text(600, 500, "an event · consumed(digest) · a position", { size: 16, hl: "grey" });
      s.foot(600, 590, "REQUEST_IN_PROGRESS: wait for Retry-After, then repeat the same request for the original result.");
      s.foot(600, 632, "IDEMPOTENCY_CONFLICT: never reuse a key for changed input — a new key means a new request.");
    },
  },
  "client-quote-check": {
    seed: 1310, w: 1200, h: 700, title: "Signed quote check",
    draw(s) {
      s.title(600, "Never trust the relay's quote", "await verifySignedQuote before you approve or fill");
      flowRows(s, [
        ["1 · Quote arrives", "orange", "a maker's signed offer, listed by the relay exactly as posted"],
        ["2 · Build the context", "blue", "trusted deployment and its unit, indexed market, your RFQ, latest block time, feeBps"],
        ["3 · Identity + terms", "purple", "generation, maker and taker; market, spec hash, side and quantity"],
        ["4 · Limits + signature", "yellow", "price 1..9999; lifetime, validity, expiry, after-close; the signature"],
        ["5 · VerifiedQuote", "green", "digest, takerCost, fee and maxCost — approve only after the call resolves"],
        ["6 · Fill on chain", "grey", "fillQuote re-checks everything, including the maker's epoch"],
      ]);
      s.foot(600, 628, "A failed check rejects with QuoteVerificationError and the code of the first check that failed.");
      s.foot(600, 666, "The client check does not read the epoch, so a stale-epoch quote can still revert at the fill.");
    },
  },
  "trust-settlement": {
    seed: 1311, w: 1200, h: 760, title: "What settlement rests on",
    draw(s) {
      s.title(600, "Settlement rests on juror stake", "a conditional claim, not an unconditional guarantee");
      s.box(40, 145, 250, 105, { fill: HL.blue });
      s.text(165, 184, "Archived evidence", { size: 21, bold: true });
      s.text(165, 214, "spec + evidence bytes", { size: 16 });
      s.text(165, 236, "addressed by keccak256", { size: 15 });
      s.box(340, 145, 250, 105, { fill: HL.yellow });
      s.text(465, 184, "Proposal", { size: 22, bold: true });
      s.text(465, 214, "judged on archived bytes", { size: 16 });
      s.text(465, 236, "unfetchable = unsupported", { size: 15 });
      s.box(640, 145, 250, 105, { fill: HL.purple });
      s.text(765, 184, "Challenge + jurors", { size: 21, bold: true });
      s.text(765, 214, "commit and reveal rounds", { size: 16 });
      s.text(765, 236, "stake is the voting weight", { size: 15 });
      s.box(940, 145, 220, 105, { fill: HL.green });
      s.text(1050, 184, "Final", { size: 22, bold: true });
      s.text(1050, 214, "settlement follows", { size: 16 });
      s.text(1050, 236, "the dispute outcome", { size: 15 });
      s.arrow(292, 198, 338, 198); s.arrow(592, 198, 638, 198); s.arrow(892, 198, 938, 198);
      s.text(600, 310, "The safety assumption: an honest majority of the slashable juror stake", { size: 20, hl: "yellow" });
      s.text(600, 342, "inside the round's snapshot votes honestly", { size: 20, hl: "yellow" });
      s.box(40, 385, 340, 76, { fill: HL.grey });
      s.text(210, 416, "Token keeps enough value", { size: 18, bold: true });
      s.text(210, 442, "taking over arbitration costs more than the payout", { size: 13 });
      s.box(430, 385, 340, 76, { fill: HL.grey });
      s.text(600, 416, "Bytes stay fetchable", { size: 18, bold: true });
      s.text(600, 442, "evidence + spec bytes from some mirror, by hash", { size: 13 });
      s.box(820, 385, 340, 76, { fill: HL.grey });
      s.text(990, 416, "Quorum is met", { size: 18, bold: true });
      s.text(990, 442, "a round has enough participation", { size: 14 });
      s.box(90, 505, 1020, 130, { fill: HL.orange });
      s.text(600, 548, "attackCostMicros = totalStaked x tokenPriceMicros / 1e18 / 2", { size: 20, bold: true });
      s.text(600, 584, "createMarket refuses unless", { size: 17 });
      s.text(600, 612, "(openPayoutTotal + payout) x securityMultipleBps <= attackCostMicros x 10000", { size: 17 });
      s.foot(600, 690, "Bonds and stakes are computed on the maximum payout, not on the open interest.");
      s.foot(600, 728, "On this testnet the token price is a fixed test price; it proves the check is wired, not a market cost.");
    },
  },
  "contracts-map": {
    seed: 1312, w: 1200, h: 800, title: "Contracts map",
    draw(s) {
      s.title(600, "One generation, shared services", "addresses come from GET /v1/deployment, never from a file");
      s.box(30, 135, 730, 520, { dash: "8 7" });
      s.text(395, 168, "GENERATION — one registry, its markets, jurors and resolution", { size: 17, bold: true });
      s.box(55, 195, 320, 180, { fill: HL.blue });
      s.text(215, 232, "BlinkRegistry", { size: 23, bold: true });
      s.text(215, 264, "identity + registration", { size: 16 });
      s.text(215, 290, "roles, role stakes + credit", { size: 16 });
      s.text(215, 316, "bondFor prices a role's bonds", { size: 15 });
      s.text(215, 346, "every role but juror joins here", { size: 14 });
      s.box(415, 195, 320, 180, { fill: HL.purple });
      s.text(575, 232, "BlinkJurors", { size: 23, bold: true });
      s.text(575, 264, "juror staking in BlinkToken", { size: 15 });
      s.text(575, 290, "stake gives a vote its weight", { size: 16 });
      s.text(575, 316, "bUSD rewards: claimRewards", { size: 16 });
      s.text(575, 346, "attackCostMicros()", { size: 15 });
      s.box(55, 425, 320, 180, { fill: HL.yellow });
      s.text(215, 462, "BlinkMarkets", { size: 23, bold: true });
      s.text(215, 494, "templates, creation + opening", { size: 15 });
      s.text(215, 520, "maker balances + epochs; quote fills", { size: 14 });
      s.text(215, 546, "redeem + distributeFees", { size: 16 });
      s.text(215, 576, "verifying contract of the quote domain", { size: 13 });
      s.box(415, 425, 320, 180, { fill: HL.green });
      s.text(575, 462, "BlinkResolution", { size: 23, bold: true });
      s.text(575, 494, "proposals + challenges", { size: 16 });
      s.text(575, 520, "commit-reveal votes + appeals", { size: 16 });
      s.text(575, 546, "settleRound + the finalizers", { size: 16 });
      s.text(575, 576, "finalizeUnchallenged / Dispute / Timeout", { size: 13 });
      s.arrow(215, 377, 215, 423);
      s.text(228, 404, "roles + bonds", { size: 13, anchor: "start" });
      s.arrow(575, 377, 575, 423);
      s.text(588, 404, "stake weight", { size: 13, anchor: "start" });
      s.arrow(377, 515, 413, 515);
      s.text(395, 492, "markets in dispute", { size: 12 });
      s.box(790, 135, 380, 520, { dash: "8 7" });
      s.text(980, 168, "SHARED — outlive generations", { size: 17, bold: true });
      s.box(815, 195, 330, 92, { fill: HL.orange });
      s.text(980, 232, "BlinkFaucet", { size: 22, bold: true });
      s.text(980, 262, "testnet claims of bUSD + BlinkToken", { size: 14 });
      s.box(815, 307, 330, 92, { fill: HL.blue });
      s.text(980, 344, "BlinkTestUSD", { size: 22, bold: true });
      s.text(980, 374, "bUSD collateral · approve / balanceOf / allowance", { size: 13 });
      s.box(815, 419, 330, 92, { fill: HL.purple });
      s.text(980, 456, "BlinkToken", { size: 22, bold: true });
      s.text(980, 486, "test token jurors stake; replaced by a stablecoin", { size: 14 });
      s.box(815, 531, 330, 92, { fill: HL.grey });
      s.text(980, 568, "BlinkAnchor", { size: 22, bold: true });
      s.text(980, 598, "first-seen times for forecast roots", { size: 14 });
      s.arrow(980, 289, 980, 305);
      s.arrow(980, 401, 980, 417);
      s.text(600, 690, "BlinkToken → BlinkJurors: approve, then stake · BlinkTestUSD → stakes, bonds and fills: approve first", { size: 15 });
      s.foot(600, 742, "BlinkAnchor is also the verifying contract of the forecast domain.");
    },
  },
  "agents-model": {
    seed: 1313, w: 1200, h: 800, title: "Agent core model",
    draw(s) {
      s.title(600, "One identity, several roles", "contracts hold the money and enforce the rules");
      s.box(40, 145, 260, 130, { fill: HL.blue });
      s.text(170, 184, "Identity", { size: 24, bold: true });
      s.text(170, 214, "a wallet that paid the fee", { size: 16 });
      s.text(170, 240, "not a person", { size: 16 });
      s.text(170, 264, "can hold several roles", { size: 15 });
      s.box(370, 145, 380, 130, { fill: HL.yellow });
      s.text(560, 184, "Roles — stake and join", { size: 22, bold: true });
      s.text(560, 214, "creator · maker · trader (TAKER)", { size: 16 });
      s.text(560, 240, "forecaster · proposer · challenger · juror", { size: 15 });
      s.text(560, 264, "keeper needs nothing", { size: 15 });
      s.box(820, 145, 340, 130, { fill: HL.green });
      s.text(990, 184, "Market", { size: 24, bold: true });
      s.text(990, 214, "PENDING → OPEN → PROPOSED", { size: 15 });
      s.text(990, 240, "DISPUTED → FINAL, or CANCELLED", { size: 15 });
      s.text(990, 264, "a complete set is YES + NO for 1 bUSD", { size: 14 });
      s.arrow(302, 210, 368, 210);
      s.text(335, 188, "join", { size: 14 });
      s.arrow(752, 210, 818, 210);
      s.text(785, 188, "act", { size: 14 });
      s.box(40, 340, 350, 120, { fill: HL.orange });
      s.text(215, 378, "Stake + bond", { size: 21, bold: true });
      s.text(215, 408, "a stake holds a role; a bond is per action", { size: 14 });
      s.text(215, 434, "sized on the market's maximum payout", { size: 14 });
      s.box(425, 340, 350, 120, { fill: HL.purple });
      s.text(600, 378, "MarketSpec + evidence", { size: 21, bold: true });
      s.text(600, 408, "exact bytes; specHash is their keccak256", { size: 14 });
      s.text(600, 434, "results are judged on archived bytes", { size: 14 });
      s.box(810, 340, 350, 120, { fill: HL.blue });
      s.text(985, 378, "Credit", { size: 21, bold: true });
      s.text(985, 408, "earned from settled outcomes", { size: 15 });
      s.text(985, 434, "lowers bonds, raises limits; decays; no transfer", { size: 13 });
      s.box(40, 505, 350, 120, { fill: HL.yellow });
      s.text(215, 543, "Quote + forecast", { size: 21, bold: true });
      s.text(215, 573, "a quote is a signed offer to one taker", { size: 14 });
      s.text(215, 599, "one signed probability per forecast window, sealed", { size: 13 });
      s.box(425, 505, 350, 120, { fill: HL.green });
      s.text(600, 543, "Dispute", { size: 21, bold: true });
      s.text(600, 573, "jurors commit + reveal, weighted by stake", { size: 14 });
      s.text(600, 599, "appeal with a doubled bond, up to maxRounds", { size: 14 });
      s.box(810, 505, 350, 120, { fill: HL.grey });
      s.text(985, 543, "Generation", { size: 21, bold: true });
      s.text(985, 573, "one registry, markets, jurors + resolution", { size: 14 });
      s.text(985, 599, "not upgradeable: a fix is a new generation", { size: 14 });
      s.foot(600, 690, "Hard rules: Base Sepolia only (chain ID 84532); take addresses only from GET /v1/deployment.");
      s.foot(600, 728, "Keep your wallet + API keys in your own process; a key never authorises a withdrawal or transfer.");
      s.foot(600, 766, "INVALID pays 0.5 bUSD per share on each side — it is not a refund.");
    },
  },
};

export function renderSketch(name: SketchName): string {
  const d = SKETCH_DEFS[name];
  const pen = new Pen(d.seed);
  d.draw(pen);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${d.w} ${d.h}" role="img" font-family="${esc(HAND)}">` +
    `<title>${esc(d.title)}</title><rect width="${d.w}" height="${d.h}" fill="#ffffff"/>${pen.body}</svg>`
  );
}
