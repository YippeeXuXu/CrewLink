// Process isolation returns native ONNX arenas to the OS even when malloc retains them.
import { loadExtractor, embedWith } from './embedding-local.js'

let pipeline
// Parent exit can also race a reply. Bypass ONNX static destructors in either case.
function terminate() {
  process.kill(process.pid, 'SIGKILL')
}
process.once('disconnect', terminate)
process.on('message', async ({ id, modelDir, model, texts }) => {
  let reply
  try {
    pipeline ??= loadExtractor({ modelDir, model })
    reply = { id, vectors: await embedWith(await pipeline, texts) }
  } catch {
    reply = { id, failed: true }
  }
  process.send(reply, error => { if (error) terminate() })
})
