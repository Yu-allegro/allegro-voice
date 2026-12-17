import { createRequire } from 'node:module'
import { expect, it } from 'vitest'

it('round trips preview file names and bytes in memory', () => {
  const Zip = createRequire(import.meta.url)('adm-zip')
  const archive = new Zip()
  const bytes = Buffer.from([0, 255, 13, 10])
  const name = 'Studio/≤‚ ‘.bin'
  archive.addFile(name, bytes)
  expect(new Zip(archive.toBuffer()).readFile(name)).toEqual(bytes)
})
