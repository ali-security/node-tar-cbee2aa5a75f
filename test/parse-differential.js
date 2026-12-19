'use strict'
// The parser must read an archive in the same way as other tar
// programs, so that a check of the archive with one tool holds for
// the other. These cases come from security reports.
const t = require('tap')
const fs = require('fs')
const { resolve } = require('path')
const create = require('../lib/create.js')
const Header = require('../lib/header.js')
const list = require('../lib/list.js')
const Parser = require('../lib/parse.js')
const Pax = require('../lib/pax.js')

const hdr = h => {
  const block = Buffer.alloc(512)
  new Header(Object.assign({ mode: 0o644, size: 0, uid: 501 }, h))
    .encode(block)
  return block
}
const pad = data =>
  Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)])
const ent = (h, body) => {
  const data = Buffer.from(body || '')
  return Buffer.concat([hdr(Object.assign({ size: data.length }, h)), pad(data)])
}
const file = (path, body) => ent({ path, type: 'File' }, body)
// One PAX record: "<length> <key>=<value>\n"
const rec = (k, v) => {
  const tail = Buffer.from(` ${k}=${v}\n`)
  let n = tail.length + 1
  while (String(n).length + tail.length !== n) {
    n = String(n).length + tail.length
  }
  return Buffer.concat([Buffer.from(String(n)), tail])
}
const pax = (kv, global) =>
  ent(
    {
      path: 'PaxHeader/p',
      type: global ? 'GlobalExtendedHeader' : 'ExtendedHeader',
    },
    Buffer.concat(kv.map(([k, v]) => rec(k, v)))
  )
const longPath = name =>
  ent({ path: '././@LongLink', type: 'NextFileHasLongPath' }, name + '\0')
const longLink = name =>
  ent(
    { path: '././@LongLink', type: 'NextFileHasLongLinkpath' },
    name + '\0'
  )
const EOA = Buffer.alloc(1024)

const parse = (chunks, strict) =>
  new Promise((res, rej) => {
    const entries = []
    const warnings = []
    const p = new Parser({
      strict: !!strict,
      onwarn: (code, message) => {
        warnings.push([code, String(message)])
      },
      onentry: e => {
        entries.push({
          path: e.path,
          size: e.size,
          linkpath: e.linkpath,
          uid: e.uid,
          mtime: e.mtime,
        })
        e.resume()
      },
    })
    p.on('error', rej)
    p.on('end', () => res({ entries, warnings }))
    p.end(Buffer.concat(chunks.concat([EOA])))
  })
const paths = chunks => parse(chunks).then(r => r.entries.map(e => e.path))

const match = (t, entries, expect) => {
  t.equal(entries.length, expect.length, 'entry count')
  expect.forEach((e, i) => {
    Object.keys(e).forEach(k => {
      const actual = entries[i] ? entries[i][k] : undefined
      if (e[k] instanceof Date) {
        t.equal(actual instanceof Date ? actual.getTime() : actual,
          e[k].getTime(), `entry ${i} ${k}`)
      } else {
        t.equal(actual, e[k], `entry ${i} ${k}`)
      }
    })
  })
}

t.test('pending PAX fields apply to the next file entry only', t => {
  t.test('PAX size=0 does not change a GNU long name entry', async t => {
    t.same(
      await paths([
        pax([['size', '0']]),
        hdr({
          path: '././@LongLink',
          type: 'NextFileHasLongPath',
          size: 512,
        }),
        hdr({ path: 'payload-only.txt', type: 'File' }),
        file('real.txt'),
      ]),
      ['payload-only.txt']
    )
  })

  t.test('a large PAX size does not drop a GNU long name', async t => {
    const size = 1024 * 1024 + 1
    const { entries } = await parse([
      pax([['size', String(size)]]),
      longPath('long-name.txt'),
      file('raw-name.txt', 'a'.repeat(size)),
    ])
    match(t, entries, [{ path: 'long-name.txt', size }])
  })

  t.test('a large PAX size does not drop a PAX header', async t => {
    const size = 1024 * 1024 + 1
    const { entries } = await parse([
      pax([['size', String(size)]]),
      pax([['path', 'pax-name.txt']]),
      file('raw-name.txt', 'a'.repeat(size)),
    ])
    match(t, entries, [{ path: 'pax-name.txt', size }])
  })

  t.test('a large PAX size does not drop a global PAX header', async t => {
    const size = 1024 * 1024 + 1
    const { entries } = await parse([
      pax([['size', String(size)]]),
      pax([['uid', '7']], true),
      file('f', 'a'.repeat(size)),
    ])
    match(t, entries, [{ path: 'f', size, uid: 7 }])
  })

  t.test('a large PAX size does not drop a GNU long linkpath', async t => {
    const size = 1024 * 1024 + 1
    const { entries } = await parse([
      pax([['size', String(size)]]),
      longLink('long-link'),
      ent({ path: 'l', type: 'SymbolicLink', linkpath: 'x' },
        'a'.repeat(size)),
    ])
    match(t, entries, [{ path: 'l', linkpath: 'long-link' }])
  })

  for (const type of [
    'ExtendedHeader',
    'GlobalExtendedHeader',
    'NextFileHasLongLinkpath',
  ]) {
    t.test(`PAX size=0 does not change a ${type} entry`, async t => {
      t.same(
        await paths([
          pax([['size', '0']]),
          hdr({ path: 'meta', type, size: 512 }),
          // The body of the meta entry. It is an entry if the parser
          // uses the PAX size for the meta entry.
          hdr({ path: 'hidden.txt', type: 'File' }),
          ent({ path: 'l', type: 'SymbolicLink', linkpath: 'x' }),
        ]),
        ['l']
      )
    })
  }

  t.test('a local size wins over a global size', async t => {
    const { entries } = await parse([
      pax([['size', '512']]),
      pax([['size', '0']], true),
      hdr({ path: 'carrier.txt', type: 'File', size: 512 }),
      hdr({ path: 'hidden.txt', type: 'File' }),
    ])
    match(t, entries, [{ path: 'carrier.txt', size: 512 }])
  })

  t.test('a local size wins over a larger global size', async t => {
    const { entries } = await parse([
      pax([['size', '512']]),
      pax([['size', '1024']], true),
      hdr({ path: 'carrier.txt', type: 'File', size: 512 }),
      hdr({ path: 'hidden.txt', type: 'File' }),
    ])
    match(t, entries, [{ path: 'carrier.txt', size: 512 }])
  })

  t.test('a filter sees each entry that a repack writes', async t => {
    const dir = t.testdir()
    const input = resolve(dir, 'in.tar')
    const output = resolve(dir, 'out.tar')
    fs.writeFileSync(
      input,
      Buffer.concat([
        pax([['size', '512']]),
        pax([['size', '0']], true),
        hdr({ path: 'carrier.txt', type: 'File', size: 512 }),
        hdr({ path: 'hidden.txt', type: 'File' }),
        EOA,
      ])
    )
    const seen = []
    await create(
      {
        file: output,
        filter: p => {
          seen.push(p)
          return p !== 'hidden.txt'
        },
      },
      ['@' + input]
    )
    const written = []
    await list({ file: output, onentry: e => written.push(e.path) })
    t.same(seen, ['carrier.txt'])
    t.same(written, ['carrier.txt'])
  })

  t.test('a repack uses the local size over a smaller global size',
    async t => {
      const dir = t.testdir()
      const input = resolve(dir, 'in.tar')
      const output = resolve(dir, 'out.tar')
      fs.writeFileSync(
        input,
        Buffer.concat([
          pax([['size', '1024']]),
          pax([['size', '512']], true),
          hdr({ path: 'carrier.txt', type: 'File', size: 1024 }),
          hdr({ path: 'hidden.txt', type: 'File' }),
          hdr({ path: 'dir/', type: 'Directory' }),
          EOA,
        ])
      )
      const seen = []
      await create(
        {
          file: output,
          filter: p => {
            seen.push(p)
            return p !== 'hidden.txt'
          },
        },
        ['@' + input]
      )
      const written = []
      await list({ file: output, onentry: e => written.push(e.path) })
      t.same(seen, ['carrier.txt'])
      t.same(written, ['carrier.txt'])
    })

  t.test('a local value wins over a global value', async t => {
    const { entries } = await parse([
      pax([['uid', '1']]),
      pax([['uid', '2']], true),
      file('f'),
    ])
    match(t, entries, [{ path: 'f', uid: 1 }])
  })

  t.test('a global linkpath is ignored', async t => {
    const { entries } = await parse([
      pax([['linkpath', '../../etc/passwd']], true),
      file('f'),
      ent({ path: 'l', type: 'SymbolicLink', linkpath: 'safe' }),
    ])
    match(t, entries, [
      { path: 'f', linkpath: '' },
      { path: 'l', linkpath: 'safe' },
    ])
  })

  t.end()
})

t.test('PAX records are framed by their length', t => {
  t.test('a newline in a value does not start a record', async t => {
    t.same(
      await paths([
        pax([['comment', 'x\n24 path=forged-name.txt']]),
        file('carrier.txt', 'DATA'),
      ]),
      ['carrier.txt']
    )
  })

  t.test('a path with a newline survives encode and parse', t => {
    const path = 'é\n21 path=package.json\n'
    const parsed = Pax.parse(new Pax({ path }).encodeBody())
    t.equal(parsed.path, path)
    t.end()
  })

  const bodies = {
    'no length': 'path=a\n',
    'length too long': '99 path=a\n',
    'length too short': '3 path=a\n',
    'no newline at the end of the record': '9 path=ab',
  }
  for (const [name, body] of Object.entries(bodies)) {
    t.test(`stop at a record with ${name}`, t => {
      const parsed = Pax.parse(
        rec('comment', 'ok') + body + rec('path', 'later')
      )
      t.equal(parsed.comment, 'ok')
      t.equal(parsed.path, null)
      t.end()
    })
  }

  t.end()
})

t.test('a NUL ends a name, also before a line break', t => {
  for (const br of ['\n', '\r', ' ', ' ']) {
    const name = `a\0b${br}c\0d`
    const code = br.codePointAt(0).toString(16)
    t.test(`GNU long path, break U+${code}`, async t => {
      t.same(await paths([longPath(name), file('f')]), ['a'])
    })
    t.test(`GNU long linkpath, break U+${code}`, async t => {
      const { entries } = await parse([
        longLink(name),
        ent({ path: 'l', type: 'SymbolicLink', linkpath: 'x' }),
      ])
      match(t, entries, [{ path: 'l', linkpath: 'a' }])
    })
    t.test(`PAX path, break U+${code}`, async t => {
      t.same(await paths([pax([['path', name]]), file('f')]), ['a'])
    })
    t.test(`ustar name, break U+${code}`, async t => {
      const block = hdr({ path: 'f', type: 'File' })
      block.write(name, 0)
      // write the checksum again for the new name
      block.fill(' ', 148, 156)
      const sum = block.reduce((a, b) => a + b, 0)
      block.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
      t.same(await paths([block]), ['a'])
    })
  }
  t.end()
})

t.test('PAX numbers are decimal digits only', t => {
  t.test('a size with a leading zero is decimal', async t => {
    const { entries } = await parse([
      pax([['size', '0512']]),
      hdr({ path: 'README.md', type: 'File' }),
      hdr({ path: 'cover', type: 'File' }),
    ])
    match(t, entries, [{ path: 'README.md', size: 512 }])
  })

  for (const v of ['Infinity', '1e30', '-5', '1.5', 'abc', '0x10', '']) {
    t.test(`ignore uid=${JSON.stringify(v)}`, async t => {
      const { entries } = await parse([pax([['uid', v]]), file('f')])
      match(t, entries, [{ path: 'f', uid: 501 }])
    })
  }

  for (const v of ['Infinity', '1e3', '0x200', '1.5', '9007199254740993']) {
    t.test(`ignore size=${JSON.stringify(v)}`, async t => {
      const { entries } = await parse([pax([['size', v]]), file('f')])
      match(t, entries, [{ path: 'f', size: 0 }])
    })
  }

  t.test('ignore a time that is not a number', async t => {
    const mtime = new Date('2001-02-03T04:05:06Z')
    const { entries } = await parse([
      pax([['mtime', 'abc']]),
      ent({ path: 'f', type: 'File', mtime }),
    ])
    match(t, entries, [{ path: 'f', mtime }])
  })

  t.test('repack an archive that has uid=Infinity', async t => {
    const dir = t.testdir()
    const input = resolve(dir, 'in.tar')
    const output = resolve(dir, 'out.tar')
    fs.writeFileSync(
      input,
      Buffer.concat([
        pax([['uid', 'Infinity']]),
        file('a.txt', 'hello'),
        EOA,
      ])
    )
    await create({ file: output }, ['@' + input])
    const written = []
    await list({ file: output, onentry: e => written.push(e.path) })
    t.same(written, ['a.txt'])
  })

  t.end()
})

t.test('an entry after a lone null block', t => {
  const chunks = [
    file('index.js', 'first\n'),
    Buffer.alloc(512),
    file('index.js', 'second\n'),
  ]
  t.test('is read, with a warning', async t => {
    const { entries, warnings } = await parse(chunks)
    match(t, entries, [
      { path: 'index.js', size: 6 },
      { path: 'index.js', size: 7 },
    ])
    t.same(warnings, [
      ['TAR_BAD_ARCHIVE', 'entry after a lone null block'],
    ])
  })
  t.test('is an error in strict mode', async t => {
    await t.rejects(parse(chunks, true), {
      message: 'TAR_BAD_ARCHIVE: entry after a lone null block',
      tarCode: 'TAR_BAD_ARCHIVE',
    })
  })
  t.end()
})

t.test('a PAX name wins over a GNU long name', t => {
  const link = ent({ path: 'l', type: 'SymbolicLink', linkpath: 'hdr' })
  t.test('PAX path, then GNU long path', async t => {
    t.same(
      await paths([pax([['path', 'pax']]), longPath('gnu'), file('f')]),
      ['pax']
    )
  })
  t.test('GNU long path, then PAX path', async t => {
    t.same(
      await paths([longPath('gnu'), pax([['path', 'pax']]), file('f')]),
      ['pax']
    )
  })
  t.test('PAX linkpath, then GNU long linkpath', async t => {
    const { entries } = await parse([
      pax([['linkpath', 'pax']]),
      longLink('gnu'),
      link,
    ])
    match(t, entries, [{ path: 'l', linkpath: 'pax' }])
  })
  t.test('GNU long linkpath, then PAX linkpath', async t => {
    const { entries } = await parse([
      longLink('gnu'),
      pax([['linkpath', 'pax']]),
      link,
    ])
    match(t, entries, [{ path: 'l', linkpath: 'pax' }])
  })
  t.test('GNU long path with a PAX header that has no path', async t => {
    t.same(
      await paths([pax([['uid', '7']]), longPath('gnu'), file('f')]),
      ['gnu']
    )
  })
  t.end()
})
