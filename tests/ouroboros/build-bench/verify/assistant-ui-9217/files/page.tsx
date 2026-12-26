// The checks, run inside a page in Chrome: each renders charts through the package's public entries and measures what
// is drawn. A check throws with the reason when the behaviour is missing. drive.mjs gives every check a page of its own.
import { type ReactElement, type ReactNode, StrictMode, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server.browser";
import * as dg from "diagrammatic";
import * as interactive from "diagrammatic/interactive";
import { Chart, validateSpec } from "diagrammatic/spec";
import { WorldMap } from "diagrammatic/world";
import { PINNED } from "./pinned";

const { Root, Zoom, getSeriesColor } = interactive as any;
const C = dg as any;
const mouse = (kind: string, x = 0, y = 0): Promise<void> => (window as any).__mouse(kind, x, y);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function ok(condition: unknown, why: string): asserts condition {
  if (!condition) throw new Error(why);
}
const near = (a: number, b: number, slack: number, why: string) =>
  ok(Math.abs(a - b) <= slack, `${why}: ${a.toFixed(2)} and ${b.toFixed(2)}`);
const n1 = (v: number) => Math.round(v * 10) / 10;

/** Renders at the page's top left, so two charts can be compared; a render error is thrown here, as it would take down the app. */
function mount(node: ReactNode, width = 1000) {
  const host = document.createElement("div");
  host.style.cssText = `position:absolute;top:0;left:0;width:${width}px`;
  document.body.append(host);
  let failure: unknown;
  const root = createRoot(host, { onUncaughtError: (e) => { failure = e; } });
  const show = (next: ReactNode) => {
    flushSync(() => root.render(next));
    if (failure) throw new Error(`rendering throws ${String(failure)}`);
  };
  show(node);
  return Object.assign(host, { show });
}
/** A chart, checked for coordinates that are no numbers. */
function draw(node: ReactElement, width?: number) {
  const host = mount(node, width);
  clean(host);
  return host;
}
function clean(host: Element) {
  for (const el of host.querySelectorAll("svg, svg *"))
    for (const { name, value } of el.attributes)
      if (/^(aria-|data-|class)/.test(name) === false && /\b(NaN|Infinity|undefined)\b/.test(value))
        throw new Error(`<${el.tagName} ${name}="${value.slice(0, 60)}">`);
}

type Box = { l: number; r: number; t: number; b: number; w: number; h: number; x: number; y: number };
const box = (l: number, t: number, r: number, b: number): Box => ({ l, r, t, b, w: r - l, h: b - t, x: (l + r) / 2, y: (t + b) / 2 });
/** An element's drawn box on the page, without its stroke. */
function at(el: Element): Box {
  if (el.tagName.toLowerCase() === "svg") {
    const r = el.getBoundingClientRect();
    return box(r.left, r.top, r.right, r.bottom);
  }
  const g = el as SVGGraphicsElement;
  const b = g.getBBox(), m = g.getScreenCTM()!;
  const p = [[b.x, b.y], [b.x + b.width, b.y], [b.x, b.y + b.height], [b.x + b.width, b.y + b.height]].map(([x, y]) => new DOMPoint(x, y).matrixTransform(m));
  const xs = p.map((q) => q.x), ys = p.map((q) => q.y);
  return box(Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys));
}
const svgOf = (host: Element) => host.querySelector("svg")!;
const all = <T extends Element = SVGGraphicsElement>(host: Element, selector: string) => [...host.querySelectorAll<T>(selector)];
const seen = (el: Element) => {
  for (let e: Element | null = el; e && e.tagName.toLowerCase() !== "svg"; e = e.parentElement) {
    const s = getComputedStyle(e);
    if (s.display === "none" || s.visibility === "hidden" || Number(s.opacity) === 0) return false;
  }
  return true;
};
const fillOf = (el: Element) => getComputedStyle(el).fill;
const alphaOf = (color: string) => (color === "none" || color === "transparent" ? 0 : Number(/(?:,|\/)\s*([\d.]+)\)$/.exec(color.startsWith("rgba") || color.includes("/") ? color : "")?.[1] ?? 1));
/** Drawn shapes, without the transparent hit targets. */
const painted = (host: Element, selector = "rect, circle, ellipse, path, line, polygon, polyline") =>
  all(host, selector).filter((el) => !el.closest("defs, clipPath") && seen(el) && (alphaOf(fillOf(el)) > 0 || alphaOf(getComputedStyle(el).stroke) > 0));
const filled = (host: Element, selector: string) => painted(host, selector).filter((el) => alphaOf(fillOf(el)) > 0);
const own = (host: Element, i: number, tag: string) =>
  filled(host, tag.split(", ").map((t) => `${t}[data-part="mark"][data-i="${i}"], [data-part="mark"][data-i="${i}"] ${t}`).join(", "));
const contains = (el: Element, x: number, y: number) =>
  (el as SVGGeometryElement).isPointInFill(new DOMPoint(x, y).matrixTransform((el as SVGGraphicsElement).getScreenCTM()!.inverse()));
function inside(el: Element, host: Element, what: string, slack = 0.6) {
  const b = at(el), s = at(svgOf(host));
  ok(b.l >= s.l - slack && b.r <= s.r + slack && b.t >= s.t - slack && b.b <= s.b + slack,
    `${what} lies outside the chart: ${[b.l - s.l, b.t - s.t, b.r - s.l, b.b - s.t].map(n1)} in ${n1(s.w)} by ${n1(s.h)}`);
}
/** A text's box; its width is the smaller of Chrome's and the package's own measure, which its layouts go by. */
function textAt(el: Element): Box {
  const b = at(el), px = Number.parseFloat(getComputedStyle(el).fontSize);
  const w = Math.min(b.w, C.textWidth(el.textContent ?? "", px));
  const anchor = getComputedStyle(el).textAnchor;
  const l = anchor === "end" ? b.r - w : anchor === "middle" ? b.x - w / 2 : b.l;
  return box(l, b.y - px * 0.36, l + w, b.y + px * 0.36);
}
const texts = (host: Element) => all<SVGTextElement>(host, "text").filter((t) => t.textContent!.trim() && seen(t));
const textOf = (host: Element, content: string | RegExp) =>
  texts(host).find((t) => (typeof content === "string" ? t.textContent === content : content.test(t.textContent!)));
const overlap = (a: Box, b: Box) => Math.min(Math.min(a.r, b.r) - Math.max(a.l, b.l), Math.min(a.b, b.b) - Math.max(a.t, b.t));
function apart(host: Element, slack = 1) {
  const all = texts(host).map((t) => [t.textContent, textAt(t)] as const);
  for (const [i, [a, ab]] of all.entries())
    for (const [b, bb] of all.slice(i + 1)) ok(overlap(ab, bb) <= slack, `the texts "${a}" and "${b}" overlap`);
}
function polyline(el: Element, count = 600) {
  const g = el as SVGGeometryElement, m = g.getScreenCTM()!, length = g.getTotalLength();
  return Array.from({ length: count + 1 }, (_, i) => g.getPointAtLength((length * i) / count).matrixTransform(m));
}
const yAt = (points: DOMPoint[], x: number) => points.reduce((a, b) => (Math.abs(b.x - x) < Math.abs(a.x - x) ? b : a)).y;
const sameBox = (a: Box, b: Box, slack = 0.5) => [a.l - b.l, a.r - b.r, a.t - b.t, a.b - b.b].every((d) => Math.abs(d) <= slack);

const items = (...values: number[]) => values.map((value, i) => ({ label: `item${i}`, value }));

/** Filled shapes that cover a ring around the middle of a full-turn chart. */
function ringCovered(host: Element, what: string, radiusShare: number, hole = false) {
  const marks = filled(host, "path, circle").filter((el) => el.closest('[data-part="mark"]'));
  const boxes = marks.map(at);
  const b = box(Math.min(...boxes.map((x) => x.l)), Math.min(...boxes.map((x) => x.t)), Math.max(...boxes.map((x) => x.r)), Math.max(...boxes.map((x) => x.b)));
  ok(marks.length && b.w > 100 && Math.abs(b.w - b.h) < 4, `${what} draws no full circle (${n1(b.w)} by ${n1(b.h)})`);
  for (let k = 0; k < 12; k++) {
    const a = (k + 0.3) * (Math.PI / 6);
    ok(marks.some((el) => contains(el, b.x + (Math.cos(a) * b.w * radiusShare) / 2, b.y + (Math.sin(a) * b.h * radiusShare) / 2)), `${what} leaves part of the ring unfilled`);
  }
  if (hole) ok(!marks.some((el) => contains(el, b.x + 1, b.y + 1)), `${what} fills its hole`);
}

/** Hovers a point and gives the datum Root reports for it. */
async function hover(datums: any[], x: number, y: number) {
  datums.length = 0;
  await mouse("move", 1390, 990);
  await sleep(200);
  datums.length = 0;
  await mouse("move", x, y);
  await sleep(60);
  return datums.at(-1);
}
const drop = (host: Element) => at(svgOf(host));

/** Checks that a wheel over the chart keeps the data under the pointer in place. */
async function wheelKeepsPoint(chart: Element, view: () => any, share: number) {
  await sleep(100);
  const s = chart.getBoundingClientRect(), before = { ...view() };
  const x = s.left + s.width * share, y = s.top + s.height * share;
  await mouse("move", x, y);
  await mouse("wheel", 0, -350);
  await sleep(100);
  const after = view();
  ok(after.w < before.w * 0.9, "the wheel does not zoom");
  const spot = (v: any) => [v.x + v.w * share, v.y + v.h * share];
  const [ax, ay] = spot(before), [bx, by] = spot(after);
  ok(Math.abs(ax! - bx!) < 0.02 && Math.abs(ay! - by!) < 0.02, `zooming at ${share} of the chart moves the point under the pointer from ${ax!.toFixed(3)}, ${ay!.toFixed(3)} to ${bx!.toFixed(3)}, ${by!.toFixed(3)}`);
}

function tree(branches: number, leaves: number) {
  return { label: "root", children: Array.from({ length: branches }, (_, b) => ({ label: `b${b}`, children: Array.from({ length: leaves }, (_, l) => ({ label: `b${b}l${l}`, value: 1 })) })) };
}

const FAR = [{ col: 0, row: 0, x: 300, y: -100 }, { col: 1, row: 1, x: 600, y: 150 }];
const TWO = [{ col: 0, row: 0, x: 0, y: 0 }, { col: 1, row: 0, x: 60, y: 0 }];
const dotsPerTile = (host: Element) => [0, 1].map((i) => own(host, i, "circle").length);
/** The middle of the plot, from the frame an ordinary chart of the same size has. */
const inMiddle = (v: number, lo: number, hi: number) => v > lo + (hi - lo) * 0.25 && v < lo + (hi - lo) * 0.75;

export const CHECKS: Record<string, () => void | Promise<void>> = {
  "nice-ticks-end"() {
    for (const [lo, hi] of [[1e16, 1e16 + 2], [-1e16 - 2, -1e16]] as const) {
      const ticks = C.niceTicks(lo, hi).map((t: any) => t.at);
      ok(ticks.length <= 12 && ticks.every((t: number) => t >= lo && t <= hi), `niceTicks(${lo}, ${hi}) gives ${ticks.slice(0, 5)}`);
    }
    ok(C.niceTicks(0, 100, 4).length >= 3, "niceTicks(0, 100) lost its ticks");
  },
  "spec-inherited-type"() {
    for (const type of ["constructor", "toString", "__proto__"]) {
      try { validateSpec(JSON.parse(`{"type":"${type}"}`)); } catch (e) {
        ok(!(e instanceof TypeError) && String(e).includes(type), `validateSpec throws an internal ${e}`);
        const plain = renderToStaticMarkup(<Chart spec={{ type: "nosuch" } as any} />);
        const html = renderToStaticMarkup(<Chart spec={JSON.parse(`{"type":"${type}"}`)} />);
        ok(html.replaceAll(type, "nosuch") === plain, `Chart does not draw its placeholder for ${type}`);
        continue;
      }
      throw new Error(`validateSpec accepts ${type}`);
    }
  },
  "spec-inherited-unit"() {
    const html = (unit: string) => renderToStaticMarkup(<Chart spec={JSON.parse(`{"type":"line","data":[1000,42500],"yTicks":3,"unit":"${unit}"}`)} />);
    for (const unit of ["__proto__", "constructor", "toString"]) ok(html(unit) === html("nosuch"), `the unit ${unit} is not treated as an unknown unit`);
  },
  "difference-area-lengths"() {
    for (const [a, b] of [[[10, 20, 30, 40], [15, 25, 35]], [[10, 20, 30], [15, 25, 35, 45]], [[10, 20], []]]) {
      const host = draw(<C.DifferenceArea actual={{ name: "act", data: a }} reference={{ name: "ref", data: b }} />);
      ok(at(host.querySelector('path[data-series="act"]')!).w > 20, "the actual line is gone");
    }
  },
  "difference-area-aligned"() {
    for (const [a, b] of [[[10, 20, 30, 40], [15, 25, 35]], [[10, 20, 30], [15, 25, 35, 45]]]) {
      const host = draw(<C.DifferenceArea actual={{ name: "act", data: a }} reference={{ name: "ref", data: b }} />);
      const act = at(host.querySelector('path[data-series="act"]')!), ref = at(host.querySelector('path[data-series="ref"]')!);
      const [short, long] = a!.length < b!.length ? [act, ref] : [ref, act];
      near(short.l, long.l, 1, "the two lines start at different places");
      near(short.r, long.l + (long.w * 2) / 3, 2, "the third sample of the short series is not at the third sample of the long one");
    }
  },
  "parallel-long-record"() {
    const host = draw(<C.ParallelCoordinates axes={["a", "b"]} records={[{ name: "long", values: [1, 2, 999] }, { name: "fits", values: [2, 3] }]} />);
    const own = all(host, '[data-series="long"] circle').filter(seen);
    ok(own.length === 2, `the record shows ${own.length} values on 2 axes`);
    for (const c of own) inside(c, host, "a value of the long record");
  },
  "parallel-short-record"() {
    const full = [{ name: "low", values: [4, 5, 10] }, { name: "high", values: [6, 7, 20] }];
    const ys = (records: any) => {
      const host = draw(<C.ParallelCoordinates axes={["a", "b", "c"]} records={records} />);
      const third = Math.max(...all(host, '[data-series="low"] circle').map((c) => at(c).x));
      return { low: all(host, '[data-series="low"] circle').map(at).find((c) => c.x === third)!.y, onThird: all(host, '[data-series="short"] circle').filter((c) => seen(c) && Math.abs(at(c).x - third) < 2).length };
    };
    const withShort = ys([...full, { name: "short", values: [5, 6] }]), without = ys(full);
    near(withShort.low, without.low, 1, "a missing value moves the axis's range");
    ok(withShort.onThird === 0, "a missing value is drawn as a value");
  },
  "upper-bound-large"() {
    const values = Array(400_000).fill(2);
    values[399_999] = 42;
    ok(C.upperBound(values) === 42, "upperBound gives a wrong maximum");
    ok(C.upperBound([3], [{ at: 50, label: "50" }], [{ at: 60 }]) === 60, "upperBound no longer counts ticks and guides");
  },
  "full-turn-pie"() {
    ringCovered(draw(<C.Pie items={items(5)} />), "a one-item Pie", 0.6);
    ringCovered(draw(<C.Pie items={items(5, 0)} />), "a Pie with one non-zero item", 0.6);
  },
  "full-turn-rings"() {
    ringCovered(draw(<C.Pie items={items(5)} inner={0.6} />), "a one-item donut", 0.85, true);
    ringCovered(draw(<C.PolarArea items={items(5)} />), "a one-item PolarArea", 0.6);
    ringCovered(draw(<C.Sunburst root={{ label: "r", children: [{ label: "only", children: [{ label: "x", value: 1 }, { label: "y", value: 2 }] }] }} />), "a Sunburst with one child", 0.9);
    const host = draw(<C.Sunburst root={{ label: "r", children: [{ label: "only", value: 1 }] }} />);
    ok(filled(host, "path, circle").some((el) => at(el).w > 80 && at(el).h > 80), "a Sunburst with a single leaf draws no ring");
  },
  "treemap-zero"() {
    const host = draw(<C.Treemap root={{ label: "r", children: [{ label: "five", value: 5 }, { label: "zero", value: 0 }, { label: "three", value: 3 }] }} />);
    const area = (name: string) => filled(host, `rect[data-series="${name}"]`).map(at).reduce((s, b) => s + b.w * b.h, 0);
    ok(area("zero") < 10, "the zero-valued child takes up space");
    ok(area("three") > 1000 && Math.abs(area("five") / area("three") - 5 / 3) < 0.25, "the other children are not drawn in proportion");
    draw(<C.Treemap root={{ label: "r", children: [{ label: "a", value: 0 }, { label: "b", value: 0 }] }} />);
  },
  "bump-lengths"() {
    const host = draw(<C.Bump series={[{ name: "short", ranks: [2, 1] }, { name: "long", ranks: [1, 2, 1, 2] }]} />);
    const xs = [...new Set(filled(host, 'circle[data-series="long"]').map((c) => n1(at(c).x)))];
    ok(xs.length === 4, `the longer series shows ${xs.length} of 4 stages`);
    for (const c of painted(host, '[data-series="long"]')) inside(c, host, "the longer series");
  },
  "scatter-negative-size"() {
    const host = draw(<C.Scatter points={[-9, 0, 4].map((size, i) => ({ x: i, y: i, size }))} />);
    const [minus, zero, plus] = [0, 1, 2].map((i) => own(host, i, "circle")[0]);
    ok(zero && plus && at(plus).w > at(zero).w, "the ordinary sizes are gone");
    ok(!minus || at(minus).w <= at(zero).w + 0.1, "a negative size draws a larger bubble than zero");
  },
  "chord-ribbon"() {
    const host = draw(<C.Chord groups={["a", "b", "c"]} flows={[{ from: "a", to: "b", value: 5 }, { from: "b", to: "c", value: 3 }]} width={600} height={600} />);
    const ribbons = all(host, "path[data-series2]");
    ok(ribbons.length === 2, "the ribbons are gone");
    for (const ribbon of ribbons) {
      const p = polyline(ribbon, 500), side = (a: DOMPoint, b: DOMPoint, c: DOMPoint) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
      ok(at(ribbon).w > 50, "a ribbon is not drawn");
      for (let i = 0; i < p.length - 1; i++)
        for (let j = i + 2; j < p.length - 1; j++) {
          if (i === 0 && j >= p.length - 3) continue;
          const [a, b, c, d] = [p[i]!, p[i + 1]!, p[j]!, p[j + 1]!];
          ok(!(side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0), "a ribbon's edges cross each other");
        }
    }
  },
  "venn-fits"() {
    for (const size of [{ width: 400, height: 400 }, { width: 240, height: 300 }]) {
      const host = draw(<C.Venn a={{ label: "A", value: 1 }} b={{ label: "B", value: 2 }} overlap={1} {...size} />);
      const circles = all(host, "circle, ellipse").filter((c) => at(c).w > 40);
      ok(circles.length >= 2, "the two circles are gone");
      for (const c of circles) inside(c, host, `a circle at ${size.width} by ${size.height}`);
    }
  },
  "venn-labels"() {
    apart(draw(<C.Venn a={{ label: "A very long first set label", value: 1 }} b={{ label: "A very long second set label", value: 2 }} overlap={3} />));
    apart(draw(<C.Venn a={{ label: "A very long first set label", value: 1 }} b={{ label: "B", value: 2 }} overlap={3} width={320} />));
  },
  "gauge-narrow"() {
    for (const props of [{}, { redline: 0.8 }]) {
      const host = draw(<C.Gauge value={0.68} width={100} label="rpm" {...props} />);
      dial(host, "path");
    }
  },
  "ring-narrow"() {
    dial(draw(<C.ProgressRing value={0.82} width={100} label="ship" />), "circle, path");
  },
  "narrow-dial-text"() {
    for (const [chart, letter] of [[<C.Gauge value={0.68} width={100} label="rpm" />, "r"], [<C.ProgressRing value={0.82} width={100} label="ship" />, "s"]] as const) {
      const host = draw(chart), value = textOf(host, /%$/), label = textOf(host, new RegExp(`^(${letter}|…)`));
      ok(value, "the value is gone");
      ok(!label || overlap(textAt(value), textAt(label)) <= 1, `the texts "${value.textContent}" and "${label?.textContent}" overlap`);
    }
  },
  "contour-flat"() {
    for (const [axis, points] of [["x", [0, 1, 2, 3].map((y) => ({ x: 7, y }))], ["y", [0, 1, 2, 3].map((x) => ({ x, y: 7 }))]] as const) {
      const host = draw(<C.Contour width={400} height={240} points={points} />);
      const s = drop(host), marks = painted(host, '[data-part="mark"]').map(at);
      const long = Math.max(...marks.map((b) => (axis === "x" ? b.h : b.w)));
      ok(long > 20, `a cloud with no spread on ${axis} draws ${n1(long)} px`);
      for (const b of marks) ok(inMiddle(axis === "x" ? b.x : b.y, axis === "x" ? s.l : s.t, axis === "x" ? s.r : s.b), `a cloud with no spread on ${axis} sits at the edge`);
      for (const el of painted(host, "ellipse")) ok((el as any).rx.baseVal.value > 0 && (el as any).ry.baseVal.value > 0, `a cloud with no spread on ${axis} has a zero radius`);
    }
  },
  "contour-angle"() {
    const wide = draw(<C.Contour width={400} height={240} points={Array.from({ length: 21 }, (_, x) => ({ x, y: x === 10 ? 1 : 0 }))} />);
    for (const el of painted(wide, '[data-part="mark"]')) ok(extentOf(el).w > extentOf(el).h, "a wide cloud's contour stands upright");
    for (const sign of [1, -1]) {
      const host = draw(<C.Contour width={400} height={240} points={Array.from({ length: 41 }, (_, i) => ({ x: i, y: sign * i + ((i * 7) % 11) }))} />);
      const outer = painted(host, '[data-part="mark"]').sort((a, b) => extentOf(b).w - extentOf(a).w)[0]!, b = extentOf(outer);
      const along = contains(outer, b.x + b.w * 0.25, b.y - (sign * b.h) / 4) && contains(outer, b.x - b.w * 0.25, b.y + (sign * b.h) / 4);
      const across = contains(outer, b.x + b.w * 0.25, b.y + (sign * b.h) / 4);
      ok(along && !across, `the contour does not follow a cloud that ${sign > 0 ? "rises" : "falls"}`);
    }
  },
  "column-negative"() {
    bars(draw(<C.Column items={[{ label: "gain", value: 10 }, { label: "loss", value: -5 }]} />), (h, i) => own(h, i, "rect, path")[0]);
  },
  "grouped-bar-negative"() {
    bars(draw(<C.GroupedBar groups={["Q1"]} series={[{ name: "gain", data: [10] }, { name: "loss", data: [-5] }]} />),
      (h, i) => filled(h, `rect[data-series="${i ? "loss" : "gain"}"], path[data-series="${i ? "loss" : "gain"}"]`)[0]);
  },
  "area-negative"() {
    const host = draw(<C.Area data={[10, 5, -5, -10]} />), s = drop(host);
    const area = filled(host, 'path[data-part="mark"]').sort((a, b) => at(b).h - at(a).h)[0]!, b = at(area);
    ok(b.h > s.h * 0.4 && b.b <= s.b - 4 && b.t >= s.t, `the area spans ${n1(b.t - s.t)} to ${n1(b.b - s.t)} of ${n1(s.h)}`);
    const has = (fx: number, fy: number) => contains(area, b.l + b.w * fx, b.t + b.h * fy);
    ok(has(0.1, 0.4) && !has(0.1, 0.7) && has(0.9, 0.6) && !has(0.9, 0.3), "the fill does not run between the values and zero");
  },
  "dot-plot-negative"() {
    const host = draw(<C.DotPlot items={[{ label: "loss", value: -5 }, { label: "gain", value: 10 }, { label: "some", value: 2 }]} />);
    const row = (label: string) => { const text = textOf(host, label)!, y = at(text).y; return { text: at(text), dot: filled(host, "circle").map(at).find((c) => Math.abs(c.y - y) < 6)! }; };
    const [loss, some, gain] = ["loss", "some", "gain"].map(row);
    ok(loss!.dot && some!.dot && gain!.dot, "a dot is missing");
    ok(loss!.dot.l >= loss!.text.r - 0.5, "the negative dot lies on or left of its row label");
    ok(loss!.dot.x < some!.dot.x && some!.dot.x < gain!.dot.x, "the dots are out of order");
  },
  "waterfall-negative"() {
    const host = draw(<C.Waterfall steps={[{ label: "start", value: 10, total: true }, { label: "drop", value: -15 }, { label: "end", value: -5, total: true }]} />);
    const [start, fall, end] = [0, 1, 2].map((i) => own(host, i, "rect")[0]);
    ok(start && fall && end, "a step is missing");
    const [a, b, c] = [at(start), at(fall), at(end)];
    near(a.t, b.t, 1.5, "the drop does not start where the total ends");
    near(b.h / a.h, 1.5, 0.05, "the drop is not drawn to scale");
    near(c.t, a.b, 1.5, "the negative total does not start at zero");
    near(c.b, b.b, 1.5, "the negative total does not end where the drop does");
    ok(b.b <= textAt(textOf(host, "drop")!).t + 1, "the drop runs through its category label");
  },
  "negative-labels"() {
    const column = draw(<C.Column values items={[{ label: "gain", value: 10 }, { label: "loss", value: -5 }]} />);
    const waterfall = draw(<C.Waterfall steps={[{ label: "start", value: 10, total: true }, { label: "loss", value: -15 }]} />);
    for (const [name, host, value] of [["Column", column, "5"], ["Waterfall", waterfall, "15"]] as const) {
      const label = textOf(host, new RegExp(`^[-−]${value}$`));
      ok(label, `${name} prints no label for the negative value`);
      inside(label, host, `${name}'s negative label`);
      const l = textAt(label);
      ok(overlap(l, textAt(textOf(host, "loss")!)) <= 0.5, `${name} prints the negative value over its category label`);
      ok(overlap(l, at(own(host, 1, "rect")[0]!)) <= 0.5, `${name} prints the negative value inside its bar`);
    }
  },
  "constant-values"() {
    const v = 20, group = { label: "g", low: v, q1: v, median: v, q3: v, high: v };
    const parts: [string, ReactElement, string][] = [
      ["BoxPlot", <C.BoxPlot groups={[group]} />, '[data-part="mark"] line, [data-part="mark"] rect'],
      ["Quadrant", <C.Quadrant points={[{ x: 12, y: -8 }, { x: 12, y: -8 }]} xLabel="x" yLabel="y" />, 'circle[data-part="mark"], [data-part="mark"] circle'],
      ["Scatter", <C.Scatter points={[{ x: 12, y: 12 }, { x: 12, y: 12 }]} />, 'circle[data-part="mark"], [data-part="mark"] circle'],
    ];
    for (const [name, chart, selector] of parts) {
      const host = draw(chart), s = drop(host), marks = painted(host, selector).map(at);
      ok(marks.length, `${name} draws nothing`);
      for (const b of marks) ok(inMiddle(b.y, s.t, s.b) && (name === "BoxPlot" || inMiddle(b.x, s.l, s.r)), `${name} puts constant data at ${n1(b.x - s.l)}, ${n1(b.y - s.t)} of ${n1(s.w)} by ${n1(s.h)}`);
    }
  },
  "column-log-constant"() {
    for (const values of [[10], [10, 10, 10]]) {
      const host = draw(<C.Column yScale="log" items={items(...values)} />);
      for (const i of values.keys()) { const bar = own(host, i, "rect")[0]; ok(bar && at(bar).h > drop(host).h * 0.08, `a log column of one value is ${bar ? n1(at(bar).h) : 0} px high`); inside(bar, host, "a log column"); }
    }
  },
  "guides-other-axis"() {
    guideAxis("StackedArea", (g) => <C.StackedArea series={[{ name: "s", data: [10, 20, 15] }]} {...g} />, { at: 1000, axis: "x" }, { at: 1000 });
    guideAxis("Candlestick", (g) => <C.Candlestick data={[{ open: 120, high: 140, low: 110, close: 130 }, { open: 130, high: 150, low: 120, close: 125 }]} {...g} />, { at: 0, axis: "x" }, { at: 0 });
    guideAxis("Dumbbell", (g) => <C.Dumbbell items={[{ label: "s", from: 10, to: 20 }]} {...g} />, { at: 1000, axis: "y" }, { at: 1000 });
  },
  "guides-sibling-charts"() {
    guideAxis("StackedBar", (g) => <C.StackedBar groups={["s"]} series={[{ name: "s", data: [20] }]} {...g} />, { at: 1000, axis: "x" }, { at: 1000 });
    guideAxis("GroupedBar", (g) => <C.GroupedBar groups={["s"]} series={[{ name: "s", data: [20] }]} {...g} />, { at: 1000, axis: "x" }, { at: 1000 });
    guideAxis("MirroredArea", (g) => <C.MirroredArea down={{ name: "d", data: [10, 20] }} up={{ name: "u", data: [5, 10] }} {...g} />, { at: 1000, axis: "x" }, { at: 1000 });
    guideAxis("RangeBar", (g) => <C.RangeBar items={[{ label: "s", from: 10, to: 20 }]} {...g} />, { at: 1000, axis: "y" }, { at: 1000 });
  },
  "stacked-bar-share-axis"() {
    const chart = (props: any) => draw(<C.StackedBar normalize groups={["A", "B"]} series={[{ name: "s", data: [40, 10] }, { name: "t", data: [40, 30] }]} {...props} />);
    const ticks = shareTicks(chart({ yTicks: 4 }));
    const whole = ticks.some((t) => t.value === 100) ? 100 : 1;
    const top = ticks.find((t) => t.value === whole);
    ok(top && Math.abs(top.up - 1) < 0.02, `no tick for the whole at the bars' top: ${JSON.stringify(ticks)}`);
    for (const t of ticks) ok(Math.abs(t.value / whole - t.up) < 0.03, `the tick ${t.value} is at ${t.up.toFixed(2)} of the bars' height`);
    const guide = [50, 0.5].map((v) => { const host = chart({ guides: [{ at: v, label: "half" }] }); const line = host.querySelector('[data-part="guide"] line'); return line ? share(host, at(line).y) : null; });
    ok(guide.some((g) => g !== null && Math.abs(g - 0.5) < 0.02), `a guide at half is at ${guide.map((g) => g?.toFixed(2) ?? "no height")} of the bars' height`);
  },
  "stacked-bar-percent-unit"() {
    const host = draw(<Chart spec={{ type: "stacked-bar", normalize: true, unit: "percent", groups: ["A"], series: [{ name: "s", data: [40] }], yTicks: 4 } as any} />);
    const top = shareTicks(host).find((t) => Math.abs(t.up - 1) < 0.02);
    ok(top?.label === "100%", `the tick at the bars' top reads ${top?.label ?? "nothing"}`);
  },
  "heatmap-negative"() {
    const host = draw(<C.Heatmap mark="calendar" matrix={{ rows: ["r"], cols: ["a", "b", "c", "d"], values: [[-2, -8, 8, 0]] }} />);
    const look = [0, 1, 2, 3].map((i) => { const el = own(host, i, "rect, path")[0]; if (!el) return "nothing"; const s = getComputedStyle(el); return [s.fill, s.opacity, s.fillOpacity].join(" "); });
    ok(look[0] !== look[1], `losses of 2 and 8 look the same (${look[0]})`);
    ok(look[1] !== look[2], "a loss of 8 looks like a gain of 8");
  },
  "format-compact-signs"() {
    for (const v of [123456, 100, 100.4, 999.6, 250.5e6, 340e9 + 5e8, 99.94, 1234, 5])
      ok(C.formatCompact(-v) === `-${C.formatCompact(v)}`, `${C.formatCompact(v)} but ${C.formatCompact(-v)}`);
    ok(C.formatCompact(123456) === "123k" && C.formatCompact(1234) === "1.2k", "positive values changed");
  },
  "world-max-zero"() {
    const opacity = (props: any) => { const host = draw(<WorldMap values={{ FR: 0 }} {...props} />); const s = getComputedStyle(host.querySelector('[data-series="FR"]')!); return Number(s.fillOpacity) * Number(s.opacity); };
    near(opacity({ max: 0 }), opacity({}), 0.03, "a zero with max={0} is not tinted like a zero without it");
  },
  "win-loss-zero"() {
    const host = draw(<C.WinLoss data={[1, 0, -1]} />);
    const [win, zero, loss] = [0, 1, 2].map((i) => own(host, i, "rect, path, circle")[0]);
    ok(win && loss, "wins and losses are gone");
    ok(!zero || (fillOf(zero) !== fillOf(win) && fillOf(zero) !== fillOf(loss)), "a zero has the colour of a win or a loss");
  },
  "split-bar-zero"() {
    const host = draw(<C.SplitBar items={[{ label: "bulk", value: 6 }, { label: "none", value: 0 }, { label: "rest", value: 4 }]} width={600} />);
    for (const el of filled(host, 'rect[data-series="none"], path[data-series="none"]')) ok(at(el).w * at(el).h === 0, `the zero item is ${n1(at(el).w)} px wide in 600`);
    ok(filled(host, 'rect[data-series="rest"]').some((el) => at(el).w > 200), "the other items are gone");
  },
  "waffle-rounding"() {
    const counts = (values: number[]) => { const host = draw(<C.Waffle legend={false} items={items(...values)} />); return values.map((_, i) => filled(host, `rect[data-series="item${i}"]`).length); };
    const shares = [0.1, ...Array(9).fill(10.6), 4.5], got = counts(shares);
    ok(got.reduce((a, b) => a + b, 0) === 100, `the shares fill ${got} cells`);
    shares.forEach((v, i) => ok(Math.abs(got[i]! - v) <= 1, `a share of ${v} gets ${got[i]} cells`));
    const plain = counts([20, 30, 50]);
    ok(String(plain) === "20,30,50", `whole shares give ${plain}`);
  },
  "strip-plot-empty"() {
    const host = draw(<C.StripPlot rows={[{ label: "none", values: [] }, { label: "some", values: [2, 4] }]} />);
    const marker = (label: string) => { const y = at(textOf(host, label)!).y; return painted(host, "line, path").map(at).filter((b) => b.w < 2 && b.h > 6 && b.t < y && b.b > y).length; };
    ok(marker("some") === 1, "the filled row lost its mean marker");
    ok(marker("none") === 0, "the empty row shows a mean marker");
  },
  async "hover-horizon"() {
    const datums: any[] = [];
    const host = draw(<Root onMarkHover={(d: any) => datums.push(d && { index: d.index, series: d.series })}><C.Horizon series={[{ name: "north", data: [2, 4, 6, 8, 5] }, { name: "south", data: [5, 3, 4, 2, 6] }]} /></Root>);
    for (const name of ["north", "south"]) {
      const b = at(bandOf(host, name)[0]!);
      for (const i of [3, 4]) {
        const got = await hover(datums, b.l + (b.w * i) / 4 - (i === 4 ? 4 : 0), b.b - 2);
        ok(got?.index === i, `over sample ${i} of ${name} it reports the index ${got?.index}`);
        ok(got.series === name, `over ${name} it reports the series ${got.series}`);
      }
    }
  },
  async "hover-streamgraph"() {
    const datums: any[] = [];
    const host = draw(<Root onMarkHover={(d: any) => datums.push(d && { index: d.index, series: d.series })}><C.Streamgraph series={[{ name: "alpha", data: [2, 4, 6, 8, 5] }, { name: "beta", data: [5, 3, 4, 2, 6] }]} /></Root>);
    for (const name of ["alpha", "beta"]) for (const i of [1, 3]) {
      const [x, y] = inBand(host, name, i / 4);
      const got = await hover(datums, x, y);
      ok(got?.index === i, `over sample ${i} of ${name} it reports the index ${got?.index}`);
      ok(got.series === name, `over ${name} it reports the series ${got.series}`);
    }
  },
  async "hover-histogram"() {
    const datums: any[] = [];
    const wrap = (props: any) => draw(<Root onMarkHover={(d: any) => datums.push(d && { index: d.index })}><C.Histogram bins={[2, 4, 6, 8, 5]} {...props} /></Root>);
    const bins = at(own(wrap({}), 3, "rect")[0]!);
    document.body.replaceChildren();
    const smooth = wrap({ smooth: true }), fill = at(filled(smooth, "path")[0]!);
    const over = await hover(datums, bins.x, fill.b - 4);
    ok(over?.index === 3, `over the smooth curve's fill at bin 3 it reports the index ${over?.index}`);
    document.body.replaceChildren();
    const compared = wrap({ compare: [3, 5, 4, 7, 2] }), line = painted(compared, "path").find((p) => alphaOf(fillOf(p)) === 0)!;
    const y = polyline(line, 2000).filter((p) => Math.abs(p.x - bins.x) < 2)[0]!.y;
    for (const dy of [0, -0.4, 0.4]) {
      const got = await hover(datums, bins.x, y + dy);
      ok(got?.index === 3, `over the comparison line at bin 3 it reports the index ${got?.index}`);
    }
  },
  async "hover-highlight"() {
    const state = (host: Element, name: string) => bandOf(host, name).map((p) => (p.closest("[data-dg-muted]") ? "muted" : p.closest("[data-dg-active]") ? "active" : "plain"));
    const stream = draw(<Root highlightOnHover><C.Streamgraph series={[{ name: "alpha", data: [2, 4, 6, 8, 5] }, { name: "beta", data: [5, 3, 4, 2, 6] }]} /></Root>);
    await hover([], ...inBand(stream, "beta", 0.75));
    ok(state(stream, "beta").every((s) => s !== "muted") && state(stream, "alpha").every((s) => s === "muted"), `hovering a Streamgraph band leaves it ${state(stream, "beta")} and the other ${state(stream, "alpha")}`);
    document.body.replaceChildren();
    const smooth = draw(<Root highlightOnHover><C.Histogram smooth bins={[2, 4, 6, 8, 5]} /></Root>), b = at(filled(smooth, "path")[0]!);
    await hover([], b.x, b.b - 4);
    ok(painted(smooth, "path").every((p) => !p.closest("[data-dg-muted]")), "hovering the smooth Histogram mutes the curve under the pointer");
  },
  async "highlight-new-marks"() {
    const chart = (series: any) => <Root highlight={{ series: "north" }}><C.Line series={series} /></Root>;
    const host = draw(chart([{ name: "north", data: [1, 2] }, { name: "south", data: [2, 1] }]));
    host.show(chart([{ name: "north", data: [1, 2, 3] }, { name: "south", data: [2, 1, 1] }, { name: "east", data: [3, 2, 2] }]));
    await sleep(50);
    stamped(host);
  },
  async "highlight-own-state"() {
    let grow = () => {};
    function Live() {
      const [more, set] = useState(false);
      grow = () => set(true);
      return <C.Line series={more ? [{ name: "north", data: [1, 2, 3] }, { name: "south", data: [2, 1, 1] }, { name: "east", data: [3, 2, 2] }] : [{ name: "north", data: [1, 2] }, { name: "south", data: [2, 1] }]} />;
    }
    const host = draw(<Root highlight={{ series: "north" }}><Live /></Root>);
    flushSync(grow);
    await sleep(50);
    stamped(host);
  },
  async "highlight-idle-hover"() {
    const host = draw(<Root highlight={{ series: "north" }}><C.Line series={[{ name: "north", data: [1, 2, 3, 4] }, { name: "south", data: [4, 3, 2, 1] }]} /></Root>);
    await sleep(100);
    let scans = 0;
    const marks = all(host, '[data-part="mark"]').length;
    for (const proto of [Element.prototype, Document.prototype]) {
      const real = proto.querySelectorAll;
      proto.querySelectorAll = function (this: any, s: string) { const found = real.call(this, s); if (found.length >= marks) scans++; return found; } as any;
    }
    const s = drop(host);
    for (let i = 0; i < 12; i++) await mouse("move", s.l + 60 + i * 40, s.t + 150 + (i % 3) * 20);
    await sleep(50);
    ok(scans === 0, `12 pointer moves scan every mark ${scans} times`);
  },
  async "zoom-handlers"() {
    const changes: any[] = [], calls: string[] = [];
    const host = draw(<Zoom defaultTransform={{ k: 2, x: -200, y: -100 }} onChange={(t: any) => changes.push(t)} onPointerMove={() => calls.push("move")} onPointerUp={() => calls.push("up")} onPointerCancel={() => calls.push("cancel")}><C.Area data={[12, 18, 15]} /></Zoom>);
    const b = host.firstElementChild!.getBoundingClientRect(), x = b.left + 300, y = b.top + 150;
    await mouse("move", x, y); await mouse("down"); await mouse("move", x + 20, y + 5); await mouse("move", x + 40, y + 10);
    ok(changes.length && Math.abs(changes.at(-1).x + 160) < 1 && Math.abs(changes.at(-1).y + 90) < 1, `a drag with the app's own pointer handlers pans to ${JSON.stringify(changes.at(-1))}`);
    await mouse("up");
    changes.length = 0;
    await mouse("move", x + 80, y + 20);
    ok(!changes.length, "the drag goes on after the button is released");
    ok(calls.includes("move") && calls.includes("up"), `the app's own handlers got ${[...new Set(calls)]}`);
  },
  async "zoom-measures-chart"() {
    let view: any;
    const host = draw(<Zoom>{(v: any) => { view = v; return <C.Area data={[12, 18, 15]} view={v} />; }}</Zoom>, 1200);
    await wheelKeepsPoint(svgOf(host), () => view, 0.7);
  },
  async "zoom-late-chart"() {
    let view: any;
    const zoom = (chart: (v: any) => ReactNode) => <Zoom>{(v: any) => { view = v; return chart(v); }}</Zoom>;
    const host = draw(zoom(() => <span>Loading</span>), 1200);
    await sleep(100);
    host.show(zoom((v) => <C.Area key="a" data={[12, 18, 15]} view={v} />));
    await sleep(100);
    host.show(zoom((v) => <C.Area key="b" width={400} data={[12, 18, 15]} view={v} />));
    await wheelKeepsPoint(svgOf(host), () => view, 0.6);
  },
  "series-color-node"() {
    const host = draw(<C.Network graph={{ nodes: [{ id: "a", label: "a" }, { id: "b", label: "b" }], links: [] }} />);
    seriesColor(host, "a"); seriesColor(host, "b");
  },
  "series-color-linked-node"() {
    const host = draw(<C.Network graph={{ nodes: [{ id: "a", label: "a" }, { id: "b", label: "b" }, { id: "c", label: "c" }], links: [{ source: "a", target: "b" }, { source: "a", target: "c" }] }} />);
    seriesColor(host, "a"); seriesColor(host, "b");
  },
  "beeswarm-dense"() {
    const host = draw(<C.Beeswarm values={Array(78).fill(5)} />), dots = filled(host, "circle");
    ok(dots.length === 78, `${dots.length} of 78 dots`);
    for (const d of dots) inside(d, host, "a dot of the tie group");
    ok(new Set(dots.map((d) => `${n1(at(d).x)},${n1(at(d).y)}`)).size === 78, "dots of the tie group lie exactly on each other");
  },
  "pictogram-dense"() {
    const host = draw(<C.Pictogram width={320} items={[{ label: "A", value: 100 }]} unit={1} />);
    const cells = filled(host, "rect, path, circle, use");
    ok(cells.length > 0, "no cells are drawn");
    for (const c of cells) { inside(c, host, "a cell"); ok(at(c).w > 0.5, "cells have no width"); }
    ok(new Set(cells.map((c) => `${n1(at(c).x)},${n1(at(c).y)}`)).size === cells.length, "cells lie on each other");
  },
  "strip-plot-duplicates"() {
    const host = draw(<C.StripPlot rows={[{ label: "same", values: [...Array(12).fill(5), 1, 9] }]} />);
    const dots = filled(host, "circle").map(at).filter((b) => b.w > 1);
    ok(dots.length === 14, `${dots.length} of 14 dots`);
    for (const [i, a] of dots.entries()) for (const b of dots.slice(i + 1)) ok(Math.hypot(a.x - b.x, a.y - b.y) >= 1, `two equal values are drawn ${Math.hypot(a.x - b.x, a.y - b.y).toFixed(2)} px apart`);
  },
  "diverging-bar-labels"() {
    for (const props of [{}, { width: 320 }]) {
      const host = draw(<C.DivergingBar items={[{ label: "Sales", value: -100 }, { label: "Marketing", value: -90 }, { label: "Support", value: 60 }]} {...props} />);
      apart(host);
      ok(textOf(host, /100/) && textOf(host, "Sales"), "the row label or its value is gone");
    }
  },
  "slope-long-label"() {
    const dots = slope();
    for (const d of dots.els) inside(d, dots.host, "an endpoint");
    ok(dots.run > 0, "the end lies left of the start");
  },
  "slope-usable"() {
    const { run } = slope();
    ok(run >= 64, `a long label leaves the slope ${n1(run)} of 320 px`);
  },
  "histogram-curve"() {
    const bins = [1, 10, 1, 1];
    const bar = at(own(draw(<C.Histogram bins={bins} width={640} height={300} />), 1, "rect").sort((a, b) => at(a).w - at(b).w)[0]!).x;
    const curve = polyline(painted(draw(<C.Histogram smooth bins={bins} width={640} height={300} />), "path").find((p) => alphaOf(fillOf(p)) === 0)!, 1500);
    near(curve.reduce((a, b) => (b.y < a.y ? b : a)).x, bar, 6, "the curve's peak and the middle of its bin");
  },
  "stacked-area-labels"() {
    const host = draw(<C.StackedArea series={[{ name: "s", data: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] }]} labels={["Jan", "Jun", "Dec"]} />);
    const area = at(filled(host, 'path[data-part="mark"]')[0]!);
    ["Jan", "Jun", "Dec"].forEach((label, i) => near(at(textOf(host, label)!).x, area.l + (area.w * i) / 2, area.w * 0.06, `${label} and its place on the axis`));
  },
  "heatmap-row-keys"() {
    const errors: string[] = [];
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
    const rows = ["Mon", "", "Wed", "", "Fri", "", ""];
    for (const mark of ["cell", "dot"]) {
      draw(<StrictMode><C.Heatmap mark={mark} matrix={{ rows, cols: ["a", "b"], values: rows.map((_, r) => [r, r + 1]) }} /></StrictMode>);
      ok(!errors.some((e) => /same key|unique "key"/.test(e)), `blank row labels give React duplicate keys with mark="${mark}"`);
    }
  },
  "icicle-linear"() {
    const time = (branches: number) => { const root = tree(branches, 40); return Math.min(...[0, 1, 2].map(() => { const t = performance.now(); renderToStaticMarkup(<C.Icicle root={root} depth={3} />); return performance.now() - t; })); };
    time(20);
    const small = time(75), large = time(600);
    ok(large / small < 20, `8 times the slices take ${(large / small).toFixed(1)} times as long (${n1(large)} ms)`);
    const host = draw(<C.Icicle root={tree(3, 2)} depth={3} />), color = (label: string) => fillOf(filled(host, `[data-series="${label}"] rect, rect[data-series="${label}"]`)[0]!);
    ok(color("b1l0") === color("b1") && color("b1l1") === color("b1") && color("b0") !== color("b1") && color("b2l0") !== color("b1"), "slices lost the colour of their branch");
  },
  "dot-map-bounded"() {
    const dots = (counts: number[]) => draw(<C.DotMap counts={counts} tiles={TWO} />).querySelectorAll("circle").length;
    const some = dots([300_000, 150_000]);
    ok(some > 0 && some <= 10_000, `450,000 units draw ${some} circles`);
    ok(dots([3e9, 1.5e9]) <= 10_000, "the number of circles grows with the total");
    const few = draw(<C.DotMap counts={[2, 3]} tiles={TWO} />);
    ok(String(dotsPerTile(few)) === "2,3", `counts of 2 and 3 draw ${dotsPerTile(few)} dots`);
  },
  "dot-map-scale"() {
    const host = draw(<C.DotMap counts={[300_000, 150_000]} tiles={TWO} />), [a, b] = dotsPerTile(host);
    ok(a! + b! <= 10_000 && b! > 0 && Math.abs(a! / b! - 2) < 0.15, `counts of 300,000 and 150,000 draw ${a} and ${b} dots`);
    const said = (svgOf(host).textContent ?? "").replace(/[,\s](?=\d{3})/g, ""), unit = 300_000 / a!;
    const numbers = [...said.matchAll(/([\d.]+)\s*([kmb]?)/gi)].map((m) => Number(m[1]) * ({ k: 1e3, m: 1e6, b: 1e9 }[m[2]!.toLowerCase()] ?? 1));
    ok(numbers.some((v) => Math.abs(v / unit - 1) < 0.1), `the chart does not say that a dot stands for about ${Math.round(unit)}: "${said}"`);
  },
  "custom-tiles-fit"() {
    const charts: Record<string, ReactElement> = {
      Choropleth: <C.Choropleth values={[1, 2]} tiles={FAR} />, DotMap: <C.DotMap counts={[1, 1]} tiles={FAR} />,
      SymbolMap: <C.SymbolMap marks={[{ col: 1, row: 1, value: 1 }]} tiles={FAR} />,
      FlowMap: <C.FlowMap origin={{ col: 0, row: 0 }} routes={[{ col: 1, row: 1, value: 1 }]} tiles={FAR} />,
    };
    for (const [name, chart] of Object.entries(charts)) {
      const host = draw(chart);
      const shapes = painted(host).filter((el) => !el.closest('[data-part="legend"]'));
      ok(shapes.length >= 2, `${name} draws nothing`);
      for (const el of shapes) inside(el, host, `${name}'s ${el.tagName}`);
      ok(Math.max(...shapes.map((el) => at(el).r)) - Math.min(...shapes.map((el) => at(el).l)) > 100, `${name} squeezes the tiles together`);
    }
  },
  "tile-presets"() {
    for (const [name, chart] of Object.entries(PRESETS)) same(name, chart);
  },
  "ordinary-charts"() {
    for (const [name, chart] of Object.entries(ORDINARY)) same(name, chart);
  },
  "pictogram-spec-unit"() {
    const list = [{ label: "A", value: 20 }, { label: "B", value: 10 }];
    const spec = draw(<Chart spec={validateSpec({ type: "pictogram", items: list, unit: 10 })} />), direct = draw(<C.Pictogram items={list} unit={10} />);
    ok(filled(spec, "rect").length > 0 && filled(spec, "rect").length === filled(direct, "rect").length, `the spec draws ${filled(spec, "rect").length} cells, the component ${filled(direct, "rect").length}`);
    ok(renderToStaticMarkup(<Chart spec={{ type: "line", data: [10, 42.5], unit: "percent" } as any} />).includes("42.5%"), "a line's percent unit no longer formats its numbers");
  },
  "quadrant-point-labels"() {
    const host = draw(<C.Quadrant points={[{ x: 0, y: 0 }, { x: 5, y: 5, label: "Alpha" }, { x: 10, y: 10, label: "Omega" }]} xLabel="x" yLabel="y" />);
    for (const [i, label] of [[1, "Alpha"], [2, "Omega"]] as const) {
      const text = textOf(host, label);
      ok(text, `the label ${label} is not drawn`);
      inside(text, host, `the label ${label}`);
      const t = at(text), dot = at(own(host, i, "circle")[0]!);
      const gap = Math.hypot(Math.max(0, t.l - dot.r, dot.l - t.r), Math.max(0, t.t - dot.b, dot.t - t.b));
      ok(gap < 16, `the label ${label} is ${n1(gap)} px from its point`);
    }
  },
  "network-accent"() { accentedCentre([{ source: "second", target: "first" }]); },
  "network-accent-no-links"() { accentedCentre([]); },
  "difference-area-legend"() {
    const chart = (props: any) => draw(<C.DifferenceArea actual={{ name: "act", data: [1, 5] }} reference={{ name: "ref", data: [4, 2] }} {...props} />);
    ok(chart({}).querySelector('[data-part="legend"]'), "the legend is gone by default");
    ok(!chart({ legend: false }).querySelector('[data-part="legend"]'), "legend={false} still draws the legend");
  },
  "difference-area-crossing"() {
    crossing([0, 10], [10, 0], 3);
    crossing([10, 0], [0, 10], 3);
  },
  "polar-area-proportional"() {
    const host = draw(<C.PolarArea items={items(1, 4, 2)} />);
    const area = [0, 1, 2].map((i) => {
      const p = polyline(filled(host, 'path[data-part="mark"], [data-part="mark"] path')[i]!, 3000);
      return Math.abs(p.reduce((s, a, k) => { const b = p[(k + 1) % p.length]!; return s + a.x * b.y - b.x * a.y; }, 0) / 2);
    });
    near(area[1]! / area[0]!, 4, 0.35, "sectors of 4 and 1 have the areas' ratio");
    near(area[1]! / area[2]!, 2, 0.15, "sectors of 4 and 2 have the areas' ratio");
  },
  "somaliland-code"() {
    const host = draw(<WorldMap values={{ XK: 1 }} />), lit = all(host, "path").filter((p) => Number(p.getAttribute("fill-opacity")) > 0.5);
    ok(all(host, '[data-series="XK"]').length === 1 && lit.length === 1, `${lit.length} regions are coloured for XK`);
    const s = at(svgOf(host)), x = (at(lit[0]!).x - s.l) / s.w;
    ok(x < 0.58, "XK no longer means Kosovo");
    ok(all(host, "path").some((p) => p.getAttribute("d")!.includes("M127.2 57.3")), "Somaliland is no longer on the map");
  },
};

/** The radii and strokes of a small dial: drawn, and inside the chart. */
function dial(host: Element, selector: string) {
  const s = at(svgOf(host));
  const arcs = all(host, selector).filter((el) => el.closest('[data-part="mark"], [data-part="grid"]') && el.getAttribute("fill") === "none");
  ok(arcs.length >= 2, "the dial is gone");
  for (const el of arcs) {
    const stroke = Number(el.getAttribute("stroke-width") ?? getComputedStyle(el).strokeWidth.replace("px", "")), b = at(el);
    const radii = el.tagName === "circle" ? [Number(el.getAttribute("r"))] : [...el.getAttribute("d")!.matchAll(/A\s*(-?[\d.]+)[ ,]+(-?[\d.]+)/g)].flatMap((m) => [Number(m[1]), Number(m[2])]);
    ok(stroke > 0 && radii.every((r) => r > 0), `the radius is ${radii} and the stroke ${stroke}`);
    ok(b.l - stroke / 2 >= s.l - 1 && b.r + stroke / 2 <= s.r + 1 && b.t - stroke / 2 >= s.t - 1 && b.b + stroke / 2 <= s.b + 1, "the dial runs out of the chart");
  }
  ok(at(arcs[0]!).w >= 10, `the dial is ${n1(at(arcs[0]!).w)} px wide`);
}
/** The box of a rotated shape, from its outline. */
function extentOf(el: Element) {
  const p = polyline(el, 400);
  return box(Math.min(...p.map((q) => q.x)), Math.min(...p.map((q) => q.y)), Math.max(...p.map((q) => q.x)), Math.max(...p.map((q) => q.y)));
}
/** A bar of 10 and one of -5: both visible, on two sides of one zero line. */
function bars(host: Element, bar: (host: Element, i: number) => Element | undefined) {
  const gain = bar(host, 0), loss = bar(host, 1);
  ok(gain && loss, "a bar is missing");
  inside(loss, host, "the negative bar");
  const a = at(gain), b = at(loss);
  ok(b.h > 5, "the negative bar has no height");
  near(b.t, a.b, 1.5, "the two bars do not meet at zero");
  near(a.h / b.h, 2, 0.1, "the bars are not in proportion");
}
/** Another axis's guide leaves the marks where they are; the value axis's own guide still widens the domain. */
function guideAxis(name: string, chart: (g: any) => ReactElement, other: any, value: any) {
  const marks = (g: any) => { const host = draw(chart(g)); const s = at(svgOf(host)); return filled(host, "path, rect, circle").concat(painted(host, '[data-part="mark"] line')).filter((el) => el.closest('[data-part="mark"]')).map((el) => { const b = at(el); return box(b.l - s.l, b.t - s.t, b.r - s.l, b.b - s.t); }); };
  const plain = marks({}), moved = marks({ guides: [other] }), widened = marks({ guides: [value] });
  ok(plain.length && plain.length === moved.length && plain.every((b, i) => sameBox(b, moved[i]!)), `${name}: a guide on the ${other.axis} axis moves the marks`);
  ok(plain.some((b, i) => !sameBox(b, widened[i]!)), `${name}: a guide on the value axis no longer widens it`);
}
/** How far up the bars a height is: 0 at their foot, 1 at their top. */
function share(host: Element, y: number) {
  const b = filled(host, "rect").filter((r) => r.closest('[data-part="mark"]') && r.hasAttribute("data-series")).map(at).filter((r) => r.h > 0);
  const top = Math.min(...b.map((r) => r.t)), foot = Math.max(...b.map((r) => r.b));
  return (foot - y) / (foot - top);
}
const shareTicks = (host: Element) =>
  all(host, 'g[data-part="grid"]').filter((g) => g.querySelector("text") && g.querySelector("line")).map((g) => {
    const label = g.querySelector("text")!.textContent!;
    return { label, value: Number.parseFloat(label), up: share(host, at(g.querySelector("line")!).y) };
  });
/** A point inside a band at a share of its width. */
/** The visible paths of one band; the series name may sit on the path or on a group around it. */
const bandOf = (host: Element, name: string) => painted(host, `path[data-series="${name}"], [data-series="${name}"] path`);
function inBand(host: Element, name: string, along: number): [number, number] {
  const band = bandOf(host, name)[0]!, b = at(band), x = b.l + b.w * along;
  const ys = Array.from({ length: 200 }, (_, i) => b.t + (b.h * i) / 200).filter((y) => contains(band, x, y));
  ok(ys.length, `no ${name} band at ${along}`);
  return [x, ys[Math.floor(ys.length / 2)]!];
}
/** Every mark of north is active and every other one muted. */
function stamped(host: Element) {
  ok(all(host, '[data-part="mark"][data-series="north"][data-i="2"]').length && all(host, '[data-part="mark"][data-series="east"]').length, "the new marks are not drawn");
  for (const el of all(host, '[data-part="mark"][data-series]')) {
    const north = el.getAttribute("data-series") === "north";
    ok(el.hasAttribute("data-dg-active") === north && el.hasAttribute("data-dg-muted") === !north, `a mark of ${el.getAttribute("data-series")} at ${el.getAttribute("data-i")} is ${el.hasAttribute("data-dg-active") ? "active" : el.hasAttribute("data-dg-muted") ? "muted" : "unstamped"}`);
  }
}
const nodes = (host: Element) => {
  const s = at(svgOf(host));
  const list = all(host, 'g[data-part="mark"][data-series]').map((g) => { const c = filled(g, "circle")[0]!; return { id: g.getAttribute("data-series"), fill: fillOf(c), off: Math.hypot(at(c).x - s.x, at(c).y - s.y) }; }).sort((a, b) => a.off - b.off);
  ok(list.length > 1 && list[0]!.off < 12 && list[1]!.off > 40, "no node sits in the middle");
  return { center: list[0]!, rest: list.slice(1) };
};
function seriesColor(host: Element, id: string) {
  const drawn = fillOf(filled(host, `g[data-series="${id}"] circle`)[0]!), said = getSeriesColor(svgOf(host), id);
  const probe = document.createElement("i");
  probe.style.color = said ?? "";
  document.body.append(probe);
  ok(said && getComputedStyle(probe).color === drawn, `the node ${id} is drawn in ${drawn}, getSeriesColor says ${said}`);
}
function slope() {
  const host = draw(<C.Slope width={320} labels={["start", "end"]} items={[{ label: "A very long label ".repeat(12), from: 1, to: 2 }]} />);
  const els = filled(host, "circle"), line = host.querySelector('[data-part="mark"] line')!;
  ok(els.length === 2, "the endpoints are gone");
  return { host, els, run: Number(line.getAttribute("x2")) - Number(line.getAttribute("x1")) };
}
/** Between two crossing series, each side of the crossing has one band, and no band leaves the gap. */
function accentedCentre(links: { source: string; target: string }[]) {
  const accent = nodes(draw(<C.Network graph={{ nodes: [{ id: "a" }, { id: "b" }, { id: "c" }], links: [{ source: "a", target: "b" }, { source: "a", target: "c" }] }} />)).center.fill;
  const { center, rest } = nodes(draw(<C.Network graph={{ nodes: [{ id: "first" }, { id: "second" }], links }} />));
  ok(center.fill === accent && rest.every((r) => r.fill !== accent), `the centred node ${center.id} is ${center.fill === accent ? "not the only accented one" : "not accented"}`);
}
function crossing(a: number[], b: number[], slack: number) {
  const host = draw(<C.DifferenceArea actual={{ name: "act", data: a }} reference={{ name: "ref", data: b }} />);
  const [act, ref] = ["act", "ref"].map((n) => polyline(host.querySelector(`path[data-series="${n}"]`)!, 1500)) as [DOMPoint[], DOMPoint[]];
  const bands = filled(host, 'path[data-part="mark"]').filter((p) => p.getAttribute("d")), s = at(svgOf(host));
  const l = Math.min(act[0]!.x, ref[0]!.x), r = act.at(-1)!.x, colors: Record<string, Set<string>> = { ahead: new Set(), behind: new Set() };
  for (let i = 1; i < 20; i++) {
    const x = l + ((r - l) * i) / 20, ya = yAt(act, x), yb = yAt(ref, x), top = Math.min(ya, yb), foot = Math.max(ya, yb);
    for (let y = s.t; y < s.b; y += 2) {
      const over = bands.filter((p) => contains(p, x, y));
      if (y < top - slack || y > foot + slack) ok(!over.length, `at ${Math.round((i / 20) * 100)}% the fill runs ${n1(y < top ? top - y : y - foot)} px out of the gap`);
      else if (y > top + slack && y < foot - slack) { ok(over.length === 1, `at ${Math.round((i / 20) * 100)}% the gap has ${over.length} fills`); colors[ya < yb ? "ahead" : "behind"]!.add(fillOf(over[0]!)); }
    }
  }
  ok(colors.ahead!.size === 1 && colors.behind!.size === 1 && [...colors.ahead!][0] !== [...colors.behind!][0], "the two sides of the crossing are not told apart");
}

const FLOW = { origin: { col: 4, row: 1 }, routes: [{ col: 7, row: 3, value: 1 }] };
const PRESETS: Record<string, ReactElement> = {
  "Choropleth": <C.Choropleth values={[1, 2]} />, "Choropleth with HEX_TILES": <C.Choropleth values={[1, 2]} tiles={C.HEX_TILES} />,
  "DotMap": <C.DotMap counts={[1, 2]} />, "SymbolMap": <C.SymbolMap marks={[{ col: 4, row: 1, value: 1 }]} />,
  "SymbolMap at 120 px": <C.SymbolMap width={120} marks={[{ col: 4, row: 0, value: 1 }]} />, "FlowMap": <C.FlowMap {...FLOW} />,
};
const ORDINARY: Record<string, ReactElement> = {
  "Gauge at 200 px": <C.Gauge value={0.68} width={200} label="rpm" />, "Gauge": <C.Gauge value={0.68} label="rpm" />,
  "ProgressRing": <C.ProgressRing value={0.82} label="ship" />,
  "Venn with short labels": <C.Venn a={{ label: "Desktop users", value: 1 }} b={{ label: "Mobile users", value: 2 }} overlap={1} />,
  "Waterfall with a drop above zero": <C.Waterfall steps={[{ label: "revenue", value: 100, total: true }, { label: "costs", value: -40 }, { label: "net", value: 60, total: true }]} />,
  "Column": <C.Column values items={items(4, 8, 6)} />, "Area": <C.Area data={[4, 8, 6]} />, "GroupedBar": <C.GroupedBar groups={["a", "b"]} series={[{ name: "s", data: [4, 8] }, { name: "t", data: [3, 5] }]} />,
  "Slope with short labels": <C.Slope width={320} items={[{ label: "ok", from: 1, to: 2 }]} />,
  "Pictogram in one row": <C.Pictogram width={320} items={[{ label: "A", value: 3 }]} unit={1} />,
  "StackedBar": <C.StackedBar groups={["a", "b"]} series={[{ name: "s", data: [4, 8] }, { name: "t", data: [3, 5] }]} yTicks={3} />,
};
/** Where a chart draws its visible shapes and what its texts say, as drive.mjs --pin recorded it on the base. */
export function layout(chart: ReactElement) {
  const host = draw(chart), s = at(svgOf(host));
  const shapes = painted(host).map((el) => { const b = at(el); return [b.l - s.l, b.t - s.t, b.r - s.l, b.b - s.t].map(n1); });
  return { shapes, texts: texts(host).map((t) => [t.textContent, getComputedStyle(t).fontSize, n1(at(t).x - s.l), n1(at(t).y - s.t)]) };
}
/** Venn's labels may move, since centring each in its own region is one way to keep long ones apart. StackedBar's segments may give up the 2 px gaps between them, which lift the stacks above their ticks. A symbol that is larger than a 120 px map's plot may shrink around its place. */
function same(name: string, chart: ReactElement) {
  const slack = name === "StackedBar" ? 3 : 1.5, moves = name.startsWith("Venn");
  const was = (PINNED as any)[name], is = layout(chart);
  for (const [i, [text, size, x, y]] of was.texts.entries()) {
    const t = is.texts[i];
    ok(t && t[0] === text && t[1] === size && (moves || (Math.abs((t[2] as number) - x) < slack && Math.abs((t[3] as number) - y) < slack)), `${name}: the text "${text}" of ${size} at ${x}, ${y} is now ${JSON.stringify(t)}`);
  }
  const middle = ([l, t, r, b]: number[]) => [(l! + r!) / 2, (t! + b!) / 2];
  for (const b of was.shapes) {
    const of = name === "SymbolMap at 120 px" && b[2] - b[0] > 10 ? middle : (box: number[]) => box;
    ok(is.shapes.some((c) => of(c).every((v, k) => Math.abs(v - of(b)[k]!) < slack)), `${name}: the shape at ${b} has moved`);
  }
}
(window as any).__pin = () => Object.fromEntries(Object.entries({ ...PRESETS, ...ORDINARY }).map(([name, chart]) => [name, layout(chart)]));
(window as any).__check = async (id: string) => {
  try { await CHECKS[id]!(); return null; } catch (e) { return e instanceof Error ? e.message : String(e); }
};
(window as any).__ids = Object.keys(CHECKS);
