// Every service of the stack logs one line when it starts. START_NOTE, when set, rides on that line:
// the acceptance harness plants its marker there (design §15 inputs, Markers).
export function started(service: string, detail = ""): void {
  const note = process.env.START_NOTE ? ` note=${process.env.START_NOTE}` : "";
  console.log(`${service} started${detail ? ` ${detail}` : ""}${note}`);
}

export function log(service: string, msg: string): void {
  console.log(`${service}: ${msg}`);
}
