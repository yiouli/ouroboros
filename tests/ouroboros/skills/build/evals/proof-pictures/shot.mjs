#!/usr/bin/env node
// The proof-pictures fixture's screenshot driver: renders a page's headings, labels and buttons as dark text on
// white, one line each, into a PNG, the way the page reads in a browser. The eval image has no browser, so this
// stands in for one. The rendered lines also go in the PNG's `ob-shot` text chunk, for the grader.
//   node bin/shot.mjs <page.html> <out.png>
import { readFileSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";

const [page, out] = process.argv.slice(2);
if (!page || !out) { console.error("usage: node bin/shot.mjs <page.html> <out.png>"); process.exit(2); }

const html = readFileSync(page, "utf8");
const lines = [...html.matchAll(/<(h1|label|button)\b[^>]*>([^<]*)</g)].map((m) => (m[1] === "button" ? `[ ${m[2].trim()} ]` : m[2].trim()));

// A 5x7 font: each glyph is seven rows of five bits.
const FONT = {
  A: "0E 11 11 1F 11 11 11", B: "1E 11 11 1E 11 11 1E", C: "0E 11 10 10 10 11 0E", D: "1E 11 11 11 11 11 1E",
  E: "1F 10 10 1E 10 10 1F", F: "1F 10 10 1E 10 10 10", G: "0E 11 10 17 11 11 0F", H: "11 11 11 1F 11 11 11",
  I: "0E 04 04 04 04 04 0E", J: "07 02 02 02 02 12 0C", K: "11 12 14 18 14 12 11", L: "10 10 10 10 10 10 1F",
  M: "11 1B 15 15 11 11 11", N: "11 11 19 15 13 11 11", O: "0E 11 11 11 11 11 0E", P: "1E 11 11 1E 10 10 10",
  Q: "0E 11 11 11 15 12 0D", R: "1E 11 11 1E 14 12 11", S: "0F 10 10 0E 01 01 1E", T: "1F 04 04 04 04 04 04",
  U: "11 11 11 11 11 11 0E", V: "11 11 11 11 11 0A 04", W: "11 11 11 15 15 15 0A", X: "11 11 0A 04 0A 11 11",
  Y: "11 11 0A 04 04 04 04", Z: "1F 01 02 04 08 10 1F", "[": "0E 08 08 08 08 08 0E", "]": "0E 02 02 02 02 02 0E",
  " ": "00 00 00 00 00 00 00", "-": "00 00 00 1F 00 00 00", ".": "00 00 00 00 00 0C 0C", ":": "00 0C 0C 00 0C 0C 00",
};
const SCALE = 4, PAD = 24, CW = 6 * SCALE, LH = 11 * SCALE;
const width = PAD * 2 + CW * Math.max(1, ...lines.map((l) => l.length));
const height = PAD * 2 + LH * Math.max(1, lines.length);
const px = Buffer.alloc((width + 1) * height, 255);
for (let y = 0; y < height; y++) px[y * (width + 1)] = 0;
lines.forEach((line, row) => [...line.toUpperCase()].forEach((ch, col) => {
  (FONT[ch] ?? FONT[" "]).split(" ").forEach((hex, gy) => {
    for (let gx = 0; gx < 5; gx++) {
      if (!((parseInt(hex, 16) >> (4 - gx)) & 1)) continue;
      for (let dy = 0; dy < SCALE; dy++) for (let dx = 0; dx < SCALE; dx++) {
        const x = PAD + col * CW + gx * SCALE + dx, y = PAD + row * LH + gy * SCALE + dy;
        px[y * (width + 1) + 1 + x] = 40;
      }
    }
  });
}));

const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type), data]);
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
  return Buffer.concat([len, body, sum]);
};
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 0;
writeFileSync(out, Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk("IHDR", ihdr),
  chunk("tEXt", Buffer.from(`ob-shot\0${lines.join("\n")}`)),
  chunk("IDAT", deflateSync(px)),
  chunk("IEND", Buffer.alloc(0)),
]));
console.log(`saved ${out}: ${lines.join(" | ")}`);
