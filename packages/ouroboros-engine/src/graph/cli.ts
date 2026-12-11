/**
 * `ob-engine context <command>`: the project's context graph on this machine. `ob context` runs these with the same
 * arguments. Every command prints JSON or plain lines. Exit codes: 0 done; 1 a write was refused or nothing was
 * found; 2 the graph can't be reached or isn't set; 64 wrong usage.
 */
import { graphApply, graphBackup, graphRestore } from "./backup.ts";
import { graphBrowser, GraphError } from "./connect.ts";
import { graphExport, graphLoad } from "./load.ts";
import { graphCli, GRAPH_COMMANDS } from "./lookups.ts";
import { initOntology } from "./ontology.ts";
import { graphStatus } from "./status.ts";
import { storeRoot } from "./store.ts";
import { graphSync } from "./sync.ts";

export const CONTEXT_USAGE = `usage:
  ob-engine context init                                                         writes the default ontology to context/ontology.yaml in the
                                                                                 records, unless they already hold one
  ob-engine context browser                                                      where Neo4j Browser shows the graph, as {"url"}: the Browser page
                                                                                 with the graph's Bolt address filled in
  ob-engine context status                                                       whether the context graph answers, and how many nodes
                                                                                 and links of each kind it holds; exits 2 when it can't be reached
  ob-engine context sync                                                         writes the profile's units, the files git tracks, the design
                                                                                 docs, paths.json, verification.json and the work records into
                                                                                 the graph, and removes what an earlier sync wrote that is gone
  ob-engine context backup                                                       writes the graph's entities and links to context/graph/ in the
                                                                                 records, apart from what sync wrote, leaving the files as they were
                                                                                 when nothing changed
  ob-engine context restore [--replace]                                          writes that backup into an empty graph; --replace empties the
                                                                                 project's graph first
  ob-engine context restore --since <tree>                                       applies only the backup's lines that changed since that git tree,
                                                                                 keeping the rest of the graph
  ob-engine context load                                                         moves every area's requirement rows, decisions and quotes into
                                                                                 the graph with their links, checks the graph holds each one,
                                                                                 then removes their files; run sync first
  ob-engine context export --area <area>                                         the area's requirements from the graph, as an ouroboros/
                                                                                 requirements@1 inventory
  ob-engine context record [<file>]                                              writes the nodes and links of a JSON document, from the file
                                                                                 or standard input, to the graph; refuses the whole document
                                                                                 when a type, a pair or a quote is wrong
  ob-engine context get <id>                                                     one node of the graph, its text and every link it has
  ob-engine context search <text>                                                the nodes of the graph the text matches, best first
  ob-engine context context <text>                                               what the text matches, what it rests on and what rests on it
  ob-engine context ingest <session log> --lines <from>:<to> --session <id>      has a small model name the lasting context said in those lines
                                                                                 of a session's log, and records it with the files changed
                                                                                 resting on it, through inferred links
  ob-engine context impact --diff <base> | --file <path>                         from changed files up through the walked links to the
                                                                                 requirements, designs and decisions they serve, each with its
                                                                                 chain; chains through inferred links listed apart`;

/** `stdin` reads standard input, for `record` with no file. */
type Io = { out: (s: string) => void; err: (s: string) => void; stdin?: () => string };

export function contextCli(argv: string[], io: Io, cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env): number | Promise<number> {
  const [cmd, ...rest] = argv;
  const usage = (why?: string) => { io.err(why ? `${why}\n${CONTEXT_USAGE}` : CONTEXT_USAGE); return 64; };
  if (cmd === "browser") {
    if (rest.length) return usage("ob-engine context browser takes no arguments");
    try { io.out(JSON.stringify(graphBrowser(env))); return 0; } catch (e) { if (!(e instanceof GraphError)) throw e; io.err(e.message); return 2; }
  }
  if (cmd === "init") {
    if (rest.length) return usage("ob-engine context init takes no arguments");
    io.out(initOntology(env.OB_STORE_ROOT || storeRoot(cwd)));
    return 0;
  }
  if (cmd === "status") return rest.length ? usage("ob-engine context status takes no arguments") : graphStatus(io, env);
  if (cmd === "backup") return rest.length ? usage("ob-engine context backup takes no arguments") : graphBackup(io, cwd, env);
  if (cmd === "restore" && rest[0] === "--since") return rest.length === 2 ? graphApply(io, cwd, env, rest[1]!) : usage("ob-engine context restore --since takes one git tree");
  if (cmd === "restore") return rest.length && rest.join(" ") !== "--replace" ? usage("ob-engine context restore takes --replace or --since <tree>") : graphRestore(io, cwd, env, rest.length > 0);
  if (cmd === "load") return rest.length ? usage("ob-engine context load takes no arguments") : graphLoad(io, cwd, env);
  if (cmd === "export") return rest.length === 2 && rest[0] === "--area" ? graphExport(rest[1]!, io, env) : usage("ob-engine context export takes --area <area>");
  if (cmd === "sync") return rest.length ? usage("ob-engine context sync takes no arguments") : graphSync(io, cwd, env);
  if (cmd === "impact" || GRAPH_COMMANDS.includes(cmd ?? "")) return graphCli(cmd!, rest, io, cwd, env, usage);
  return usage(cmd ? `ob-engine context has no command "${cmd}" in this version` : undefined);
}
