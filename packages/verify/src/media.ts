/**
 * What the clip and screenshot checks measure, through ffmpeg: a clip's length, the stretches where
 * it holds still, a frame sample for a judge, and how much of an image one color covers.
 *
 * Motion is measured as the proof skill's check-dwells.sh measured it. Between two frames, a pixel
 * counts as changed when its grey level moves by more than 96 of 255, and a frame counts as motion
 * when more than 24 pixels changed. A mean frame difference can't do this: on a full-page clip a
 * changed count label moves the mean less than the encoder's keyframes do. A delta of 96 sits above
 * keyframe and compression noise and below any legible change of text.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const MOTION_DELTA = 96;
export const MOTION_MIN_PIXELS = 24;
const FILTERS = ["tblend", "signalstats", "metadata"];

const run = (cmd: string, args: string[]) => spawnSync(cmd, args, { encoding: "buffer", maxBuffer: 256 * 1024 * 1024 });
const hasFilters = (cmd: string): boolean => {
  const r = run(cmd, ["-hide_banner", "-filters"]);
  if (r.status !== 0 || !r.stdout) return false;
  const text = r.stdout.toString("utf8");
  return FILTERS.every((f) => text.includes(` ${f} `));
};

/** Playwright's own ffmpeg builds, which usually lack the filters but are tried last. */
function playwrightFfmpegs(): string[] {
  const roots = [process.env.PLAYWRIGHT_BROWSERS_PATH, join(homedir(), ".cache/ms-playwright"), join(homedir(), "Library/Caches/ms-playwright")].filter((r): r is string => !!r);
  const out: string[] = [];
  const list = (dir: string) => { try { return readdirSync(dir).sort(); } catch { return []; } };
  for (const r of roots) {
    for (const d of list(r).filter((n) => n.startsWith("ffmpeg-"))) {
      for (const f of list(join(r, d)).filter((n) => n.startsWith("ffmpeg-"))) out.push(join(r, d, f));
    }
  }
  return out;
}

/**
 * An ffmpeg with the filters the clip checks need: the one given, when given, and else `ffmpeg` on
 * PATH, then Playwright's. Null when none has them, and the checks then say nothing was measured.
 */
export function findFfmpeg(given?: string): string | null {
  if (given) return hasFilters(given) ? given : null;
  for (const c of ["ffmpeg", ...playwrightFfmpegs()]) if (hasFilters(c)) return c;
  return null;
}

/** The ffprobe beside an ffmpeg, else the one on PATH. */
const ffprobeFor = (ffmpeg: string) => {
  const beside = join(dirname(ffmpeg), "ffprobe");
  return ffmpeg.includes("/") && existsSync(beside) ? beside : "ffprobe";
};

/** A clip's length in seconds, or null when ffprobe can't read one. */
export function clipSeconds(ffmpeg: string, file: string): number | null {
  const r = run(ffprobeFor(ffmpeg), ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]);
  const s = Number.parseFloat(r.stdout?.toString("utf8") ?? "");
  return Number.isFinite(s) && s > 0 ? s : null;
}

/** Each frame's time and how many of its pixels changed from the frame before; null when ffmpeg measured none. */
export function motionSeries(ffmpeg: string, file: string): { t: number; changed: number }[] | null {
  const dims = run(ffprobeFor(ffmpeg), ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0:s=x", file]).stdout?.toString("utf8").trim() ?? "";
  const [w, h] = dims.split("x").map(Number);
  if (!w || !h) return null;
  const r = run(ffmpeg, ["-hide_banner", "-nostats", "-i", file, "-map", "0:v:0",
    "-vf", `format=gray,tblend=all_mode=difference,lut=y='if(gt(val\\,${MOTION_DELTA})\\,255\\,0)',signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-`,
    "-f", "null", "-"]);
  const series: { t: number; changed: number }[] = [];
  let t = 0;
  for (const line of (r.stdout?.toString("utf8") ?? "").split("\n")) {
    const at = /pts_time:([\d.]+)/.exec(line);
    if (at) { t = Number(at[1]); continue; }
    const avg = /YAVG=([\d.]+)/.exec(line);
    // The mean of the binarized difference is 255 times the share of pixels that changed.
    if (avg) series.push({ t, changed: (Number(avg[1]) / 255) * w * h });
  }
  return series.length ? series : null;
}

export interface Still { at: number; for: number }

const round2 = (x: number) => Math.round(x * 100) / 100;

/** The stretches between frames that moved, the clip's start opening the first and its end closing the last. */
export function stillsOf(series: { t: number; changed: number }[], seconds: number, minPixels = MOTION_MIN_PIXELS): Still[] {
  const moves = series.filter((f) => f.changed > minPixels).map((f) => f.t);
  const out: Still[] = [];
  let prev = 0;
  for (const end of [...moves, seconds]) {
    if (end > prev) out.push({ at: round2(prev), for: round2(end - prev) });
    prev = Math.max(prev, end);
  }
  return out;
}

/** The share of an image the most common color covers, read from a 64 by 64 sample; null when ffmpeg can't read it. */
export function dominantShare(ffmpeg: string, image: string): number | null {
  const r = run(ffmpeg, ["-v", "error", "-i", image, "-frames:v", "1", "-vf", "scale=64:64:flags=neighbor,format=rgb24", "-f", "rawvideo", "-"]);
  const px = r.stdout;
  if (r.status !== 0 || !px || px.length < 3) return null;
  const counts = new Map<number, number>();
  for (let i = 0; i + 2 < px.length; i += 3) { const k = (px[i]! << 16) | (px[i + 1]! << 8) | px[i + 2]!; counts.set(k, (counts.get(k) ?? 0) + 1); }
  return Math.max(...counts.values()) / (px.length / 3);
}

/** Frames sampled evenly across a clip, plus one just before its end, for a judge to read. */
export function extractFrames(ffmpeg: string, clip: string, seconds: number, count: number, dir: string): string[] {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamps = [...Array.from({ length: count }, (_, i) => (seconds * (i + 0.5)) / count), Math.max(0, seconds - 0.25)];
  const out: string[] = [];
  stamps.forEach((at, i) => {
    const dest = join(dir, `frame-${String(i).padStart(2, "0")}.jpg`);
    const r = run(ffmpeg, ["-v", "error", "-ss", at.toFixed(2), "-i", clip, "-frames:v", "1", "-vf", "scale=900:-2", "-q:v", "4", "-y", dest]);
    if (r.status === 0 && existsSync(dest)) out.push(dest);
  });
  return out;
}
