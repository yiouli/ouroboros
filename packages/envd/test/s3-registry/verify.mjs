// Pulls a manifest by digest from a registry and checks every blob's bytes against its digest.
import { createHash } from "node:crypto";
const [base, repo, digest] = process.argv.slice(2);
if (!digest) { console.error(`no digest for ${repo}`); process.exit(1); }
const accept = "application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json";
async function get(path) {
  const r = await fetch(`${base}/v2/${repo}/${path}`, { headers: { accept } });
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}
const sha = (b) => "sha256:" + createHash("sha256").update(b).digest("hex");
async function check(d) {
  const body = await get(`manifests/${d}`);
  if (sha(body) !== d) throw new Error(`manifest ${d} digest mismatch`);
  const m = JSON.parse(body);
  if (m.manifests) { for (const c of m.manifests) await check(c.digest); return; }
  for (const b of [m.config, ...m.layers]) {
    const blob = await get(`blobs/${b.digest}`);
    if (sha(blob) !== b.digest) throw new Error(`blob ${b.digest} digest mismatch`);
  }
}
try { await check(digest); } catch (e) { console.error(`${repo}@${digest}: ${e.message}`); process.exit(1); }
