import { r2Storage } from '@payloadcms/storage-r2'
import { it } from 'vitest'

import { expectStored, halves, saveDocument, startPayload, type Store } from './harness.js'

/** A Workers R2 binding: put takes what the binding takes, which leaves Node's own streams out. */
const makeBucket = (store: Store) => {
  const uploads = new Map<string, { parts: Buffer[]; type: string }>()
  const view = (key: string) => {
    const object = store.get(key)
    return object
      ? {
          body: new Blob([new Uint8Array(object.bytes)]).stream(),
          etag: key,
          httpMetadata: { contentType: object.type },
          key,
          size: object.bytes.length,
          writeHttpMetadata: (headers: Headers) => headers.set('content-type', object.type),
        }
      : null
  }
  const upload = (key: string, uploadId: string) => ({
    complete: () => {
      const { parts, type } = uploads.get(uploadId)!
      store.set(key, { by: 'browser', bytes: Buffer.concat(parts), type })
      return Promise.resolve(view(key))
    },
    key,
    uploadId,
    uploadPart: (partNumber: number, body: ArrayBuffer) => {
      uploads.get(uploadId)!.parts[partNumber - 1] = Buffer.from(body)
      return Promise.resolve({ etag: 'part', partNumber })
    },
  })
  return {
    createMultipartUpload: (key: string, options: { httpMetadata: { contentType: string } }) => {
      const uploadId = String(uploads.size + 1)
      uploads.set(uploadId, { parts: [], type: options.httpMetadata.contentType })
      return Promise.resolve(upload(key, uploadId))
    },
    delete: (key: string) => Promise.resolve(void store.delete(key)),
    get: (key: string) => Promise.resolve(view(key)),
    head: (key: string) => Promise.resolve(view(key)),
    put: async (key: string, value: unknown, options: { httpMetadata: { contentType: string } }) => {
      if (!(value instanceof Blob || value instanceof ArrayBuffer || ArrayBuffer.isView(value) || value instanceof ReadableStream)) {
        throw new TypeError(`R2 put() does not take ${Object.prototype.toString.call(value)}`)
      }
      const bytes = Buffer.from(await new Response(value as BodyInit).arrayBuffer())
      store.set(key, { by: 'server', bytes, type: options.httpMetadata.contentType })
      return view(key)
    },
    resumeMultipartUpload: upload,
  }
}

it('r2-stored', async () => {
  const store: Store = new Map()
  const { url } = await startPayload({
    collections: { media: true },
    plugin: r2Storage({ bucket: makeBucket(store) as never, clientUploads: { access: () => true }, collections: { media: true } }),
  })
  const bytes = await halves().webp().toBuffer()
  const params = new URLSearchParams({ collection: 'media', fileName: 'photo.webp', fileType: 'image/webp' })
  const call = (body?: BodyInit) => fetch(`${url}/api/storage-r2-multi-part-upload?${params}`, { body, method: 'POST' })
  const issued = await call().then((res) => res.json())
  params.set('multipartId', issued.uploadId)
  params.set('multipartKey', issued.key)
  params.set('signedReceipt', issued.clientUploadContext.signedReceipt)
  params.set('multipartNumber', '1')
  const part = await call(new Uint8Array(bytes)).then((res) => res.json())
  params.delete('multipartNumber')
  const key = await call(JSON.stringify([part])).then((res) => res.text())
  const doc = await saveDocument({
    clientUploadContext: { ...issued.clientUploadContext, key },
    collection: 'media',
    filename: issued.filename,
    mimeType: 'image/webp',
    size: bytes.length,
    url,
  })
  await expectStored([...store].find(([name]) => name.endsWith(`/${doc.filename}`))?.[1], doc)
})
