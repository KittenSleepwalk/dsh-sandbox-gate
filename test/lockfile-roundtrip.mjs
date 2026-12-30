import fs from 'node:fs'
import { upsertLockfileImporter } from '../lib/offline-install.js'

const file = process.env.DSH_GATE_LOCKFILE || ''
if (!file) {
  console.log('SKIP: set DSH_GATE_LOCKFILE to a profile pnpm-lock.yaml to run this round-trip test')
  process.exit(0)
}
if (!fs.existsSync(file)) {
  console.log('SKIP: lockfile not found:', file)
  process.exit(0)
}
const text = fs.readFileSync(file, 'utf8')
const link = 'D:/example/DSH-SandBox/@kittensleepwalk/dsh-sandbox-gate'
const entry = [
  "      '@kittensleepwalk/dsh-sandbox-gate':",
  `        specifier: link:${link}`,
  '        version: link:../../../@kittensleepwalk/dsh-sandbox-gate',
].join('\n')
if (!text.includes(entry)) {
  console.log('SKIP: lockfile does not carry the exact entry (format or link path differs)')
  process.exit(0)
}
const stripped = text.replace(entry + '\n', '')
const again = upsertLockfileImporter(stripped, {
  name: '@kittensleepwalk/dsh-sandbox-gate',
  specifier: `link:${link}`,
  version: 'link:../../../@kittensleepwalk/dsh-sandbox-gate',
})
const ok = again === text
console.log('round-trip identical:', ok)
if (!ok) {
  const a = text.split('\n')
  const b = (again || '').split('\n')
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if (a[i] !== b[i]) {
      console.log('first diff at line', i + 1, JSON.stringify({ expected: a[i], actual: b[i] }))
      break
    }
  }
  process.exitCode = 1
}
