// Vercel Blob's HTTP API, as far as @vercel/blob uses it here, and a browser that uploads through the adapter's route.
import { upload } from '@vercel/blob/client'

import { saveDocument, serve, type Store } from './harness.js'

export const TOKEN = 'vercel_blob_rw_verify_secret'

export async function startVercelBlob() {
  const store: Store = new Map()
  const api = await serve(({ body, headers, method, url }) => {
    const base = `http://${headers.get('host')}`
    const describe = (key: string) => {
      const object = store.get(key)!
      return {
        cacheControl: 'public',
        contentDisposition: 'inline',
        contentType: object.type,
        downloadUrl: `${base}/${key}?download=1`,
        etag: `"${key}"`,
        pathname: key,
        size: object.bytes.length,
        uploadedAt: new Date().toISOString(),
        url: `${base}/${key}`,
      }
    }
    const keyOf = (blob: string) => decodeURIComponent(blob.replace(/^https?:\/\/[^/]+/, '').replace(/^\//, ''))

    if (method === 'PUT') {
      let key = url.searchParams.get('pathname')!
      if (headers.get('x-add-random-suffix') === '1') {
        const dot = key.lastIndexOf('.')
        key = `${key.slice(0, dot)}-${Math.random().toString(36).slice(2, 12)}${key.slice(dot)}`
      }
      store.set(key, {
        by: headers.get('authorization')!.includes('_client_') ? 'browser' : 'server',
        bytes: body,
        type: headers.get('x-content-type') ?? 'application/octet-stream',
      })
      return { body: describe(key) }
    }
    if (method === 'POST' && url.pathname === '/delete') {
      ;(JSON.parse(body.toString()).urls as string[]).forEach((blob) => store.delete(keyOf(blob)))
      return { body: {} }
    }
    if (method === 'GET' && url.searchParams.has('url')) {
      const key = keyOf(url.searchParams.get('url')!)
      return store.has(key) ? { body: describe(key) } : { body: { error: { code: 'not_found' } }, status: 404 }
    }
    if (method === 'GET' && url.pathname === '/') {
      return { body: { blobs: [...store.keys()].map(describe), hasMore: false } }
    }
    const object = store.get(keyOf(url.pathname))
    return object ? { body: object.bytes, headers: { 'content-type': object.type } } : { status: 404 }
  })
  process.env.VERCEL_BLOB_API_URL = api.url
  process.env.STORAGE_VERCEL_BLOB_BASE_URL = api.url
  process.env.VERCEL_BLOB_CALLBACK_URL = api.url
  return store
}

/** Uploads as the admin's upload handler does: ask for a key, send the bytes to the store, save the document. */
export async function clientUpload({ id, bytes, collection, filename, mimeType, query, url }: { bytes: Buffer; collection: string; filename: string; id?: number | string; mimeType: string; query?: string; url: string }) {
  const route = `${url}/api/vercel-blob-client-upload-route`
  const issued = await fetch(`${route}?issue-client-upload=1`, {
    body: JSON.stringify({ collectionSlug: collection, filename, mimeType }),
    headers: { 'content-type': 'application/json' },
    method: 'POST',
  }).then((res) => res.json())
  await upload(issued.pathname, new Blob([new Uint8Array(bytes)], { type: mimeType }), {
    access: 'public',
    clientPayload: JSON.stringify({ collectionSlug: collection, mimeType, signedReceipt: issued.clientUploadContext.signedReceipt }),
    contentType: mimeType,
    handleUploadUrl: route,
  })
  const { prefix, signedReceipt } = issued.clientUploadContext
  return saveDocument({
    id,
    clientUploadContext: { prefix, signedReceipt },
    collection,
    filename: issued.filename,
    mimeType,
    query,
    size: bytes.length,
    url,
  })
}

/** The object a document's filename stands for. */
export const objectOf = (store: Store, filename: string) =>
  [...store].find(([key]) => key === filename || key.endsWith(`/${filename}`))?.[1]
