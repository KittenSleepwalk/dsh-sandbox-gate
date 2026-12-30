import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { checkLocalRegistration, repairLocalRegistration } from '../lib/registration.js'

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value, null, 2))
}

function fixture(options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-registration-'))
  const profileDir = path.join(root, 'profile')
  const stage = path.join(root, 'plugin-stage')
  fs.mkdirSync(profileDir, { recursive: true })
  const tgz = path.join(profileDir, 'plugin.tgz')
  fs.writeFileSync(tgz, 'not-a-real-tarball')

  const name = options.name || '@acme/plugin'
  const pkg = {
    name: 'fixture-profile',
    private: true,
    dependencies: {
      [name]: `file:${path.basename(tgz)}`,
      'left-pad': '^1.0.0',
    },
    dsh: { profile: { bundles: [name] } },
  }
  writeJson(path.join(profileDir, 'package.json'), pkg)

  if (options.withInstalled !== false) {
    writeJson(path.join(profileDir, 'node_modules', ...name.split('/'), 'package.json'), {
      name,
      version: '9.9.9',
      dsh: { bundle: true },
    })
  }

  const config = {
    hostProfileDir: profileDir,
    hostDshHome: path.join(root, 'dsh-home'),
    offlineStageDir: stage,
  }
  const paths = {
    backup: path.join(root, 'backups'),
    logs: path.join(root, 'logs'),
    hostInventory: null,
    coreDir: () => path.join(root, 'no-core'),
  }
  return { root, profileDir, stage, name, config, paths, tgz }
}

{
  const f = fixture()
  const check = checkLocalRegistration(f.config)
  assert.equal(check.ok, false)
  assert.equal(check.issues.length, 1, JSON.stringify(check.issues))
  assert.equal(check.issues[0].code, 'ORPHAN_PRONE_LOCAL_DEP')
  assert.equal(check.issues[0].targetKind, 'file')
  assert.equal(check.issues[0].recoverable, true)

  const repaired = repairLocalRegistration(f.config, f.paths)
  assert.equal(repaired.ok, true, JSON.stringify(repaired))
  assert.equal(repaired.changed, true)
  assert.equal(repaired.repaired.length, 1)
  assert.equal(repaired.repaired[0].to.startsWith('link:'), true)

  const pkg = JSON.parse(fs.readFileSync(path.join(f.profileDir, 'package.json'), 'utf8'))
  assert.equal(pkg.dependencies[f.name].startsWith('link:'), true)
  assert.equal(pkg.dependencies['left-pad'], '^1.0.0')
  assert.equal(pkg.dsh.profile.bundles.includes(f.name), true)

  const target = path.resolve(f.profileDir, pkg.dependencies[f.name].slice('link:'.length))
  assert.equal(fs.statSync(target).isDirectory(), true)
  assert.equal(fs.realpathSync(path.join(f.profileDir, 'node_modules', ...f.name.split('/'))), fs.realpathSync(target))
  assert.equal(checkLocalRegistration(f.config).ok, true)

  const again = repairLocalRegistration(f.config, f.paths)
  assert.equal(again.changed, false)
}

{
  const f = fixture({ name: '@acme/missing', withInstalled: false })
  const check = checkLocalRegistration(f.config)
  assert.equal(check.ok, false)
  assert.equal(check.issues[0].recoverable, false)
  assert.equal(check.issues[0].targetKind, 'file')

  const repaired = repairLocalRegistration(f.config, f.paths)
  assert.equal(repaired.ok, false)
  assert.equal(repaired.changed, false)
  assert.equal(repaired.failed.length, 1)
  const pkg = JSON.parse(fs.readFileSync(path.join(f.profileDir, 'package.json'), 'utf8'))
  assert.equal(pkg.dependencies[f.name].startsWith('file:'), true)
}

console.log('registration.smoke: ok')
