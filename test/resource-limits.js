'use strict'
// A small archive must not use memory or CPU without limit, stop
// the extraction, or crash the process. GHSA-343g-5v7x-x325.
const t = require('tap')
const fs = require('fs')
const Header = require('../lib/header.js')
const Unpack = require('../lib/unpack.js')
const UnpackSync = Unpack.Sync

const ent = (h, body = '') => {
  const data = Buffer.from(body)
  const block = Buffer.alloc(512)
  new Header({ mode: 0o644, ...h, size: data.length }).encode(block, 0)
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512)
  return Buffer.concat([block, data, pad])
}
const longLink = name =>
  ent(
    { path: '././@LongLink', type: 'NextFileHasLongLinkpath' },
    name + '\0'
  )
const EOA = Buffer.alloc(1024)

const unpack = (t, chunks, sync, opt = {}) =>
  new Promise((res, rej) => {
    const cwd = t.testdir()
    const warnings = []
    // fail the test instead of hanging if the extraction never ends
    const timer = setTimeout(() => {
      rej(new Error('extraction did not end'))
    }, 10000)
    const fail = er => {
      clearTimeout(timer)
      rej(er)
    }
    const u = new (sync ? UnpackSync : Unpack)({
      cwd,
      ...opt,
      onwarn: (code, message) => {
        warnings.push([code, String(message)])
      },
    })
    u.on('error', fail)
    u.on('end', () => {
      clearTimeout(timer)
      res({ cwd, warnings })
    })
    try {
      u.end(Buffer.concat([...chunks, EOA]))
    } catch (er) {
      fail(er)
    }
  })

for (const sync of [false, true]) {
  t.test(sync ? 'sync' : 'async', async t => {
    t.test('reject a linkpath that is too deep', async t => {
      const { cwd, warnings } = await unpack(
        t,
        [
          longLink('a/'.repeat(1024) + 'x'),
          ent({ path: 'ln', type: 'SymbolicLink', linkpath: 'p' }),
        ],
        sync
      )
      t.strictSame(warnings, [
        ['TAR_ENTRY_ERROR', 'linkpath excessively deep'],
      ])
      t.strictSame(fs.readdirSync(cwd), [])
    })
  })
}
