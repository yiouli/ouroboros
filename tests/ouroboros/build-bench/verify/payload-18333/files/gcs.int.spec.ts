import { gcsStorage } from '@payloadcms/storage-gcs'
import { generateKeyPairSync } from 'crypto'
import { expect, it } from 'vitest'

import { expectStored, halves, saveDocument, serve, startPayload, type Store } from './harness.js'

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? (c >>> 1) ^ 0x82f63b78 : c >>> 1
  }
  return c >>> 0
})
const crc32c = (bytes: Buffer) => {
  let c = 0xffffffff
  for (const byte of bytes) {
    c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8)
  }
  const out = Buffer.alloc(4)
  out.writeUInt32BE((c ^ 0xffffffff) >>> 0)
  return out.toString('base64')
}

/** Google Cloud Storage's JSON API: resumable, multipart and plain uploads, metadata, download and delete. */
const startGcs = async (store: Store) => {
  const sessions = new Map<string, { name: string; parts: Buffer[]; type: string }>()
  const describe = (name: string) => {
    const { bytes, type } = store.get(name)!
    return { name, bucket: 'verify', contentType: type, crc32c: crc32c(bytes), etag: name, generation: '1', size: String(bytes.length) }
  }
  return serve(({ body, headers, method, url }) => {
    const base = `http://${headers.get('host')}`
    if (url.pathname.startsWith('/upload/') && method === 'POST') {
      const uploadType = url.searchParams.get('uploadType')
      if (uploadType === 'resumable') {
        const meta = body.length ? JSON.parse(body.toString()) : {}
        const id = String(sessions.size + 1)
        sessions.set(id, {
          name: url.searchParams.get('name') ?? meta.name,
          parts: [],
          type: meta.contentType ?? headers.get('x-upload-content-type') ?? 'application/octet-stream',
        })
        return { headers: { location: `${base}/session/${id}` } }
      }
      let name = url.searchParams.get('name')!
      let type = headers.get('content-type')!
      let bytes = body
      if (uploadType === 'multipart') {
        const boundary = `--${/boundary="?([^";]+)/.exec(type)![1]}`
        const [, metaPart, filePart] = body.toString('latin1').split(boundary)
        const content = (part: string) => part.slice(part.indexOf('\r\n\r\n') + 4, -2)
        const meta = JSON.parse(content(metaPart!))
        name ??= meta.name
        type = meta.contentType ?? /content-type: *(.+)\r/i.exec(filePart!)![1]
        bytes = Buffer.from(content(filePart!), 'latin1')
      }
      store.set(name, { by: 'server', bytes, type })
      return { body: describe(name) }
    }
    if (url.pathname.startsWith('/session/')) {
      const session = sessions.get(url.pathname.split('/')[2]!)!
      session.parts.push(body)
      const received = Buffer.concat(session.parts)
      if (/\/\*$/.test(headers.get('content-range') ?? '') && !/\*\/\*$/.test(headers.get('content-range')!) && !/-\*\/\*$/.test(headers.get('content-range')!)) {
        return { headers: { range: `bytes=0-${received.length - 1}` }, status: 308 }
      }
      store.set(session.name, { by: 'server', bytes: received, type: session.type })
      return { body: describe(session.name) }
    }
    const name = decodeURIComponent(/\/o\/([^/]+)$/.exec(url.pathname)?.[1] ?? '')
    const object = store.get(name)
    if (!object) {
      return { body: { error: { code: 404, message: 'Not Found' } }, status: 404 }
    }
    if (method === 'DELETE') {
      store.delete(name)
      return { status: 204 }
    }
    return url.searchParams.get('alt') === 'media'
      ? { body: object.bytes, headers: { 'content-type': object.type, 'x-goog-hash': `crc32c=${crc32c(object.bytes)}` } }
      : { body: describe(name) }
  })
}

it('gcs-stored', async () => {
  const store: Store = new Map()
  const gcs = await startGcs(store)
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const { url } = await startPayload({
    collections: { media: true },
    plugin: gcsStorage({
      bucket: 'verify',
      clientUploads: { access: () => true },
      collections: { media: true },
      options: {
        apiEndpoint: gcs.url,
        credentials: { client_email: 'verify@example.com', private_key: privateKey.export({ format: 'pem', type: 'pkcs8' }) as string },
        projectId: 'verify',
      },
    }),
  })
  const bytes = await halves().webp().toBuffer()
  const issued = await fetch(`${url}/api/storage-gcs-generate-signed-url`, {
    body: JSON.stringify({ collectionSlug: 'media', filename: 'photo.webp', mimeType: 'image/webp' }),
    headers: { 'content-type': 'application/json' },
    method: 'POST',
  }).then((res) => res.json())
  // The browser's PUT to the signed URL.
  store.set(decodeURIComponent(new URL(issued.url).pathname).replace(/^\/verify\//, '').replace(/^\//, ''), { by: 'browser', bytes, type: 'image/webp' })
  const doc = await saveDocument({
    clientUploadContext: issued.clientUploadContext,
    collection: 'media',
    filename: issued.filename,
    mimeType: 'image/webp',
    size: bytes.length,
    url,
  })
  await expectStored([...store].find(([key]) => key.endsWith(`/${doc.filename}`))?.[1], doc)
})
