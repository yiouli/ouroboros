import { vercelBlobStorage } from '@payloadcms/storage-vercel-blob'
import { readFileSync } from 'fs'
import path from 'path'
import sharp from 'sharp'
import { beforeAll, beforeEach, expect, it } from 'vitest'

import { CROP_NOTHING, CROP_RIGHT, expectOnlyBlue, expectStored, halves, startPayload, type Store } from './harness.js'
import { clientUpload, objectOf, startVercelBlob, TOKEN } from './vercelBlob.js'

let store: Store
let url: string
// A new name each time: a name another document holds takes the overwrite path instead.
let uploads = 0

beforeAll(async () => {
  store = await startVercelBlob()
  const collections = {
    constructed: { constructorOptions: { failOn: 'none' as const } },
    formatted: { formatOptions: { format: 'webp' as const } },
    local: { skipSafeFetch: false },
    media: true,
    resized: { imageSizes: [{ name: 'thumb', height: 5, width: 5 }], resizeOptions: { height: 10, width: 10 } },
    sized: { imageSizes: [{ name: 'thumb', height: 20, width: 20 }] },
    trimmed: { trimOptions: { threshold: 10 } },
  }
  ;({ url } = await startPayload({
    collections,
    plugin: vercelBlobStorage({
      clientUploads: { access: () => true },
      collections: Object.fromEntries(Object.keys(collections).map((slug) => [slug, true])),
      token: TOKEN,
    }),
  }))
})

beforeEach(() => store.clear())

const send = async (collection: string, type: 'gif' | 'jpeg' | 'png' | 'tiff' | 'webp', rest: { bytes?: Buffer; id?: number | string; query?: string } = {}) =>
  clientUpload({
    bytes: rest.bytes ?? (await halves().toFormat(type).toBuffer()),
    collection,
    filename: `photo${++uploads}.${type}`,
    id: rest.id,
    mimeType: `image/${type}`,
    query: rest.query,
    url,
  })

it('webp-stored', async () => {
  const doc = await send('media', 'webp')
  await expectStored(objectOf(store, doc.filename), doc)
  const animated = await send('media', 'webp', { bytes: readFileSync(path.resolve('test/uploads/animated.webp')) })
  await expectStored(objectOf(store, animated.filename), animated)
})

it('gif-tiff-stored', async () => {
  for (const type of ['gif', 'tiff'] as const) {
    const doc = await send('media', type)
    await expectStored(objectOf(store, doc.filename), doc)
  }
})

it.each([
  ['crop-stored', 'media'],
  ['crop-local-server', 'local'],
])('%s', async (_, collection) => {
  const doc = await send(collection, 'png', { query: CROP_RIGHT })
  expect([doc.width, doc.height]).toEqual([100, 200])
  const stored = objectOf(store, doc.filename)
  await expectStored(stored, doc)
  await expectOnlyBlue(stored!.bytes)
})

it('resize-options', async () => {
  const doc = await send('resized', 'png')
  expect(doc.width).toBe(10)
  await expectStored(objectOf(store, doc.filename), doc)
})

it('format-options', async () => {
  const doc = await send('formatted', 'png')
  expect(doc.mimeType).toBe('image/webp')
  await expectStored(objectOf(store, doc.filename), doc)
})

it('trim-constructor-options', async () => {
  const bytes = await halves()
    .png()
    .toBuffer()
    .then((image) => sharp(image).extend({ background: 'white', bottom: 30, left: 30, right: 30, top: 30 }).png().toBuffer())
  const trimmed = await send('trimmed', 'png', { bytes })
  expect(trimmed.width).toBe(200)
  await expectStored(objectOf(store, trimmed.filename), trimmed)
  const constructed = await send('constructed', 'jpeg')
  await expectStored(objectOf(store, constructed.filename), constructed)
})

it('url-serves-file', async () => {
  const doc = await send('media', 'webp')
  const response = await fetch(new URL(doc.url, url))
  expect(response.status).toBe(200)
  const bytes = Buffer.from(await response.arrayBuffer())
  await expectStored({ by: 'server', bytes, type: '' }, doc)
})

it('replace-file', async () => {
  const first = await send('media', 'jpeg')
  const doc = await send('media', 'webp', { id: first.id })
  expect(doc.id).toBe(first.id)
  await expectStored(objectOf(store, doc.filename), doc)
})

it('crop-whole-image', async () => {
  const doc = await send('media', 'png', { query: CROP_NOTHING })
  expect([doc.width, doc.height]).toEqual([200, 200])
  await expectStored(objectOf(store, doc.filename), doc)
})

it('crop-with-sizes', async () => {
  const doc = await send('resized', 'png', { query: CROP_RIGHT })
  expect([doc.width, doc.height]).toEqual([10, 10])
  const stored = objectOf(store, doc.filename)
  await expectStored(stored, doc)
  await expectOnlyBlue(stored!.bytes)
  const thumb = objectOf(store, doc.sizes.thumb.filename)
  await expectStored(thumb, doc.sizes.thumb)
  await expectOnlyBlue(thumb!.bytes)
})

it('mislabeled-type', async () => {
  const doc = await clientUpload({
    bytes: await halves().png().toBuffer(),
    collection: 'resized',
    filename: `photo${++uploads}.png`,
    mimeType: 'image/jpeg',
    url,
  })
  expect(doc.mimeType).toBe('image/png')
  await expectStored(objectOf(store, doc.filename), doc)
})

it('image-sizes', async () => {
  const doc = await send('sized', 'webp')
  await expectStored(objectOf(store, doc.filename), doc)
  await expectStored(objectOf(store, doc.sizes.thumb.filename), doc.sizes.thumb)
})

it('unprocessed-untouched', async () => {
  const bytes = await halves().jpeg().toBuffer()
  const doc = await send('media', 'jpeg', { bytes })
  const stored = objectOf(store, doc.filename)
  expect(stored?.by, 'who stored the file').toBe('browser')
  expect(stored!.bytes.equals(bytes)).toBe(true)
  expect(doc.filesize).toBe(bytes.length)
})
