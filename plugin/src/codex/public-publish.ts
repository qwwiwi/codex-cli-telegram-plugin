// Exclusive publish of a small file (generation marker, hook proof) under its final name.

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type PublishStep = 'open' | 'write' | 'fsync' | 'link' | 'unlink' | 'dirsync'
/** Test seam: runs before each step with the path being written; throwing aborts the publish there. */
export type PublishFault = (step: PublishStep, tempPath: string) => void

export function publishExclusive(directory: string, name: string, bytes: string, check: () => void,
  fault: PublishFault = () => {}): void {
  const final = join(directory, name)
  check()
  fault('open', final)
  fault('write', final)
  writeFileSync(final, bytes, { flag: 'wx', mode: 0o600 })
}
