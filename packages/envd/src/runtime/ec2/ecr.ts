/**
 * The registry (design §5.7 The registry): envd's own role creates each repository IMMUTABLE before a
 * build is submitted, gives it the lifecycle policy that expires its images, and reads which digest a
 * tag holds. The builder's role can push but never create or delete, so no build can remove or replace
 * an image. Only `SdkEcrApi` touches AWS.
 */
import {
  CreateRepositoryCommand, DeleteRepositoryCommand, DescribeImagesCommand, DescribeRepositoriesCommand, ECRClient, GetLifecyclePolicyCommand, PutLifecyclePolicyCommand,
} from "@aws-sdk/client-ecr";

export { ecrRegistry } from "../../protocol/images.js";

export interface EcrApi {
  /**
   * Creates the repository with immutable tags and puts its lifecycle policy when the one it has
   * differs. Idempotent. Throws MutableRepositoryError for an existing repository whose tags can be
   * overwritten: envd never changes a repository's tag mutability.
   */
  ensureRepository(repo: string): Promise<void>;
  /**
   * Creates an organization's build cache repository with tags that can be overwritten, since each build rewrites
   * the cache tag, and puts the lifecycle policy that expires what wasn't pushed for `keepDays` (GH-983). Idempotent.
   * Throws ImmutableCacheRepositoryError for an existing one whose tags can't be overwritten.
   */
  ensureCacheRepository(repo: string, keepDays: number): Promise<void>;
  /** The manifest digest the tag holds, or null when the repository or the tag doesn't exist. */
  tagDigest(repo: string, tag: string): Promise<string | null>;
  /**
   * Deletes every repository whose name starts with `prefix`, images included, and returns how many. Only for an
   * organization's own prefix on an executor that serves several, when its account is deleted.
   */
  deleteRepositories?(prefix: string): Promise<number>;
}


export class MutableRepositoryError extends Error {
  constructor(readonly repo: string) {
    super(`repository ${repo} lets tags be overwritten, so a tag there could stop meaning one image; make it immutable first: `
      + `aws ecr put-image-tag-mutability --repository-name ${repo} --image-tag-mutability IMMUTABLE`);
    this.name = "MutableRepositoryError";
  }
}

export class ImmutableCacheRepositoryError extends Error {
  constructor(readonly repo: string) {
    super(`build cache repository ${repo} doesn't let tags be overwritten, so no build could update its cache: `
      + `aws ecr put-image-tag-mutability --repository-name ${repo} --image-tag-mutability MUTABLE`);
    this.name = "ImmutableCacheRepositoryError";
  }
}

/**
 * Retention (design §5.7): an untagged image expires a day after its push, a tagged one `imageDays`
 * after. ECR applies it lazily, so resolve still trusts only DescribeImages.
 */
export function lifecyclePolicy(imageDays: number): string {
  const rule = (rulePriority: number, tagStatus: "untagged" | "any", countNumber: number, description: string) =>
    ({ rulePriority, description, selection: { tagStatus, countType: "sinceImagePushed", countUnit: "days", countNumber }, action: { type: "expire" } });
  return JSON.stringify({ rules: [
    rule(1, "untagged", 1, "pixie: untagged images expire a day after their push"),
    rule(2, "any", imageDays, `pixie: images expire ${imageDays} days after their push (registries.ecr.image_days)`),
  ] });
}

/**
 * A build cache repository's retention (GH-983): the manifests a cache push replaces expire a day later, and a cache
 * nobody pushed for `keepDays` expires, so an organization that stops building stops keeping a cache.
 */
export function cacheLifecyclePolicy(keepDays: number): string {
  const rule = (rulePriority: number, tagStatus: "untagged" | "any", countNumber: number, description: string) =>
    ({ rulePriority, description, selection: { tagStatus, countType: "sinceImagePushed", countUnit: "days", countNumber }, action: { type: "expire" } });
  return JSON.stringify({ rules: [
    rule(1, "untagged", 1, "pixie: replaced cache manifests expire a day after their push"),
    rule(2, "any", keepDays, `pixie: a build cache expires ${keepDays} days after its last push`),
  ] });
}

export class SdkEcrApi implements EcrApi {
  private readonly client: ECRClient;
  private readonly policy: string;
  /** Repositories this process already made sure of. */
  private readonly ready = new Set<string>();

  constructor(opts: { region: string; imageDays: number }) {
    this.client = new ECRClient({ region: opts.region });
    this.policy = lifecyclePolicy(opts.imageDays);
  }

  async deleteRepositories(prefix: string): Promise<number> {
    // A prefix always ends its last segment, so an organization's can't match another whose id only starts the same.
    if (!/^[a-z0-9][a-z0-9._/-]*\/$/.test(prefix)) throw new Error(`refusing to delete repositories under ${JSON.stringify(prefix)}: a prefix ends with /`);
    const names: string[] = [];
    for (let nextToken: string | undefined; ;) {
      const page = await this.client.send(new DescribeRepositoriesCommand({ ...(nextToken ? { nextToken } : {}), maxResults: 1000 }));
      for (const r of page.repositories ?? []) if (r.repositoryName?.startsWith(prefix)) names.push(r.repositoryName);
      nextToken = page.nextToken;
      if (!nextToken) break;
    }
    for (const repositoryName of names) {
      await this.client.send(new DeleteRepositoryCommand({ repositoryName, force: true })).catch((e: { name?: string }) => { if (e.name !== "RepositoryNotFoundException") throw e; });
      this.ready.delete(repositoryName);
    }
    return names.length;
  }

  async ensureRepository(repo: string): Promise<void> {
    if (this.ready.has(repo)) return;
    try {
      await this.client.send(new CreateRepositoryCommand({
        repositoryName: repo, imageTagMutability: "IMMUTABLE", encryptionConfiguration: { encryptionType: "AES256" },
        tags: [{ Key: "pixie:managed", Value: "true" }],
      }));
    } catch (err) {
      if ((err as { name?: string }).name !== "RepositoryAlreadyExistsException") throw err;
      const out = await this.client.send(new DescribeRepositoriesCommand({ repositoryNames: [repo] }));
      if (out.repositories?.[0]?.imageTagMutability !== "IMMUTABLE") throw new MutableRepositoryError(repo);
    }
    await this.ensurePolicy(repo, this.policy);
    this.ready.add(repo);
  }

  async ensureCacheRepository(repo: string, keepDays: number): Promise<void> {
    const key = `${repo}#cache${keepDays}`;
    if (this.ready.has(key)) return;
    try {
      await this.client.send(new CreateRepositoryCommand({
        repositoryName: repo, imageTagMutability: "MUTABLE", encryptionConfiguration: { encryptionType: "AES256" },
        tags: [{ Key: "pixie:managed", Value: "true" }, { Key: "pixie:use", Value: "build-cache" }],
      }));
    } catch (err) {
      if ((err as { name?: string }).name !== "RepositoryAlreadyExistsException") throw err;
      const out = await this.client.send(new DescribeRepositoriesCommand({ repositoryNames: [repo] }));
      if (out.repositories?.[0]?.imageTagMutability !== "MUTABLE") throw new ImmutableCacheRepositoryError(repo);
    }
    await this.ensurePolicy(repo, cacheLifecyclePolicy(keepDays));
    this.ready.add(key);
  }

  /** Puts the lifecycle policy only when the repository's differs, compared as parsed JSON. */
  private async ensurePolicy(repo: string, policy: string): Promise<void> {
    let current: string | undefined;
    try {
      current = (await this.client.send(new GetLifecyclePolicyCommand({ repositoryName: repo }))).lifecyclePolicyText;
    } catch (err) {
      if ((err as { name?: string }).name !== "LifecyclePolicyNotFoundException") throw err;
    }
    if (current && JSON.stringify(JSON.parse(current)) === policy) return;
    try {
      await this.client.send(new PutLifecyclePolicyCommand({ repositoryName: repo, lifecyclePolicyText: policy }));
    } catch (err) {
      if ((err as { name?: string }).name !== "AccessDeniedException") throw err;
      throw new Error(`can't set the lifecycle policy that expires ${repo}'s images: the executor's role lacks ecr:PutLifecyclePolicy`);
    }
  }

  async tagDigest(repo: string, tag: string): Promise<string | null> {
    try {
      const out = await this.client.send(new DescribeImagesCommand({ repositoryName: repo, imageIds: [{ imageTag: tag }] }));
      return out.imageDetails?.[0]?.imageDigest ?? null;
    } catch (err) {
      const name = (err as { name?: string }).name;
      if (name === "ImageNotFoundException" || name === "RepositoryNotFoundException") return null;
      throw err;
    }
  }
}
