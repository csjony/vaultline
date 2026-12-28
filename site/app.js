// Draws the run recorded in data.json with plain SVG.
const NS = "http://www.w3.org/2000/svg";
const el = (tag, attrs = {}, parent) => { const e = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); parent?.appendChild(e); return e; };
const fmt = (n, d = 0) => n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });

// Charts are drawn at the width they're shown at, so labels stay readable on a phone, and redrawn on resize.
const drawn = [];
function chart(host, opts) {
  drawn.push([host, opts]);
  draw(host, opts);
}
function draw(host, { days, series, yMin, yMax, yFmt, bands, refLine, height = 240 }) {
  host.textContent = "";
  const W = Math.max(300, Math.round(host.clientWidth || 860)), narrow = W < 560;
  const H = narrow ? Math.round(height * 0.85) : height, L = 46, R = 12, T = 12, B = 26;
  const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: "img" });
  const x = (d) => L + (d / days) * (W - L - R);
  const y = (v) => T + (1 - (v - yMin) / (yMax - yMin)) * (H - T - B);
  for (const b of bands ?? []) el("rect", { x: x(b.from), y: T, width: Math.max(1, x(b.to) - x(b.from)), height: H - T - B, fill: b.color }, svg);
  for (let i = 0; i <= 4; i++) {
    const v = yMin + (i / 4) * (yMax - yMin);
    el("line", { x1: L, x2: W - R, y1: y(v), y2: y(v), stroke: "#eef2f7" }, svg);
    el("text", { x: L - 6, y: y(v) + 4, "text-anchor": "end" }, svg).textContent = yFmt(v);
  }
  const step = narrow ? 40 : 20;
  for (let d = 0; d <= days; d += step) {
    el("text", { x: x(d), y: H - 8, "text-anchor": d === 0 ? "start" : d + step > days ? "end" : "middle" }, svg).textContent = `day ${d}`;
  }
  if (refLine) {
    el("line", { x1: L, x2: W - R, y1: y(refLine.v), y2: y(refLine.v), stroke: "#dc2626", "stroke-dasharray": "4 4" }, svg);
    el("text", { x: W - R, y: y(refLine.v) - 5, "text-anchor": "end", class: "lbl ref" }, svg).textContent = refLine.label;
  }
  for (const s of series) {
    const pts = s.points.filter((p) => p[1] !== null && p[1] !== undefined && Number.isFinite(p[1]));
    if (!pts.length) continue;
    el("path", { d: pts.map((p, i) => `${i ? "L" : "M"}${x(p[0]).toFixed(1)},${y(Math.min(yMax, Math.max(yMin, p[1]))).toFixed(1)}`).join(""), fill: "none", stroke: s.color, "stroke-width": s.width ?? 2 }, svg);
  }
  for (const m of series.flatMap((s) => s.marks ?? [])) {
    el("circle", { cx: x(m.day), cy: y(m.v), r: 5, fill: m.color, stroke: "#fff", "stroke-width": 2 }, svg).appendChild(el("title")).textContent = m.title;
  }
  host.appendChild(svg);
  if (series.length > 1 || series[0]?.legend) {
    const lg = document.createElement("p");
    lg.className = "legend";
    lg.innerHTML = series.map((s) => `<span><i class="line" style="background:${s.color}"></i>${s.name}</span>`).join("");
    host.appendChild(lg);
  }
}
let resizeTimer;
addEventListener("resize", () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => drawn.forEach(([h, o]) => draw(h, o)), 150); });

fetch("data.json").then((r) => r.json()).then((d) => {
  const days = d.days.length - 1;
  const first = d.days[0], last = d.days[days];
  const liq = d.events.filter((e) => e.kind === "liquidate" && !e.reverted);
  const refused = d.events.filter((e) => e.reverted);
  const peakU = Math.max(...d.days.map((x) => x.utilisation));
  document.getElementById("stats").innerHTML = [
    [`+${((last.sharePrice / first.sharePrice - 1) * 100).toFixed(2)}%`, "lenders' share price over 120 days"],
    [`${(peakU * 100).toFixed(1)}%`, "highest utilisation"],
    [String(liq.length), "liquidations by the keeper bot"],
    [String(refused.length), `transaction${refused.length === 1 ? "" : "s"} refused for want of a trusted price`],
  ].map(([b, s]) => `<div><b>${b}</b><span>${s}</span></div>`).join("");

  // Price, with the oracle's source as background bands.
  const bands = [];
  for (const x of d.days) {
    const color = x.source === "primary" ? "#eef2ff" : x.source === "backup" ? "#fef3c7" : "#fee2e2";
    bands.push({ from: Math.max(0, x.day - 0.5), to: Math.min(days, x.day + 0.5), color });
  }
  const prices = d.days.map((x) => [x.day, x.ethPrice]);
  chart(document.getElementById("price"), {
    days, bands, yMin: 1800, yMax: 3400, yFmt: (v) => `$${fmt(v)}`,
    series: [{ name: "ETH / USD", color: "#4f46e5", points: prices, marks: liq.map((e) => ({ day: e.day, v: d.days[e.day].ethPrice, color: "#dc2626", title: `Day ${e.day}: ${e.text}` })) }],
  });

  const colors = ["#0ea5e9", "#f97316", "#22c55e", "#a855f7"];
  const names = Object.keys(first.healthFactors);
  chart(document.getElementById("health"), {
    days, yMin: 0.8, yMax: 3.2, yFmt: (v) => v.toFixed(1), refLine: { v: 1, label: "liquidation at 1.0" },
    series: names.map((n, i) => ({ name: n, color: colors[i], points: d.days.map((x) => [x.day, x.healthFactors[n]]) })),
  });
  chart(document.getElementById("rates"), {
    days, yMin: 0, yMax: 1, yFmt: (v) => `${Math.round(v * 100)}%`, refLine: { v: d.params.kink, label: "kink at 80%" },
    series: [
      { name: "utilisation", color: "#334155", points: d.days.map((x) => [x.day, x.utilisation]) },
      { name: "borrow rate", color: "#dc2626", points: d.days.map((x) => [x.day, x.borrowRate]) },
      { name: "supply rate", color: "#16a34a", points: d.days.map((x) => [x.day, x.supplyRate]) },
    ],
  });

  const notes = d.days.filter((x) => x.note && x.day > 0).map((x) => ({ day: x.day, kind: "note", text: x.note }));
  const evs = [...d.events.filter((e) => e.day > 0), ...notes].sort((a, b) => a.day - b.day || (a.kind === "note" ? -1 : 1));
  document.getElementById("events").innerHTML = evs.map((e) => {
    const cls = e.reverted ? "refused" : e.kind === "badDebt" ? "bad" : "";
    const meta = e.reverted ? `refused: ${e.reverted}` : e.gas ? `gas ${fmt(Number(e.gas))} · ${e.tx.slice(0, 10)}…` : "";
    return `<li><span class="d">day ${e.day}</span><span class="${cls}">${e.who ? `<span class="who">${e.who}</span> ` : ""}${e.text}${meta ? `<span class="meta">${meta}</span>` : ""}</span></li>`;
  }).join("");

  document.querySelector("#gas tbody").innerHTML = Object.entries(d.gas).sort((a, b) => b[1].avg - a[1].avg)
    .map(([k, v]) => `<tr><td>${k}</td><td>${v.calls}</td><td>${fmt(v.avg)}</td><td>${fmt(v.max)}</td></tr>`).join("");
  document.body.dataset.ready = "1";
});
