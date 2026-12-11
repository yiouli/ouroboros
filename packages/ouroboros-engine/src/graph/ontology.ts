/**
 * The context graph's ontology (docs/project-context/design.yaml, "Graph model"): the entity types, the link types,
 * the type pairs each link may join and which links lookups walk. It is read from context/ontology.yaml on the
 * ob-records branch, so a new type or link needs no change to ob's code.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import { GraphError } from "./connect.ts";
import DEFAULT_ONTOLOGY from "./ontology.default.yaml?raw";

export interface Ontology {
  entities: Record<string, string>;
  links: Record<string, { pairs: [string, string][]; walked: boolean }>;
}

export const ONTOLOGY_FILE = join("context", "ontology.yaml");

export function readOntology(recordsRoot: string): Ontology {
  const file = join(recordsRoot, ONTOLOGY_FILE);
  let doc: Ontology;
  try { doc = parse(readFileSync(file, "utf8")) as Ontology; } catch { throw new GraphError(`ob context: no ontology at ${file}`); }
  for (const [name, link] of Object.entries(doc.links ?? {})) {
    for (const pair of link.pairs) for (const t of pair) if (!(t in doc.entities)) throw new GraphError(`ob context: ${file}: link ${name} names ${t}, which is not an entity type`);
  }
  return doc;
}

export const walkedLinks = (o: Ontology) => Object.entries(o.links).filter(([, l]) => l.walked).map(([n]) => n);

/** `init`: gives the records the default ontology when they hold none, and says which it did. */
export function initOntology(recordsRoot: string): string {
  const file = join(recordsRoot, ONTOLOGY_FILE);
  if (existsSync(file)) return `kept ${file}, which is already there`;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, DEFAULT_ONTOLOGY);
  return `wrote ${file}`;
}
