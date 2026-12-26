import { uploadthingStorage } from '@payloadcms/storage-uploadthing'
import { createClientUploadReceipt } from 'payload/internal'
import { beforeAll, beforeEach, expect, it } from 'vitest'

import { expectStored, halves, saveDocument, serve, startPayload, type Store } from './harness.js'

const BROWSER_KEY = 'browser-key'
const store: Store = new Map()
let server: Awaited<ReturnType<typeof startPayload>>

beforeAll(async () => {
  // UploadThing's API and ingest server: signed links, deletes, uploads as form data, and the files themselves.
  const ut = await serve(async ({ body, headers, method, url }) => {
    const base = `http://${headers.get('host')}`
    if (url.pathname === '/v6/deleteFiles') {
      const { fileKeys } = JSON.parse(body.toString()) as { fileKeys: string[] }
      return { body: { deletedCount: fileKeys.filter((key) => store.delete(key)).length, success: true } }
    }
    if (url.pathname === '/v6/requestFileAccess') {
      const link = `${base}/${JSON.parse(body.toString()).fileKey}`
      return { body: { ufsUrl: link, url: link } }
    }
    const key = url.pathname.slice(1)
    if (method === 'PUT') {
      const file = (await new Response(new Uint8Array(body), { headers }).formData()).get('file') as File
      store.set(key, { by: 'server', bytes: Buffer.from(await file.arrayBuffer()), type: file.type })
      return { body: { appUrl: `${base}/${key}`, fileHash: 'hash', ufsUrl: `${base}/${key}`, url: `${base}/${key}` } }
    }
    const object = store.get(key)
    return object
      ? { body: object.bytes, headers: { 'content-length': String(object.bytes.length), 'content-type': object.type } }
      : { status: 404 }
  })
  server = await startPayload({
    collections: { media: true },
    plugin: uploadthingStorage({
      clientUploads: { access: () => true },
      collections: { media: true },
      options: {
        apiUrl: ut.url,
        ingestUrl: ut.url,
        token: Buffer.from(JSON.stringify({ apiKey: 'sk_live_verify', appId: 'verify', regions: ['fra1'] })).toString('base64'),
      } as never,
    }),
  })
})

beforeEach(() => store.clear())

const send = async () => {
  const bytes = await halves().webp().toBuffer()
  // The browser's upload, and the receipt the route signs once UploadThing reports it complete.
  store.set(BROWSER_KEY, { by: 'browser', bytes, type: 'image/webp' })
  const signedReceipt = createClientUploadReceipt({
    collectionSlug: 'media',
    context: { key: BROWSER_KEY },
    filename: 'photo.webp',
    req: { payload: server.payload } as never,
    user: { userCollection: 'users', userID: server.user.id },
  })
  return saveDocument({
    clientUploadContext: { key: BROWSER_KEY, signedReceipt },
    collection: 'media',
    filename: 'photo.webp',
    mimeType: 'image/webp',
    size: bytes.length,
    url: server.url,
  })
}

it('uploadthing-stored', async () => {
  const doc = await send()
  await expectStored(store.get(doc._key ?? BROWSER_KEY), doc)
})

it('uploadthing-no-orphan', async () => {
  await send()
  expect([...store.keys()], 'one upload leaves one object').toHaveLength(1)
})
