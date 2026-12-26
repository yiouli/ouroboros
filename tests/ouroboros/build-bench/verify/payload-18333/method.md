# payload-18333: processed client uploads stored as 0-byte objects

With `clientUploads`, the browser sends a file straight to the storage service, and then saves the document. When Payload
has to process the image (WebP, GIF, a crop, a resize), it keeps the result in a temporary file, but the storage adapters
uploaded an empty buffer over the browser's file.

## How people judged the real change

The change is five PRs to the `3.x` branch: [#18388](https://github.com/payloadcms/payload/pull/18388),
[#18913](https://github.com/payloadcms/payload/pull/18913), [#18921](https://github.com/payloadcms/payload/pull/18921),
[#19010](https://github.com/payloadcms/payload/pull/19010) and [#19012](https://github.com/payloadcms/payload/pull/19012).

- **Review.** Most of the judging happened on [#18387](https://github.com/payloadcms/payload/pull/18387), the first version for
  `main`, which was closed unmerged. A maintainer requested changes: with `addRandomSuffix` the processed file became a second
  object, a metadata update that follows the upload applied the crop again, and a file with a wrong MIME type kept its original
  bytes. On the five PRs another maintainer asked only for a clearer R2 helper. A review bot asked #19012 to delete the
  browser's file only after its replacement is stored.
- **Tests.** #18388 and #18913 extend the Vercel Blob integration test, which saves a document through Payload's REST handler: a
  resized, a cropped and a mislabeled upload, each with an image size, and each stored size compared with the document's. GCS,
  R2 and UploadThing have unit tests of the adapter alone.
- **CI.** Lint, a build of every package, unit, integration and browser tests.
- **Proof.** The integration tests, and a screenshot in #18388.
- **Later fixes.** The first PR did not finish the job. #18388 says a crop on Vercel Blob still failed with a 500 error until #18913.
  A [comment on the issue](https://github.com/payloadcms/payload/issues/18333#issuecomment-6230306594) reported the
  leftover object with `addRandomSuffix`, fixed by #18921. UploadThing was missed and came with #19010 and #19012. No fix to this behaviour
  followed on `3.x` as of 2026-12-25. An adapter outside the repository
  [had to make the same fix itself](https://github.com/maximseshuk/payload-storage-bunny/issues/86).

## How the case is verified

`files/` starts a Payload server on a real port, with SQLite and the real storage plugins. Each plugin talks to a small
stand-in for its service: HTTP servers for Vercel Blob, Google Cloud Storage and UploadThing, and a bucket object for R2. A check
does what the admin does: it asks for a key, stores the file as the browser would, and saves the document over HTTP. For UploadThing
the check signs the browser's receipt itself, because the service would call back for it. Then the check opens the stored object and
compares its size, type, width and height with the document. Cropped images are half red and half blue, so a wrong crop shows.

The crop is checked in two settings. After the upload, Payload updates the document again, and when the crop is still on the request it
downloads its own file to crop it once more. Payload refuses to download from a private address, so on localhost the save fails. The
other checks lift that refusal, as a public address would.

The unit tests of Payload's uploads, the cloud storage plugin and the storage packages run as they were at the base; the real change
runs its own versions. The same packages must build, which checks their types.

## Left out

- The order of upload and delete on UploadThing, and a failed delete: the base already deleted first, and only the bot raised it.
- The browser's original left behind when `formatOptions` changes the file's extension: raised on #18387, and the real change leaves it too.
- Parallel bulk edits that share one request: raised on #18387, not changed on `3.x`.
- Overwriting an old document's file with `addRandomSuffix` on, which the review covered with a unit test only.
- Importing `fs` in the R2 adapter only when needed: a reviewer's wording request, and Payload itself imports it anyway.
- How the bytes reach the adapter: a stream, a blob, a buffer, or a fix in Payload's core.
- The exported context keys and #18920, a different bug in the same stack of PRs.
- The integration tests in the repository: they need Docker services. The checks cover the same path.
