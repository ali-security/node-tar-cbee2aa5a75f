'use strict'

const t = require('tap')
const nock = require('nock')
const x = require('../lib/extract.js')
const Pax = require('../lib/pax.js')
const makeTar = require('./make-tar.js')
const zlib = require('zlib')
const path = require('path')
const fs = require('fs')
const extractdir = path.resolve(__dirname, 'fixtures/extract')
const tars = path.resolve(__dirname, 'fixtures/tars')
const mkdirp = require('mkdirp')
const { promisify } = require('util')
const rimraf = promisify(require('rimraf'))
const mutateFS = require('mutate-fs')
const pipeline = promisify(require('stream').pipeline)
const http = require('http')

const tnock = (t, host, opts) => {
  nock.disableNetConnect()
  const server = nock(host, opts)
  t.teardown(function () {
    nock.enableNetConnect()
    server.done()
  })
  return server
}

t.teardown(_ => rimraf(extractdir))

t.test('basic extracting', t => {
  const file = path.resolve(tars, 'utf8.tar')
  const dir = path.resolve(extractdir, 'basic')

  t.beforeEach(async () => {
    await rimraf(dir)
    await mkdirp(dir)
  })

  const check = async t => {
    fs.lstatSync(dir + '/Ω.txt')
    fs.lstatSync(dir + '/🌟.txt')
    t.throws(_ => fs.lstatSync(dir + '/long-path/r/e/a/l/l/y/-/d/e/e/p/-' +
                               '/f/o/l/d/e/r/-/p/a/t/h/Ω.txt'))

    await rimraf(dir)
    t.end()
  }

  const files = ['🌟.txt', 'Ω.txt']
  t.test('sync', t => {
    x({ file: file, sync: true, C: dir }, files)
    return check(t)
  })

  t.test('async promisey', t => {
    return x({ file: file, cwd: dir }, files).then(_ => check(t))
  })

  t.test('async cb', t => {
    return x({ file: file, cwd: dir }, files, er => {
      if (er) {
        throw er
      }
      return check(t)
    })
  })

  t.end()
})

t.test('ensure an open stream is not prematuraly closed', t => {
  t.plan(1)

  const file = path.resolve(tars, 'long-paths.tar')
  const dir = path.resolve(extractdir, 'basic-with-stream')

  t.beforeEach(async () => {
    await rimraf(dir)
    await mkdirp(dir)
  })

  const check = async t => {
    t.ok(fs.lstatSync(dir + '/long-path'))
    await rimraf(dir)
    t.end()
  }

  t.test('async promisey', t => {
    const stream = fs.createReadStream(file, {
      highWaterMark: 1,
    })
    pipeline(
      stream,
      x({ cwd: dir })
    ).then(_ => check(t))
  })

  t.end()
})

t.test('ensure an open stream is not prematuraly closed http', t => {
  t.plan(1)

  const file = path.resolve(tars, 'long-paths.tar')
  const dir = path.resolve(extractdir, 'basic-with-stream-http')

  t.beforeEach(async () => {
    await rimraf(dir)
    await mkdirp(dir)
  })

  const check = async t => {
    t.ok(fs.lstatSync(dir + '/long-path'))
    await rimraf(dir)
    t.end()
  }

  t.test('async promisey', t => {
    tnock(t, 'http://codeload.github.com/')
      .get('/npm/node-tar/tar.gz/main')
      .delay(250)
      .reply(200, () => fs.createReadStream(file))

    http.get('http://codeload.github.com/npm/node-tar/tar.gz/main', (stream) => {
      return pipeline(
        stream,
        x({ cwd: dir })
      ).then(_ => check(t))
    })
  })

  t.end()
})

t.test('file list and filter', t => {
  const file = path.resolve(tars, 'utf8.tar')
  const dir = path.resolve(extractdir, 'filter')

  t.beforeEach(async () => {
    await rimraf(dir)
    await mkdirp(dir)
  })

  const check = async t => {
    fs.lstatSync(dir + '/Ω.txt')
    t.throws(_ => fs.lstatSync(dir + '/🌟.txt'))
    t.throws(_ => fs.lstatSync(dir + '/long-path/r/e/a/l/l/y/-/d/e/e/p/-' +
                               '/f/o/l/d/e/r/-/p/a/t/h/Ω.txt'))

    await rimraf(dir)
    t.end()
  }

  const filter = path => path === 'Ω.txt'

  t.test('sync', t => {
    x({ filter: filter, file: file, sync: true, C: dir }, ['🌟.txt', 'Ω.txt'])
    return check(t)
  })

  t.test('async promisey', t => {
    return x({ filter: filter, file: file, cwd: dir }, ['🌟.txt', 'Ω.txt']).then(_ => {
      return check(t)
    })
  })

  t.test('async cb', t => {
    return x({ filter: filter, file: file, cwd: dir }, ['🌟.txt', 'Ω.txt'], er => {
      if (er) {
        throw er
      }
      return check(t)
    })
  })

  t.end()
})

t.test('no file list', t => {
  const file = path.resolve(tars, 'body-byte-counts.tar')
  const dir = path.resolve(extractdir, 'no-list')

  t.beforeEach(async () => {
    await rimraf(dir)
    await mkdirp(dir)
  })

  const check = async t => {
    t.equal(fs.lstatSync(path.resolve(dir, '1024-bytes.txt')).size, 1024)
    t.equal(fs.lstatSync(path.resolve(dir, '512-bytes.txt')).size, 512)
    t.equal(fs.lstatSync(path.resolve(dir, 'one-byte.txt')).size, 1)
    t.equal(fs.lstatSync(path.resolve(dir, 'zero-byte.txt')).size, 0)
    await rimraf(dir)
    t.end()
  }

  t.test('sync', t => {
    x({ file: file, sync: true, C: dir })
    return check(t)
  })

  t.test('async promisey', t => {
    return x({ file: file, cwd: dir }).then(_ => {
      return check(t)
    })
  })

  t.test('async cb', t => {
    return x({ file: file, cwd: dir }, er => {
      if (er) {
        throw er
      }
      return check(t)
    })
  })

  t.end()
})

t.test('read in itty bits', t => {
  const maxReadSize = 1000
  const file = path.resolve(tars, 'body-byte-counts.tar')
  const dir = path.resolve(extractdir, 'no-list')

  t.beforeEach(async () => {
    await rimraf(dir)
    await mkdirp(dir)
  })

  const check = async t => {
    t.equal(fs.lstatSync(path.resolve(dir, '1024-bytes.txt')).size, 1024)
    t.equal(fs.lstatSync(path.resolve(dir, '512-bytes.txt')).size, 512)
    t.equal(fs.lstatSync(path.resolve(dir, 'one-byte.txt')).size, 1)
    t.equal(fs.lstatSync(path.resolve(dir, 'zero-byte.txt')).size, 0)
    await rimraf(dir)
    t.end()
  }

  t.test('sync', t => {
    x({ file: file, sync: true, C: dir, maxReadSize: maxReadSize })
    return check(t)
  })

  t.test('async promisey', t => {
    return x({ file: file, cwd: dir, maxReadSize: maxReadSize }).then(_ => {
      return check(t)
    })
  })

  t.test('async cb', t => {
    return x({ file: file, cwd: dir, maxReadSize: maxReadSize }, er => {
      if (er) {
        throw er
      }
      return check(t)
    })
  })

  t.end()
})

t.test('bad calls', t => {
  t.throws(_ => x(_ => _))
  t.throws(_ => x({ sync: true }, _ => _))
  t.throws(_ => x({ sync: true }, [], _ => _))
  t.end()
})

t.test('no file', t => {
  const Unpack = require('../lib/unpack.js')
  t.type(x(), Unpack)
  t.type(x(['asdf']), Unpack)
  t.type(x({ sync: true }), Unpack.Sync)
  t.end()
})

t.test('nonexistent', t => {
  t.throws(_ => x({ sync: true, file: 'does not exist' }))
  x({ file: 'does not exist' }).catch(_ => t.end())
})

t.test('read fail', t => {
  const poop = new Error('poop')
  t.teardown(mutateFS.fail('read', poop))

  t.throws(_ => x({ maxReadSize: 10, sync: true, file: __filename }), poop)
  t.end()
})

t.test('sync gzip error edge case test', async t => {
  const file = path.resolve(__dirname, 'fixtures/sync-gzip-fail.tgz')
  const dir = path.resolve(__dirname, 'sync-gzip-fail')
  const cwd = process.cwd()
  await mkdirp(dir + '/x')
  process.chdir(dir)
  t.teardown(async () => {
    process.chdir(cwd)
    await rimraf(dir)
  })

  x({
    sync: true,
    file: file,
    onwarn: (c, m, er) => {
      throw er
    },
  })

  t.same(fs.readdirSync(dir + '/x').sort(),
    ['1', '10', '2', '3', '4', '5', '6', '7', '8', '9'])

  t.end()
})

t.test('brotli', async t => {
  const file = path.resolve(__dirname, 'fixtures/example.tbr')
  const dir = path.resolve(__dirname, 'brotli')

  t.beforeEach(async () => {
    await mkdirp(dir)
  })

  t.afterEach(async () => {
    await rimraf(dir)
  })

  t.test('fails if unknown file extension', async t => {
    const filename = path.resolve(__dirname, 'brotli/example.unknown')
    const f = fs.openSync(filename, 'a')
    fs.closeSync(f)

    const expect = new Error('TAR_BAD_ARCHIVE: Unrecognized archive format')

    t.throws(_ => x({ sync: true, file: filename }), expect)
  })

  t.test('succeeds based on file extension', t => {
    x({ sync: true, file: file, C: dir })

    t.same(fs.readdirSync(dir + '/x').sort(),
      ['1', '10', '2', '3', '4', '5', '6', '7', '8', '9'])
    t.end()
  })

  t.test('succeeds when passed explicit option', t => {
    x({ sync: true, file: file, C: dir, brotli: true })

    t.same(fs.readdirSync(dir + '/x').sort(),
      ['1', '10', '2', '3', '4', '5', '6', '7', '8', '9'])
    t.end()
  })
})

// A PAX header entry with a numeric-looking path (e.g. "12345") must be
// extracted as a file named "12345", not crash or skip, in strict and non-strict.
const makePaxExtractData = (paxName, entryName) => {
  const paxHeader = new Pax({ path: paxName, size: '12345\n'.length }, false)
  const paxData = paxHeader.encode()
  return makeTar([
    paxData,
    {
      type: 'File',
      path: entryName,
      mode: 0o755,
      ctime: new Date('2000-01-01T00:00:00.000Z'),
      mtime: new Date('2000-01-01T00:00:00.000Z'),
      size: '12345\n'.length,
    },
    '12345\n',
    '',
    '',
  ])
}

for (const strict of [true, false]) {
  for (const paxName of ['12345', 'abcde']) {
    for (const entryName of ['12345', 'abcde']) {
      const label = `numeric pax/entry name discernment strict=${strict} paxName=${paxName} entryName=${entryName}`
      const data = makePaxExtractData(paxName, entryName)

      t.test(label + ' sync', t => {
        const dir = t.testdir({ tarFile: data })
        x({ strict, sync: true, cwd: dir, file: dir + '/tarFile' })
        t.equal(fs.readFileSync(dir + '/' + paxName, 'utf8'), '12345\n')
        t.end()
      })

      t.test(label + ' async', t => {
        const dir = t.testdir({ tarFile: data })
        x({ strict, cwd: dir, file: dir + '/tarFile' }).then(() => {
          t.equal(fs.readFileSync(dir + '/' + paxName, 'utf8'), '12345\n')
          t.end()
        })
      })
    }
  }
}
t.test('max decompression ratio', async t => {
  const makeCompressedBomb = () => {
    const payload = Buffer.alloc(8 * 1024 * 1024)
    return zlib.gzipSync(
      makeTar([
        {
          path: 'bomb',
          size: payload.length,
          type: 'File',
        },
        payload,
        '',
        '',
      ]),
    )
  }
  const bomb = makeCompressedBomb()
  const file = path.resolve(extractdir, 'bomb.tgz')

  await mkdirp(extractdir)
  fs.writeFileSync(file, bomb)
  t.teardown(() => rimraf(file))

  t.test('file extraction aborts by default', {
    saveFixture: process.platform === 'win32',
  }, async t => {
    const cwd = t.testdir({})
    t.throws(
      () => x({ sync: true, file, cwd }),
      {
        tarCode: 'TAR_ABORT',
        recoverable: false,
        message: /max decompression ratio exceeded/,
      },
      'sync throws',
    )
    await t.rejects(x({ file, cwd }), {
      tarCode: 'TAR_ABORT',
      recoverable: false,
      message: /max decompression ratio exceeded/,
    })
  })

  t.test('file extraction can disable the limit explicitly', async t => {
    const cwd = t.testdir({})
    await x({
      file,
      cwd,
      maxDecompressionRatio: Infinity,
    })
    t.equal(fs.statSync(path.resolve(cwd, 'bomb')).size, 8 * 1024 * 1024)
  })

  t.end()
})

t.test('files filter looks at each parent directory', t => {
  const filter = x({ cwd: extractdir }, ['x', '/abs/dir', 'p//q']).filter
  t.equal(filter('x/y', {}), true)
  const deep = 'a/'.repeat(150) + 'b'
  t.equal(filter('x/' + deep, {}), true)
  t.equal(filter('/abs/dir/' + deep, {}), true)
  t.equal(filter('y/' + deep, {}), false)
  t.equal(filter('/abs/' + deep, {}), false)
  t.equal(filter('p//q/r', {}), true)
  t.equal(filter('p/q/r', {}), false)
  t.end()
})

t.test('files filter of a very long path is fast', t => {
  const filter = x({ cwd: extractdir }, ['x']).filter
  const long = 'a/'.repeat(500000)
  t.equal(filter('x/' + long + 'b', {}), true)
  t.equal(filter('y/' + long + 'b', {}), false)
  t.equal(filter('/x/' + long + 'b', {}), false)
  t.end()
})

// GHSA-r292-9mhp-454m / CVE-2026-73566: the files filter must not
// recurse once per path segment
t.test('GHSA-r292-9mhp-454m: deep path does not overflow stack', t => {
  const dir = t.testdir({})

  // A plain ustar header can only carry ~255 bytes of path, so keep the
  // segments short enough that the whole path survives the encoding.
  const deepPath = Array.from({ length: 45 }, (_, i) => 'x' + i).join('/')
  const data = makeTar([
    { path: deepPath, type: 'File', size: 0 },
    '',
    '',
  ])

  const ignored = []
  // Pass a files filter that does NOT include deepPath, so the filter
  // has to look at every parent directory of it.
  const u = x(
    { cwd: dir },
    ['some/other/path']
  )
  u.on('ignoredEntry', e => ignored.push(e.path))
  u.on('error', er => {
    throw er
  })
  u.on('close', () => {
    // deepPath was not in the files list, nothing extracted
    t.same(fs.readdirSync(dir), [], 'no files extracted for unmatched deep path')
    t.same(ignored, [deepPath], 'full deep path reached the filter')
    t.end()
  })
  u.end(data)
})

t.test('CVE-2026-73566: GNU long path with 100000 segments', t => {
  const dir = t.testdir({})

  // far deeper than the call stack can recurse, well under maxMetaEntrySize
  const deepPath = 'x/'.repeat(99999) + 'x'
  const size = Buffer.byteLength(deepPath)
  const body = Buffer.alloc(Math.ceil(size / 512) * 512)
  body.write(deepPath)
  // the long body of the NextFileHasLongPath ('L') meta entry is passed
  // through as a padded Buffer chunk
  const data = makeTar([
    { path: '././@LongLink', type: 'NextFileHasLongPath', size },
    body,
    { path: 'placeholder', type: 'File', size: 0 },
    { path: 'some/dir/', type: 'Directory', mode: 0o755 },
    { path: 'some/dir/a/b/c.txt', type: 'File', size: 0, mode: 0o644 },
    { path: 'other/file.txt', type: 'File', size: 0, mode: 0o644 },
    '',
    '',
  ])

  const ignored = []
  const u = x({ cwd: dir }, ['some/dir'])
  u.on('ignoredEntry', e => ignored.push(e.path))
  u.on('close', () => {
    t.equal(ignored.length, 2, 'two entries ignored')
    t.equal(ignored[0].length, deepPath.length, 'long path applied to entry')
    t.ok(ignored[0] === deepPath, 'deep unmatched path filtered out')
    t.equal(ignored[1], 'other/file.txt', 'unselected sibling filtered out')
    t.same(fs.readdirSync(dir), ['some'], 'only the selected tree extracted')
    t.ok(fs.statSync(path.resolve(dir, 'some/dir/a/b/c.txt')).isFile(),
      'selected dir and its children still extracted after the deep entry')
    t.end()
  })
  try {
    u.end(data)
  } catch (er) {
    t.fail('extraction threw: ' + er.name + ': ' + er.message)
    t.end()
  }
})

t.test('CVE-2026-73566: files filter does not recurse on deep paths', t => {
  const deepPath = 'x/'.repeat(99999) + 'x'
  const u = x({ cwd: extractdir }, ['some/other/path'])
  let ret
  t.doesNotThrow(() => {
    ret = u.filter(deepPath, {})
  }, 'deep path does not overflow the stack')
  t.equal(ret, false, 'deep unmatched path is not selected')

  // nesting of any depth below a selected dir is still selected
  const within = x({ cwd: extractdir }, ['some/dir'])
  t.equal(within.filter('some/dir' + '/y'.repeat(150), {}), true,
    '150 levels below a selected dir is selected')
  t.equal(within.filter('some/dir/' + deepPath, {}), true,
    '100000 levels below a selected dir is selected')
  t.equal(within.filter('some/other', {}), false,
    'unselected shallow path is not selected')
  t.end()
})
