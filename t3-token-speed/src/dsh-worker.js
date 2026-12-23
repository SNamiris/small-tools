import { createLogReader } from './dsh-log.js'

self.onmessage = async ({ data: { url, sessionId, inheritedEventCount } }) => {
  try {
    const response = await fetch(url, { cache: 'no-store', redirect: 'error', credentials: 'omit' })
    if (response.status !== 200) throw new Error()
    const reader = createLogReader(sessionId, inheritedEventCount)
    let size = 0
    for await (const chunk of response.body) {
      size += chunk.byteLength
      if (size > 16 * 1024 * 1024) throw new Error()
      reader.push(chunk, false)
    }
    reader.push(new Uint8Array(), true)
    self.postMessage(reader.result())
  } catch {
    self.postMessage(null)
  }
}
