import { userInfo } from 'node:os'

export function invokingHome(env: Record<string, string | undefined>): string {
  if (env.HOME) return env.HOME
  const uid = process.getuid?.()
  // userInfo looks up the effective uid, which is normally also the real uid.
  if (uid === process.geteuid?.()) return userInfo().homedir

  const result = Bun.spawnSync(['/usr/bin/getent', 'passwd', String(uid)], {
    stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', env: { PATH: '/usr/bin:/bin', LANG: 'C' },
  })
  const home = result.stdout.toString().split(':')[5]
  if (result.exitCode !== 0 || !home) throw new Error(`Could not find the passwd home for uid ${uid}`)
  return home
}
