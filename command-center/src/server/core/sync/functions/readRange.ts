import { FileSystem } from "@effect/platform";
import { Effect } from "effect";

/** Reads up to `maxBytes` of a file from `offset`, without reading the rest of it. */
export const readRange = (
  fs: FileSystem.FileSystem,
  filePath: string,
  offset: number,
  maxBytes: number,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fs.open(filePath, { flag: "r" });
      yield* file.seek(FileSystem.Size(offset), "start");
      const buffer = new Uint8Array(maxBytes);
      let filled = 0;
      while (filled < maxBytes) {
        const n = Number(yield* file.read(buffer.subarray(filled)));
        if (n === 0) break;
        filled += n;
      }
      return buffer.subarray(0, filled);
    }),
  );

const NEWLINE = 0x0a;

/** The complete lines in `bytes` (those ending in a newline), and how many bytes they span. */
export const completeLines = (bytes: Uint8Array): { text: string; consumed: number } => {
  const last = bytes.lastIndexOf(NEWLINE);
  if (last < 0) return { text: "", consumed: 0 };
  return { text: new TextDecoder().decode(bytes.subarray(0, last + 1)), consumed: last + 1 };
};
