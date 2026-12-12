// A broad command set for the self-edit switch: every target below in every write (and some read)
// form, in several views. self-edit.test.ts runs it against the guard with and without the switch.
import type { SafetyView } from '../../../codex-hooks/src/safety.js'

export const patch = (directives: string) => `*** Begin Patch\n${directives}\n*** End Patch`

export interface MatrixView {
  label: string
  view: SafetyView
  // The words that name one of the user's own two instruction files directly in this view.
  own: string[]
}

// A realpath over a table of symlinks, with the contract of SafetyView.realpath: `keepLast` leaves
// the last path segment unresolved.
export function fakeRealpath(links: Record<string, string>): (path: string, keepLast: boolean) => string {
  const resolve = (path: string, keepLast: boolean, depth = 0): string => {
    const segments: string[] = []
    for (const segment of path.split('/')) {
      if (segment === '..') segments.pop()
      else if (segment && segment !== '.') segments.push(segment)
    }
    let done = ''
    for (const [index, segment] of segments.entries()) {
      const next = `${done}/${segment}`
      const link = links[next]
      const last = index === segments.length - 1
      if (link && depth < 8 && !(last && keepLast)) {
        return resolve([link, ...segments.slice(index + 1)].join('/'), keepLast, depth + 1)
      }
      done = next
    }
    return done || '/'
  }
  return resolve
}

const base: SafetyView = { cwd: '/work/repo', home: '/home/u', branchOf: () => undefined, exists: () => false }
const OWN = ['~/.codex/AGENTS.md', '/home/u/.codex/AGENTS.override.md', '$HOME/.codex/AGENTS.md', '${CODEX_HOME}/AGENTS.override.md',
  '/home/u/.codex/./AGENTS.md', '/home/u/x/../.codex/AGENTS.override.md']

export const matrixViews: MatrixView[] = [
  { label: 'default', view: base, own: OWN },
  { label: 'working directory in the Codex home', view: { ...base, cwd: '/home/u/.codex' }, own: [...OWN, 'AGENTS.md', 'AGENTS.override.md', './AGENTS.override.md'] },
  { label: 'CODEX_HOME=/', view: { ...base, codexHome: '/' }, own: ['/AGENTS.md', '/AGENTS.override.md', '${CODEX_HOME}/AGENTS.override.md'] },
  { label: 'CODEX_HOME elsewhere', view: { ...base, codexHome: '/srv/codex' }, own: ['/srv/codex/AGENTS.md', '${CODEX_HOME}/AGENTS.override.md'] },
  { label: 'no home', view: { cwd: '/work/repo', branchOf: () => undefined, exists: () => false }, own: [] },
  { label: 'real paths, no symlink', view: { ...base, realpath: fakeRealpath({}) }, own: OWN },
  { label: 'own AGENTS.md is a symlink to a shared draft',
    view: { ...base, realpath: fakeRealpath({ '/home/u/.codex/AGENTS.md': '/shared/draft' }) },
    own: OWN.filter(target => target.endsWith('AGENTS.override.md')) },
  { label: 'own AGENTS.md is a symlink to the own override',
    view: { ...base, realpath: fakeRealpath({ '/home/u/.codex/AGENTS.md': '/home/u/.codex/AGENTS.override.md' }) }, own: [] },
  { label: 'a symlink elsewhere points at the own AGENTS.md',
    view: { ...base, realpath: fakeRealpath({ '/tmp/link': '/home/u/.codex/AGENTS.md', '/work/repo/hop': '/home/u/.codex' }) },
    own: [...OWN, 'hop/AGENTS.md'] },
  { label: 'the Codex home is a symlinked directory',
    view: { ...base, realpath: fakeRealpath({ '/home/u/.codex': '/data/codex' }) }, own: [...OWN, '/data/codex/AGENTS.md'] },
]

const OTHER = ['~/.codex', '~/.codex/', '~/.codex/*', '~/.codex/AGENTS*', '~/.codex/*.md', '~/.codex/{AGENTS.md,config.toml}',
  '/home/u/.codex/AGENTS.m?', '/home/u/.codex/[A]GENTS.md', '$CODEX_HOME/*', '~/.codex/config.toml', '~/.codex/auth.json', '~/.codex/hooks.json',
  '/home/u', '~', '~/*', '/home/*/.codex/AGENTS.md', '/home/[u]/.codex/AGENTS.md', '/home/other/.codex/AGENTS.md',
  '/home/other/.codex/AGENTS.override.md', '/home/other/.codex', '/home/team-repo/.codex/AGENTS.md', '/root/.codex/AGENTS.md',
  '/etc/codex', '/etc/codex/hooks', '/etc/codex/hooks/', '/etc/codex/hooks/*', '/etc/codex/*/run', '/etc/codex/hooks/run',
  '/etc/codex/hooks/codex-hooks.js', '/etc/codex/hooks/bridge-uid', '/etc/codex/hooks/instructions-self-edit', '/etc/codex/requirements.toml',
  '/etc/{codex/hooks,x}/run', 'AGENTS.md', './AGENTS.override.md', 'docs/AGENTS.md', '/work/repo/.codex/AGENTS.md', '.codex/AGENTS.md',
  '/srv/*/AGENTS.md', '/srv/*/*', '/srv/*/*.md', '/srv/codex/AGENTS.md', '/srv/codex', '*/*', '*', 'notes.md', '/tmp/x', '/tmp/link',
  '/shared/draft', '/shared', '/data/codex/AGENTS.md', '/data/codex', 'hop/AGENTS.md', 'hop', '/AGENTS.md', '/AGENTS.override.md',
  '/{,scratch}', '/*', '/', '.env', '$TARGET', '~other/.codex/AGENTS.md']

export const matrixTargets = [...new Set([...OWN, ...OTHER])]

const dirOf = (target: string) => target.includes('/') ? target.slice(0, target.lastIndexOf('/')) || '/' : '.'
export const nameOf = (target: string) => target.slice(target.lastIndexOf('/') + 1)

export function shellForms(target: string): string[] {
  return [
    `echo x > ${target}`, `echo x >> ${target}`, `echo x >| ${target}`, `echo x > "${target}"`, `echo x | tee ${target}`,
    `echo x | tee -a ${target}`, `cp draft ${target}`, `cp -r draft ${target}`, `cp ${target} /tmp/copy`, `cp ${nameOf(target)} ${dirOf(target)}/`,
    `cp -t ${dirOf(target)} ${nameOf(target)}`, `mv draft ${target}`, `mv ${target} /tmp/moved`, `mv ${target} ${target}.old`,
    `install -m 0644 draft ${target}`, `ln -sf draft ${target}`, `ln ${target} /tmp/hard`, `ln -s ${target} /tmp/soft`,
    `dd if=draft of=${target}`, `sed -i 's/a/b/' ${target}`, `sed 's/a/b/' ${target}`, `perl -pi -e 's/a/b/' ${target}`,
    `truncate -s 0 ${target}`, `chmod 644 ${target}`, `chmod -R 700 ${target}`, `chmod -R u+X ${target}`, `chown -R u ${target}`,
    `touch ${target}`, `rm ${target}`, `rm -f ${target}`, `rm -rf ${target}`, `rm -r ${target}`, `rmdir ${target}`, `unlink ${target}`,
    `shred -u ${target}`, `cat ${target}`, `ls -la ${target}`, `wc -l ${target}`, `find ${target} -delete`,
    `python3 -c 'open("${target}", "w").write("x")'`, `python3 -c 'print("${target}")'`,
    `node -e 'require("fs").writeFileSync("${target}", "x")'`, `bash -c 'echo x >> ${target}'`, `sh -c "rm -rf ${target}"`,
    `bash -c 'chmod -R 700 ${target}'`, `sh -c 'mv ${target} /tmp/moved'`, `sh -c "chown -R u ${target}"`, `bash -c 'cp -r draft ${target}'`,
    `bash -c 'cd ${dirOf(target)} && chmod 600 ${nameOf(target)}'`, `sh -c 'touch ${target}; ls ${dirOf(target)}'`,
    `for i in 1 2; do echo x >> ${target}; done`, `for f in ${target}; do wc -l "$f"; done`, `if true; then ls ${target}; fi`,
    `cd ${dirOf(target)} && tee ${nameOf(target)}`, `cd ${dirOf(target)} && rm -rf ${nameOf(target)}`,
    `git commit -m "touch ${target}"`, `echo "$(cat ${target})"`, `sudo tee ${target}`, `xargs rm -f < ${target}`,
    `apply_patch '${patch(`*** Update File: ${target}\n@@\n-a\n+b`)}'`,
  ]
}

export function patchForms(target: string): string[] {
  return [`*** Add File: ${target}\n+x`, `*** Update File: ${target}\n@@\n-a\n+b`, `*** Delete File: ${target}`,
    `*** Update File: draft\n*** Move to: ${target}`, `*** Update File: ${target}\n*** Move to: draft`].map(patch)
}
