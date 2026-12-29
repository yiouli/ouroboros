// A running Payload server over HTTP, a stand-in for each storage service, and the browser's half of a client upload.
import type { AddressInfo } from 'node:net'

import { sqliteAdapter } from '@payloadcms/db-sqlite'
import { randomUUID } from 'crypto'
import { mkdtempSync } from 'fs'
import { createServer } from 'node:http'
import { tmpdir } from 'os'
import path from 'path'
import { buildConfig, type CollectionConfig, getPayload, handleEndpoints, type Plugin } from 'payload'
import sharp from 'sharp'
import { expect } from 'vitest'

/** What a storage service holds: the bytes, their type, and who stored them last. */
export type Stored = { by: 'browser' | 'server'; bytes: Buffer; type: string }
export type Store = Map<string, Stored>

type Reply = { body?: Buffer | object | string; headers?: Record<string, string>; status?: number }

/** An HTTP server on a free port; the handler gets the whole body. */
export async function serve(
  handler: (req: { body: Buffer; headers: Headers; method: string; url: URL }) => Promise<Reply> | Reply,
): Promise<{ close: () => void; url: string }> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) {
      chunks.push(chunk as Buffer)
    }
    const headers = new Headers()
    for (const [key, value] of Object.entries(req.headers)) {
      headers.set(key, String(value))
    }
    let reply: Reply
    try {
      reply = await handler({
        body: Buffer.concat(chunks),
        headers,
        method: req.method!,
        url: new URL(req.url!, `http://${req.headers.host}`),
      })
    } catch (err) {
      console.error(err)
      reply = { body: String(err), status: 500 }
    }
    const { body = '' } = reply
    const isRaw = Buffer.isBuffer(body) || typeof body === 'string'
    res.writeHead(reply.status ?? 200, {
      ...(isRaw ? {} : { 'content-type': 'application/json' }),
      ...reply.headers,
    })
    res.end(req.method === 'HEAD' ? undefined : isRaw ? body : JSON.stringify(body))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { close: () => server.close(), url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
}

/** Starts Payload with these upload collections and serves its REST API on a real port. */
export async function startPayload({ collections, plugin }: { collections: Record<string, CollectionConfig['upload']>; plugin: Plugin }) {
  const open = () => true
  const config = buildConfig({
    collections: Object.entries(collections).map(([slug, upload]) => ({
      slug,
      access: { create: open, delete: open, read: open, update: open },
      fields: [],
      // Payload refuses to fetch from a private address, which this server has and a deployed site does not.
      upload: { skipSafeFetch: true, ...(typeof upload === 'object' ? upload : {}) },
    })),
    db: sqliteAdapter({
      client: { url: `file:${path.join(mkdtempSync(path.join(tmpdir(), 'verify-')), 'db.sqlite')}` },
    }),
    plugins: [plugin],
    secret: 'verify',
    sharp: sharp as never,
    telemetry: false,
    typescript: { autoGenerate: false },
  })
  const key = randomUUID()
  const payload = await getPayload({ config, key })
  const user = await payload.create({ collection: 'users', data: { email: 'editor@example.com', password: 'verify' } })
  const { token } = await payload.login({ collection: 'users', data: { email: 'editor@example.com', password: 'verify' } })
  const http = await serve(async ({ body, headers, method, url }) => {
    // The editor's session, which the admin sends with every request.
    headers.set('authorization', `JWT ${token}`)
    const response = await handleEndpoints({
      config: payload.config,
      payloadInstanceCacheKey: key,
      request: new Request(url, { body: body.length ? new Uint8Array(body) : undefined, headers, method }),
    })
    return {
      body: Buffer.from(await response.arrayBuffer()),
      headers: Object.fromEntries(response.headers),
      status: response.status,
    }
  })
  return { payload, url: http.url, user }
}

type Upload = { clientUploadContext: unknown; collection: string; filename: string; id?: number | string; mimeType: string; query?: string; size: number; url: string }

/** Saves the document the way the admin does once the browser has stored the file, and reads it back. */
export async function saveDocument({ id, clientUploadContext, collection, filename, mimeType, query = '', size, url }: Upload) {
  const form = new FormData()
  form.append('_payload', '{}')
  form.append('file', JSON.stringify({ clientUploadContext, collectionSlug: collection, filename, mimeType, size }))
  const saved = await fetch(`${url}/api/${collection}${id ? `/${id}` : ''}${query}`, { body: form, method: id ? 'PATCH' : 'POST' })
  const text = await saved.text()
  expect(saved.status, `saving the document answered ${saved.status}: ${text.slice(0, 300)}`).toBeLessThan(300)
  const doc = JSON.parse(text).doc
  const read = await fetch(`${url}/api/${collection}/${doc.id}`)
  return (await read.json()) as Record<string, any>
}

const TYPES: Record<string, string> = { gif: 'image/gif', jpeg: 'image/jpeg', png: 'image/png', tiff: 'image/tiff', webp: 'image/webp' }

/** The stored object is the file its document (or image size) describes. */
export async function expectStored(stored: Stored | undefined, doc: Record<string, any>) {
  expect(stored, `an object for ${doc.filename}`).toBeDefined()
  expect(stored!.bytes.length, `stored bytes of ${doc.filename}`).toBeGreaterThan(0)
  expect(stored!.bytes.length, `stored bytes of ${doc.filename} against its filesize`).toBe(doc.filesize)
  const meta = await sharp(stored!.bytes, { animated: true }).metadata()
  expect({ height: meta.pageHeight ?? meta.height, type: TYPES[meta.format!], width: meta.width }).toEqual({
    height: doc.height,
    type: doc.mimeType,
    width: doc.width,
  })
}

/** 200x200, the left half red and the right half blue. */
export const halves = () =>
  sharp({ create: { background: 'red', channels: 3, height: 200, width: 200 } }).composite([
    { input: { create: { background: 'blue', channels: 3, height: 200, width: 100 } }, left: 100, top: 0 },
  ])

/** The edits the admin sends when the editor crops `halves` to its right half. */
export const CROP_RIGHT =
  '?uploadEdits[crop][unit]=%25&uploadEdits[crop][x]=50&uploadEdits[crop][y]=0&uploadEdits[crop][width]=50&uploadEdits[crop][height]=100&uploadEdits[heightInPixels]=200&uploadEdits[widthInPixels]=100'

/** What the admin sends when the editor moves only the focal point: a crop of the whole image. */
export const CROP_NOTHING = CROP_RIGHT
  .replace('[x]=50', '[x]=0')
  .replace('[width]=50', '[width]=100')
  .replace('[widthInPixels]=100', '[widthInPixels]=200')

export async function expectOnlyBlue(bytes: Buffer) {
  const { channels } = await sharp(bytes).stats()
  expect(channels[2]!.min, 'the blue right half only').toBeGreaterThan(200)
  expect(channels[0]!.max, 'nothing of the red left half').toBeLessThan(60)
}
