import { describe, expect, it } from "vitest";
import { presign } from "../examples/large-stack/services/api/src/presign.js";

describe("examples/large-stack's API (design §15 inputs)", () => {
  it("presigns S3 URLs exactly as AWS's published SigV4 query-auth example", () => {
    // docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html, "An example".
    const url = presign({
      method: "GET", url: "https://examplebucket.s3.amazonaws.com/test.txt", region: "us-east-1",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      expiresSeconds: 86400, now: new Date("2013-05-24T00:00:00Z"),
    });
    expect(url).toBe("https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256"
      + "&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z"
      + "&X-Amz-Expires=86400&X-Amz-SignedHeaders=host&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404");
  });

  it("signs the host and path of the files route it is given, so a PUT presigned for ENV_URL_files goes there", () => {
    const url = new URL(presign({ method: "PUT", url: "http://files.main-1a2b.localhost:7480/uploads/a b.txt", region: "us-east-1",
      accessKeyId: "test", secretAccessKey: "test", expiresSeconds: 900, now: new Date("2026-10-23T00:00:00Z") }));
    expect([url.host, url.pathname]).toEqual(["files.main-1a2b.localhost:7480", "/uploads/a%20b.txt"]);
  });
});
