/**
 * The secrets of each organization's projects on an executor that serves several (docs/hosted-envd-service, the
 * shared cluster). A member sets them through the relay, since no organization has an operator profile here. A value
 * goes to Secrets Manager under a name that holds the organization and the project, so one project's can never be
 * read for another; nothing but the executor reads it back, and only into that project's environments.
 *
 * The executor's role may not list secrets, so the names a project has are kept as one object in the stack's bucket.
 */
import type { ObjectStore } from "../profile/s3.js";
import type { SecretsCall } from "../protocol/live.js";
import type { SecretsApi } from "../runtime/ec2/secrets-manager.js";

/** A name a spec can ask for: what an environment variable may be called. */
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** Each part of a secret's path is one segment, with nothing that could step out of it. */
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Secrets Manager takes 65,536 bytes; this leaves room and is far past any key or certificate. */
export const MAX_SECRET_BYTES = 48 * 1024;
export const MAX_SECRETS_PER_PROJECT = 100;

const invalid = (message: string) => Object.assign(new Error(`invalid: ${message}`), { code: "invalid" });

export class TenantSecrets {
  /** The names each project has, once read; this executor is their only writer. */
  private readonly names = new Map<string, string[]>();
  /** One change at a time per project, so two at once can't each write the list without the other's name. */
  private readonly turns = new Map<string, Promise<unknown>>();

  constructor(private readonly d: { executorId: string; secrets: SecretsApi; store: ObjectStore }) {}

  private check(tenant: string, project: string): string {
    if (!SEGMENT.test(tenant) || !SEGMENT.test(project) || project.includes("..")) throw invalid(`${tenant}/${project} isn't an organization and a project this executor can keep secrets for`);
    return `${tenant}/${project}`;
  }

  /** Where a value is kept. The executor's own id leads, which is all its role may write under. */
  id(tenant: string, project: string, name: string): string {
    return `pixie-env/${this.d.executorId}/t/${this.check(tenant, project)}/${name}`;
  }

  private index(tenant: string, project: string): string {
    return `tenants/${this.check(tenant, project)}/secrets.json`;
  }

  /** The names a project's secrets have, never their values. */
  async list(tenant: string, project: string): Promise<string[]> {
    const key = this.check(tenant, project);
    let names = this.names.get(key);
    if (!names) {
      const body = await this.d.store.get(this.index(tenant, project));
      const read = body ? (JSON.parse(body.toString("utf8")) as { names?: unknown }).names : [];
      names = Array.isArray(read) ? read.filter((n): n is string => typeof n === "string" && NAME.test(n)).sort() : [];
      // A change made while this read was out wins: it wrote the list after the read began.
      const meanwhile = this.names.get(key);
      if (meanwhile) return [...meanwhile];
      this.names.set(key, names);
    }
    return [...names];
  }

  /** What the project's settings hold: each name, and the reference the executor resolves it by. */
  async refs(tenant: string, project: string): Promise<Record<string, string>> {
    return Object.fromEntries((await this.list(tenant, project)).map((n) => [n, `aws-sm:${this.id(tenant, project, n)}`]));
  }

  private turn<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const next = (this.turns.get(key) ?? Promise.resolve()).then(fn, fn);
    this.turns.set(key, next.catch(() => {}));
    return next;
  }

  private async save(tenant: string, project: string, names: string[]): Promise<void> {
    await this.d.store.put(this.index(tenant, project), JSON.stringify({ names }));
    this.names.set(this.check(tenant, project), names);
  }

  async set(tenant: string, project: string, name: string, value: Buffer): Promise<{ name: string }> {
    if (!NAME.test(name)) throw invalid(`a secret's name is letters, digits and _, starting with a letter or _, at most 64 long; not ${JSON.stringify(name)}`);
    if (!value.length) throw invalid(`no value for ${name}: pipe it to pixie-env secret set ${name}`);
    if (value.length > MAX_SECRET_BYTES) throw invalid(`${name} is ${value.length} bytes; a secret is at most ${MAX_SECRET_BYTES}`);
    return this.turn(this.check(tenant, project), async () => {
      const names = await this.list(tenant, project);
      if (!names.includes(name) && names.length >= MAX_SECRETS_PER_PROJECT) throw invalid(`${project} already has ${MAX_SECRETS_PER_PROJECT} secrets, the most a project may have`);
      // The name first: the list always names every value there is, so deleting the organization finds each one. A
      // name whose value didn't arrive reads as an unset secret, and is taken off the list again when it can be.
      const added = !names.includes(name);
      if (added) await this.save(tenant, project, [...names, name].sort());
      try {
        await this.d.secrets.put(this.id(tenant, project, name), value.toString("utf8"), { "pixie:managed": "true", "pixie:machine": this.d.executorId, "pixie:tenant": tenant });
      } catch (err) {
        if (added) await this.save(tenant, project, names).catch(() => {});
        throw err;
      }
      return { name };
    });
  }

  async remove(tenant: string, project: string, name: string): Promise<{ removed: boolean }> {
    if (!NAME.test(name)) throw invalid(`${JSON.stringify(name)} isn't a secret's name`);
    return this.turn(this.check(tenant, project), async () => {
      const names = await this.list(tenant, project);
      // The value first: the name stays on the list until its value is gone, so a failure here leaves it for the
      // next removal or the organization's purge to delete.
      await this.d.secrets.remove(this.id(tenant, project, name));
      if (names.includes(name)) await this.save(tenant, project, names.filter((n) => n !== name));
      return { removed: names.includes(name) };
    });
  }

  /** Deletes every secret of every project of an organization, with the lists of their names; returns how many values went. */
  async purge(tenant: string): Promise<number> {
    if (!SEGMENT.test(tenant)) throw invalid(`${tenant} isn't an organization this executor can keep secrets for`);
    const prefix = `tenants/${tenant}/`;
    let removed = 0;
    for (const { key } of await this.d.store.list(prefix)) {
      const m = /^([^/]+)\/secrets\.json$/.exec(key.slice(prefix.length));
      if (!m) continue;
      const project = m[1]!;
      await this.turn(this.check(tenant, project), async () => {
        this.names.delete(`${tenant}/${project}`);
        for (const name of await this.list(tenant, project)) { await this.d.secrets.remove(this.id(tenant, project, name)); removed++; }
        await this.d.store.remove([key]);
        this.names.delete(`${tenant}/${project}`);
      });
    }
    return removed;
  }

  /** One call from the relay, for the organization its grant names. */
  async handle(tenant: string, project: string, call: SecretsCall, value: Buffer | null): Promise<unknown> {
    switch (call.op) {
      case "set": return this.set(tenant, project, call.name, value ?? Buffer.alloc(0));
      case "list": return { names: await this.list(tenant, project) };
      case "remove": return this.remove(tenant, project, call.name);
      default: throw invalid(`no secrets call ${String((call as { op?: unknown }).op)}`);
    }
  }
}
