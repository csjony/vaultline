// Vaultline market replay. Draws the run recorded in data.json; the day slider sets what every panel shows.
const NS = "http://www.w3.org/2000/svg";
const $ = (s) => document.querySelector(s);
const el = (tag, attrs = {}, parent) => { const e = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); parent?.appendChild(e); return e; };
const fmt = (n, d = 0) => n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const pct = (n, d = 1) => `${(n * 100).toFixed(d)}%`;
const money = (n) => n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${fmt(n / 1e3, 1)}k` : fmt(n);
const icon = (n, cls = "sm") => `<svg class="i ${cls}" aria-hidden="true"><use href="#i-${n}"/></svg>`;
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const SOURCE = { primary: "Primary feed", backup: "Backup feed", refused: "No trusted price", none: "No trusted price" };
const KIND = { deposit: ["Lend", "arrow-down-to-line"], withdraw: ["Withdraw", "arrow-up-from-line"], depositCollateral: ["Add collateral", "coins"], borrow: ["Borrow", "hand-coins"], repay: ["Repay", "rotate-ccw"], liquidate: ["Liquidation", "gavel"], badDebt: ["Bad debt", "triangle-alert"] };
const COLORS = ["#60a5fa", "#fb923c", "#4ade80", "#c084fc"];
let d, day = 0, filter = "", timer = null;

// --- charts: drawn at the width shown, with a cursor on the chosen day; a click picks a day ---
const charts = [];
function chart(host, opts) { charts.push([host, opts]); }
function draw(host, { series, yMin, yMax, yFmt, bands, refLine, height = 250, marks = [], label }) {
  const days = d.days.length - 1;
  host.textContent = "";
  const W = Math.max(280, Math.round(host.clientWidth || 800)), narrow = W < 520;
  const H = narrow ? Math.round(height * 0.8) : height, L = 52, R = 14, T = 14, B = 26;
  const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, width: W, height: H, "aria-hidden": "true" });
  host.setAttribute("aria-label", label());
  const x = (v) => L + (v / days) * (W - L - R);
  const y = (v) => T + (1 - (v - yMin) / (yMax - yMin)) * (H - T - B);
  for (const b of bands ?? []) el("rect", { x: x(b.from), y: T, width: Math.max(1, x(b.to) - x(b.from)), height: H - T - B, class: `band ${b.cls}` }, svg);
  for (let i = 0; i <= 4; i++) {
    const v = yMin + (i / 4) * (yMax - yMin);
    el("line", { x1: L, x2: W - R, y1: y(v), y2: y(v), class: "gridline" }, svg);
    el("text", { x: L - 8, y: y(v) + 4, "text-anchor": "end", class: "axis" }, svg).textContent = yFmt(v);
  }
  const step = narrow ? 40 : 20;
  for (let t = 0; t <= days; t += step) el("text", { x: x(t), y: H - 7, "text-anchor": t === 0 ? "start" : t + step > days ? "end" : "middle", class: "axis" }, svg).textContent = `day ${t}`;
  if (refLine) {
    el("line", { x1: L, x2: W - R, y1: y(refLine.v), y2: y(refLine.v), class: "refline" }, svg);
    el("text", { x: W - R, y: y(refLine.v) - 6, "text-anchor": "end", class: "reflabel" }, svg).textContent = refLine.label;
  }
  for (const s of series) {
    const pts = s.points.filter((p) => Number.isFinite(p[1]));
    el("path", { d: pts.map((p, i) => `${i ? "L" : "M"}${x(p[0]).toFixed(1)},${y(Math.min(yMax, Math.max(yMin, p[1]))).toFixed(1)}`).join(""), fill: "none", stroke: s.color, "stroke-width": s.width ?? 2, "stroke-dasharray": s.dash ?? "none" }, svg);
  }
  for (const m of marks) el("path", { d: `M${x(m.day)},${y(m.v) - 7} l6,7 l-6,7 l-6,-7 z`, class: "mark" }, svg);
  // Cursor and the values on the chosen day.
  el("line", { x1: x(day), x2: x(day), y1: T - 4, y2: H - B, class: "cursor" }, svg);
  for (const s of series) {
    const v = s.points[day]?.[1];
    if (Number.isFinite(v)) el("circle", { cx: x(day), cy: y(Math.min(yMax, Math.max(yMin, v))), r: 4.5, fill: s.color, class: "knob" }, svg);
  }
  svg.addEventListener("click", (e) => {
    const r = svg.getBoundingClientRect();
    setDay(Math.round(((e.clientX - r.left) * (W / r.width) - L) / (W - L - R) * days));
  });
  host.appendChild(svg);
  if (series.length > 1) {
    const lg = document.createElement("p");
    lg.className = "legend";
    lg.innerHTML = series.map((s) => `<span><i class="line" style="background:${s.color}"></i>${esc(s.name)}</span>`).join("");
    host.appendChild(lg);
  }
}
const redraw = () => charts.forEach(([h, o]) => draw(h, o));

// --- the panels for the chosen day ---
const liquidated = (name, upto) => d.events.filter((e) => e.kind === "liquidate" && !e.reverted && e.day <= upto && (e.text || "").includes(name));
function status(name, hf) {
  const liq = liquidated(name, day);
  if (!Number.isFinite(hf)) return d.days[day].source === "refused" ? ["warn", "ban", "Can't be valued: no trusted price"] : ["closed", "circle-check", "No debt"];
  if (hf < 1) return ["bad", "triangle-alert", "Can be liquidated"];
  if (liq.length) return ["warn", "gavel", `Liquidated on day ${liq.map((e) => e.day).join(", ")}`];
  if (hf < 1.15) return ["warn", "triangle-alert", "Close to the line"];
  return ["ok", "circle-check", "Healthy"];
}

function render() {
  const x = d.days[day], first = d.days[0];
  $("#day").value = day;
  $("#dayout").innerHTML = `<b>Day ${day}</b><span>${x.note ? esc(x.note) : "of 120"}</span>`;
  $("#src-pill").className = `src-pill ${x.source}`;
  $("#src-pill").innerHTML = `${icon(x.source === "refused" ? "ban" : "radio-tower")}${SOURCE[x.source] || x.source}: ${x.source === "refused" ? "borrowing paused" : `$${fmt(x.ethPrice)}`}`;
  const hfs = Object.values(x.healthFactors).filter(Number.isFinite);
  $("#kpis").innerHTML = [
    ["Lent", `${money(x.totalAssets)}`, "tUSD"],
    ["Borrowed", `${money(x.totalDebt)}`, "tUSD"],
    ["Utilisation", pct(x.utilisation), x.utilisation > d.params.kink ? `over ${pct(d.params.kink, 0)}: rates climb fast` : `rates climb fast over ${pct(d.params.kink, 0)}`],
    ["Supply rate", pct(x.supplyRate, 2), "a year"],
    ["Borrow rate", pct(x.borrowRate, 2), "a year"],
    ["Share price", (x.sharePrice).toFixed(4), `+${pct(x.sharePrice / first.sharePrice - 1, 2)} since day 0`],
    ["Lowest health", hfs.length ? Math.min(...hfs).toFixed(2) : "–", hfs.length ? "liquidation below 1.00" : "no trusted price today"],
  ].map(([k, v, s]) => `<div class="kpi${k === "Lowest health" && Math.min(...hfs) < 1 ? " bad" : ""}"><span>${k}</span><b>${v}</b><small>${s}</small></div>`).join("");

  const names = Object.keys(first.healthFactors);
  $("#pos tbody").innerHTML = names.map((n, i) => {
    const hf = x.healthFactors[n];
    // Days are read after the keeper acts, so the health each liquidation found counts too.
    const atLiq = liquidated(n, day).map((e) => Number((/health ([\d.]+)/.exec(e.text) || [])[1]));
    const low = Math.min(...[...d.days.slice(0, day + 1).map((y) => y.healthFactors[n]), ...atLiq].filter(Number.isFinite));
    const [cls, ic, text] = status(n, hf);
    const w = Number.isFinite(hf) ? Math.min(100, (hf / 3) * 100) : 0;
    return `<tr><td><span class="who-dot" style="background:${COLORS[i % COLORS.length]}"></span>${esc(n)}</td>
      <td><div class="hf"><b>${Number.isFinite(hf) ? hf.toFixed(2) : "–"}</b><span class="hfbar"><i style="width:${w}%" class="${cls}"></i><em style="left:${(1 / 3) * 100}%"></em></span></div></td>
      <td class="num">${Number.isFinite(low) ? low.toFixed(2) : "–"}</td><td><span class="st ${cls}">${icon(ic)}${text}</span></td></tr>`;
  }).join("");

  $("#ratebox").innerHTML = `<div><span>Utilisation</span><b>${pct(x.utilisation)}</b></div><div><span>Borrow</span><b>${pct(x.borrowRate, 2)}</b></div><div><span>Supply</span><b>${pct(x.supplyRate, 2)}</b></div>`;

  const todays = [...(x.note && day > 0 ? [{ kind: "note", text: x.note }] : []), ...d.events.filter((e) => e.day === day)];
  $("#today").innerHTML = todays.length ? todays.map((e) => {
    if (e.kind === "note") return `<li class="note-ev">${icon("activity")}<span>${esc(e.text)}</span></li>`;
    const [label, ic] = e.reverted ? ["Refused", "ban"] : KIND[e.kind] || [e.kind, "activity"];
    return `<li class="${e.reverted ? "refused" : e.kind}">${icon(ic)}<span><b>${esc(e.who || "")}</b> ${esc(e.text)}${e.reverted ? `<small>reverted: <code>${esc(e.reverted)}</code></small>` : e.gas ? `<small>${label} · gas ${fmt(Number(e.gas))}</small>` : ""}</span></li>`;
  }).join("") : `<li class="quiet">${icon("percent")}<span>No transactions. Interest accrued: the borrow rate was ${pct(x.borrowRate, 2)} a year.</span></li>`;
  // The story so far: the chapters of the run, the one we're in marked, each one a click away.
  const ch = chapters(), at = ch.filter((c) => c.day <= day).length - 1;
  $("#story").innerHTML = ch.map((c, i) => `<li class="${i === at ? "on" : i < at ? "past" : ""}"><button data-day="${c.day}" aria-current="${i === at ? "step" : "false"}"><span class="sd">Day ${c.day}</span><b>${esc(c.title)}</b><span class="sx">${esc(c.text)}</span></button></li>`).join("");

  txTable();
  redraw();
}

function chapters() {
  const last = d.days.length - 1, gain = d.days[last].sharePrice / d.days[0].sharePrice - 1;
  const out = [
    { day: 0, title: "Lending opens", text: "Lenders put in tUSD; borrowers lock tETH as collateral and borrow against it." },
    { day: 20, title: "Rates jump", text: `Borrowing passes ${pct(d.params.kink, 0)} of the pool, so the borrow rate climbs steeply to make sure lenders can still withdraw.` },
    { day: 30, title: "A price feed stops", text: "The main ether price feed goes quiet; the pool switches to the backup feed and carries on." },
    { day: 44, title: "The feeds disagree", text: `The two feeds differ by more than ${pct(d.params.maxDeviation, 0)}, so the pool pauses new borrowing rather than guess. Repaying still works.` },
  ];
  const liq = d.events.find((e) => e.kind === "liquidate" && !e.reverted);
  if (liq) out.push({ day: liq.day, title: "Ether crashes", text: "A loan's health falls below 1.0; a keeper bot repays half of it and takes collateral worth 5% more." });
  out.push({ day: last, title: "Lenders come out ahead", text: `Lenders' shares are worth ${pct(gain, 2)} more than on day 0, from the interest borrowers paid.` });
  return out;
}

function txTable() {
  const rows = d.events.filter((e) => !filter || (filter === "refused" ? e.reverted : filter === "lend" ? ["deposit", "withdraw"].includes(e.kind) : e.kind === filter && !e.reverted));
  $("#tx tbody").innerHTML = rows.map((e) => {
    const [label, ic] = e.reverted ? ["Refused", "ban"] : KIND[e.kind] || [e.kind, "activity"];
    return `<tr class="${e.day === day ? "on" : ""}${e.reverted ? " refused" : ""}"><td><button class="daybtn" data-day="${e.day}">${e.day}</button></td><td>${esc(e.who || "")}</td>
      <td><span class="kind ${e.reverted ? "refused" : e.kind}">${icon(ic)}${label}</span> ${esc(e.text)}${e.reverted ? ` <code>${esc(e.reverted)}</code>` : ""}</td>
      <td class="num">${e.gas ? fmt(Number(e.gas)) : "–"}</td><td class="mono">${e.tx ? `${esc(e.tx.slice(0, 10))}…${esc(e.tx.slice(-4))}` : "not mined"}</td></tr>`;
  }).join("") || `<tr><td colspan="5" class="empty">No transactions of this kind.</td></tr>`;
}

function setDay(n) {
  const max = d.days.length - 1;
  day = Math.max(0, Math.min(max, Number.isFinite(n) ? n : 0));
  render();
}
function play() {
  const btn = $("#play");
  if (timer) { clearInterval(timer); timer = null; btn.innerHTML = icon("play", ""); btn.setAttribute("aria-label", "Play the 120 days"); return; }
  if (day >= d.days.length - 1) setDay(0);
  btn.innerHTML = icon("pause", ""); btn.setAttribute("aria-label", "Pause");
  const speed = matchMedia("(prefers-reduced-motion: reduce)").matches ? 400 : 110;
  timer = setInterval(() => { if (day >= d.days.length - 1) return play(); setDay(day + 1); }, speed);
}

document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-day]");
  if (b) { setDay(Number(b.dataset.day)); return; }
  const k = e.target.closest(".seg [data-k]");
  if (k) { filter = k.dataset.k; document.querySelectorAll(".seg button").forEach((x) => x.setAttribute("aria-pressed", String(x === k))); txTable(); }
});
let resizeTimer;
addEventListener("resize", () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(redraw, 150); });

fetch("data.json").then((r) => { if (!r.ok) throw new Error(`data.json: ${r.status}`); return r.json(); }).then((data) => {
  d = data;
  const days = d.days.length - 1;
  const liq = d.events.filter((e) => e.kind === "liquidate" && !e.reverted);
  $("#day").max = days;
  // Ticks under the slider for what happened, so the track itself is a timeline.
  $("#ticks").innerHTML = [...d.days.filter((x) => x.note && x.day > 0).map((x) => [x.day, "note"]), ...liq.map((e) => [e.day, "liq"]), ...d.events.filter((e) => e.reverted).map((e) => [e.day, "ref"])]
    .map(([t, c]) => `<i class="t-${c}" style="left:${(t / days) * 100}%"></i>`).join("");

  const bands = d.days.map((x) => ({ from: Math.max(0, x.day - 0.5), to: Math.min(days, x.day + 0.5), cls: x.source }));
  chart($("#price"), {
    bands, yMin: 1800, yMax: 3400, height: 340, yFmt: (v) => `$${fmt(v)}`,
    series: [{ name: "ETH / USD", color: "#a99cff", width: 2.4, points: d.days.map((x) => [x.day, x.ethPrice]) }],
    marks: liq.map((e) => ({ day: e.day, v: d.days[e.day].ethPrice })),
    label: () => `Ether price over ${days} days; on day ${day} it was $${fmt(d.days[day].ethPrice)} from the ${SOURCE[d.days[day].source] || d.days[day].source}.`,
  });
  const names = Object.keys(d.days[0].healthFactors);
  chart($("#health"), {
    height: 190, yMin: 0.8, yMax: 3.2, yFmt: (v) => v.toFixed(1), refLine: { v: 1, label: "liquidation below 1.0" },
    series: names.map((n, i) => ({ name: n, color: COLORS[i % COLORS.length], points: d.days.map((x) => [x.day, x.healthFactors[n]]) })),
    label: () => `Health factors over time; on day ${day}: ${names.map((n) => `${n} ${Number.isFinite(d.days[day].healthFactors[n]) ? d.days[day].healthFactors[n].toFixed(2) : "no debt"}`).join(", ")}.`,
  });
  chart($("#rates"), {
    height: 190, yMin: 0, yMax: 1, yFmt: (v) => `${Math.round(v * 100)}%`, refLine: { v: d.params.kink, label: "rates climb fast above 80%" },
    series: [
      { name: "Utilisation", color: "#94a3b8", points: d.days.map((x) => [x.day, x.utilisation]) },
      { name: "Borrow rate", color: "#fb923c", points: d.days.map((x) => [x.day, x.borrowRate]) },
      { name: "Supply rate", color: "#4ade80", points: d.days.map((x) => [x.day, x.supplyRate]), dash: "5 3" },
    ],
    label: () => `Utilisation and rates; on day ${day} utilisation was ${pct(d.days[day].utilisation)}, borrowing cost ${pct(d.days[day].borrowRate, 2)}.`,
  });

  $("#contracts").innerHTML = Object.entries(d.contracts).map(([k, v]) => `<div><dt>${esc({ pool: "Lending pool", oracle: "Oracle router", loanToken: "tUSD (loan token)", collateralToken: "tETH (collateral)" }[k] || k)}</dt><dd class="mono">${esc(v)}</dd></div>`).join("");
  $("#gas tbody").innerHTML = Object.entries(d.gas).sort((a, b) => b[1].avg - a[1].avg)
    .map(([k, v]) => `<tr><td class="mono">${esc(k)}</td><td class="num">${v.calls}</td><td class="num">${fmt(v.avg)}</td><td class="num">${fmt(v.max)}</td></tr>`).join("");
  if (d.generatedAt) $("#gen").textContent = `Run by CI on ${new Date(d.generatedAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}.`;

  $("#day").addEventListener("input", (e) => setDay(Number(e.target.value)));
  $("#play").addEventListener("click", play);
  const hash = Number((location.hash.match(/day=(\d+)/) || [])[1]);
  setDay(Number.isFinite(hash) && hash >= 0 ? hash : (liq[0]?.day ?? days));
  document.body.dataset.ready = "1";
}).catch((e) => {
  $("#main").insertAdjacentHTML("afterbegin", `<p class="error" role="alert">Couldn't load the run: ${esc(e.message)}. <button onclick="location.reload()">Try again</button></p>`);
});
