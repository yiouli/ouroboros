import { vercelBlobStorage } from '@payloadcms/storage-vercel-blob'
import { beforeAll, beforeEach, expect, it } from 'vitest'

import { expectStored, halves, startPayload, type Store } from './harness.js'
import { clientUpload, objectOf, startVercelBlob, TOKEN } from './vercelBlob.js'

let store: Store
let url: string

beforeAll(async () => {
  store = await startVercelBlob()
  ;({ url } = await startPayload({
    collections: { media: true },
    plugin: vercelBlobStorage({ addRandomSuffix: true, clientUploads: { access: () => true }, collections: { media: true }, token: TOKEN }),
  }))
})

beforeEach(() => store.clear())

const send = async (filename: string) =>
  clientUpload({ bytes: await halves().webp().toBuffer(), collection: 'media', filename, mimeType: 'image/webp', url })

it('random-suffix-stored', async () => {
  const doc = await send('first.webp')
  await expectStored(objectOf(store, doc.filename), doc)
})

it('random-suffix-no-orphan', async () => {
  await send('second.webp')
  expect([...store.keys()], 'one upload leaves one object').toHaveLength(1)
})
