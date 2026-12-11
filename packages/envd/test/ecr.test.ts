/**
 * The registry's retention (design §5.7 The registry: Retention): every repository envd creates or uses
 * gets a lifecycle policy expiring untagged images after a day and tagged ones registries.ecr.image_days
 * after their push, put only when the repository's policy differs.
 */
import { describe, expect, it } from "vitest";
import { cacheLifecyclePolicy, ImmutableCacheRepositoryError, lifecyclePolicy, SdkEcrApi } from "../src/runtime/ec2/ecr.js";
import { parseConfig } from "../src/config.js";

type Sent = { name: string; input: Record<string, any> };

/** An SdkEcrApi whose client answers from `answer` and records every command it sends. */
function ecr(answer: (c: Sent) => unknown, imageDays = 14) {
  const api = new SdkEcrApi({ region: "us-east-2", imageDays });
  const sent: Sent[] = [];
  (api as unknown as { client: { send: (c: { input: unknown; constructor: { name: string } }) => Promise<unknown> } }).client.send = async (c) => {
    const s = { name: c.constructor.name, input: c.input as Record<string, any> };
    sent.push(s);
    return answer(s);
  };
  return { api, sent };
}
const fail = (name: string) => Object.assign(new Error(name), { name });

describe("ECR lifecycle policy (RET-1)", () => {
  it("puts a 1-day untagged rule and an image_days tagged rule, both counted from the push, on a repository it creates", async () => {
    const { api, sent } = ecr((c) => {
      if (c.name === "GetLifecyclePolicyCommand") throw fail("LifecyclePolicyNotFoundException");
      return {};
    }, 9);
    await api.ensureRepository("pixie/hello-api");
    const put = sent.find((s) => s.name === "PutLifecyclePolicyCommand");
    expect(put?.input.repositoryName).toBe("pixie/hello-api");
    const rules = JSON.parse(put!.input.lifecyclePolicyText).rules;
    expect(rules).toEqual([
      { rulePriority: 1, description: expect.any(String), selection: { tagStatus: "untagged", countType: "sinceImagePushed", countUnit: "days", countNumber: 1 }, action: { type: "expire" } },
      { rulePriority: 2, description: expect.any(String), selection: { tagStatus: "any", countType: "sinceImagePushed", countUnit: "days", countNumber: 9 }, action: { type: "expire" } },
    ]);
  });

  it("leaves a repository's policy alone when it already matches, even with other whitespace, and replaces one that differs", async () => {
    const same = ecr((c) => {
      if (c.name === "CreateRepositoryCommand") throw fail("RepositoryAlreadyExistsException");
      if (c.name === "DescribeRepositoriesCommand") return { repositories: [{ imageTagMutability: "IMMUTABLE" }] };
      if (c.name === "GetLifecyclePolicyCommand") return { lifecyclePolicyText: JSON.stringify(JSON.parse(lifecyclePolicy(14)), null, 2) };
      return {};
    });
    await same.api.ensureRepository("pixie/hello-api");
    expect(same.sent.map((s) => s.name)).toContain("GetLifecyclePolicyCommand");
    expect(same.sent.map((s) => s.name)).not.toContain("PutLifecyclePolicyCommand");

    const other = ecr((c) => {
      if (c.name === "CreateRepositoryCommand") throw fail("RepositoryAlreadyExistsException");
      if (c.name === "DescribeRepositoriesCommand") return { repositories: [{ imageTagMutability: "IMMUTABLE" }] };
      if (c.name === "GetLifecyclePolicyCommand") return { lifecyclePolicyText: lifecyclePolicy(30) };
      return {};
    });
    await other.api.ensureRepository("pixie/hello-api");
    const put = other.sent.find((s) => s.name === "PutLifecyclePolicyCommand");
    expect(JSON.parse(put!.input.lifecyclePolicyText)).toEqual(JSON.parse(lifecyclePolicy(14)));
  });

  it("fails the repository check when the policy can't be set, naming the right envd's role lacks", async () => {
    const { api } = ecr((c) => {
      if (c.name === "GetLifecyclePolicyCommand") throw fail("LifecyclePolicyNotFoundException");
      if (c.name === "PutLifecyclePolicyCommand") throw fail("AccessDeniedException");
      return {};
    });
    await expect(api.ensureRepository("pixie/hello-api")).rejects.toThrow("the executor's role lacks ecr:PutLifecyclePolicy");
  });
});

describe("an organization's build cache repository (GH-983)", () => {
  it("is created with tags that can be overwritten, since each build rewrites the cache tag, and expires what wasn't pushed for keepDays", async () => {
    const { api, sent } = ecr((c) => {
      if (c.name === "GetLifecyclePolicyCommand") throw fail("LifecyclePolicyNotFoundException");
      return {};
    });
    await api.ensureCacheRepository("pixie/ex/org-a/shop-cache", 7);
    const create = sent.find((s) => s.name === "CreateRepositoryCommand");
    expect(create?.input).toMatchObject({ repositoryName: "pixie/ex/org-a/shop-cache", imageTagMutability: "MUTABLE", encryptionConfiguration: { encryptionType: "AES256" } });
    const put = sent.find((s) => s.name === "PutLifecyclePolicyCommand");
    expect(JSON.parse(put!.input.lifecyclePolicyText)).toEqual(JSON.parse(cacheLifecyclePolicy(7)));
    expect(JSON.parse(cacheLifecyclePolicy(7)).rules).toEqual([
      { rulePriority: 1, description: expect.any(String), selection: { tagStatus: "untagged", countType: "sinceImagePushed", countUnit: "days", countNumber: 1 }, action: { type: "expire" } },
      { rulePriority: 2, description: expect.any(String), selection: { tagStatus: "any", countType: "sinceImagePushed", countUnit: "days", countNumber: 7 }, action: { type: "expire" } },
    ]);
  });

  it("refuses an existing cache repository whose tags can't be overwritten, since the cache could never be updated", async () => {
    const { api } = ecr((c) => {
      if (c.name === "CreateRepositoryCommand") throw fail("RepositoryAlreadyExistsException");
      if (c.name === "DescribeRepositoriesCommand") return { repositories: [{ imageTagMutability: "IMMUTABLE" }] };
      return {};
    });
    await expect(api.ensureCacheRepository("pixie/ex/org-a/shop-cache", 7)).rejects.toBeInstanceOf(ImmutableCacheRepositoryError);
  });
});

describe("registries.ecr.image_days (RET-1)", () => {
  it("is 14 by default and must be a positive whole number", () => {
    expect(parseConfig("").registries.ecr.imageDays).toBe(14);
    expect(parseConfig("registries:\n  ecr: { image_days: 30 }\n").registries.ecr.imageDays).toBe(30);
    expect(() => parseConfig("registries:\n  ecr: { image_days: 0 }\n")).toThrow(/registries\.ecr\.image_days/);
    expect(() => parseConfig("registries:\n  ecr: { image_days: 1.5 }\n")).toThrow(/registries\.ecr\.image_days/);
  });
});
