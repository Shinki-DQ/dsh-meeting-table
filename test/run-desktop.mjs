// Run with DSH Desktop's Electron in Node mode, anchored to its real ASAR.
import assert from 'node:assert/strict'
import { readdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'

assert.ok(process.versions.electron && process.env.DSH_INSTALL_DIR,
  'Run with DSH Desktop Electron and set DSH_INSTALL_DIR to the bundled @deepseek-ai/dsh directory')
const installed = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))
console.log(`Meeting Table Desktop suite: DSH ${installed('./package.json').version}`)
const files = await readdir(new URL('./', import.meta.url))
for (const file of files.filter(name => name.endsWith('.test.js')).sort()) {
  await import(new URL(file, import.meta.url))
}
