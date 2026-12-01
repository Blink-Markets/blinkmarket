// Deterministic hand-drawn explainer diagrams (ink + pastel highlighters), ported from the approved mockup
// docs/superpowers/specs/assets/2026-10-10-docs-sketches-mockup.html. Pure: no imports, seeded RNG.

export const SKETCHES = ["payout", "lifecycle", "roles-stages", "architecture", "trade-flow"] as const;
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
