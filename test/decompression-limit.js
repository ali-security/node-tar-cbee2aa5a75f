'use strict'

// A small archive must not use memory or CPU without limit.
// GHSA-9239-v992-p74f, GHSA-9hmx-4f52-v64x.
const t = require('tap')
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')
const minizlib = require('minizlib')
const Header = require('../lib/header.js')
const Parser = require('../lib/parse.js')
const ReadEntry = require('../lib/read-entry.js')
const Unpack = require('../lib/unpack.js')
const list = require('../lib/list.js')

const hasOutputLimit = (() => {
  const g = new zlib.Gunzip()
  const has = typeof g._maxOutputLength === 'number'
  g.close()
  return has
})()
const noOutputLimit = !hasOutputLimit &&
  'zlib has no maxOutputLength option on this Node.js version'

const STALL_TIMEOUT = 20000
const settle = promise => {
  let timer
  const stalled = new Promise((res, rej) => {
    timer = setTimeout(() => rej(new Error('the parser stalled')),
      STALL_TIMEOUT)
  })
  const done = () => clearTimeout(timer)
  return Promise.race([promise, stalled]).then(v => {
    done()
    return v
  }, er => {
    done()
    throw er
  })
}

const EOA = Buffer.alloc(1024)
const hdr = h => {
  const block = Buffer.alloc(512)
  new Header(Object.assign({ mode: 0o644, type: 'File' }, h)).encode(block)
  return block
}
const pad = n => Buffer.alloc((512 - (n % 512)) % 512)

const noise = n => {
  const b = Buffer.alloc(n)
  let x = 7
  for (let i = 0; i < n; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0
    b[i] = x >>> 24
  }
  return b
}

const text = n => {
  const b = Buffer.alloc(n)
  let x = 11
  for (let i = 0; i < n; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0
    b[i] = 0x61 + ((x >>> 16) & 15)
  }
  return b
}

const brotliCompress = data => zlib.brotliCompressSync(data, {
  params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
})

// A zlib module that counts the bytes that each decompression
// stream makes.
const counting = (Base, count) => class extends Base {
  constructor (opts) {
    super(opts)
    for (const s of Object.getOwnPropertySymbols(this)) {
      const h = this[s]
      if (h && typeof h._processChunk === 'function') {
        const processChunk = h._processChunk
        h._processChunk = function () {
          const out = processChunk.apply(this, arguments)
          const parts = Array.isArray(out) ? out : [out]
          for (const part of parts) {
            count.produced += part.length
          }
          return out
        }
      }
    }
  }
}

const mockParser = (t, name, count) => t.mock('../lib/parse.js', {
  minizlib: Object.assign({}, minizlib, {
    [name]: counting(minizlib[name], count),
  }),
})

const exceeded = {
  tarCode: 'TAR_ABORT',
  recoverable: false,
  message: /^max decompression ratio exceeded: /,
}

t.test('the ratio limit stops the decompression early', {
  skip: noOutputLimit,
}, t => {
  const size = 32 * 1024 * 1024
  const bomb = Buffer.concat([hdr({ path: 'bomb', size }), Buffer.alloc(size), EOA])
  const max = 10
  const n = 256 * 1024
  const mixed = Buffer.concat([
    hdr({ path: 'noise', size: n }),
    noise(n),
    hdr({ path: 'bomb', size }),
    Buffer.alloc(size),
    EOA,
  ])
  const cases = [
    ['gzip', 'Unzip', bomb, zlib.gzipSync, {}, size],
    ['brotli', 'BrotliDecompress', bomb, brotliCompress, { brotli: true },
      size],
    ['gzip after data that does not compress', 'Unzip', mixed,
      zlib.gzipSync, {}, n + size],
  ]
  for (const [name, cls, plain, compress, opt, bodies] of cases) {
    t.test(name, t => {
      const data = compress(plain)
      const count = { produced: 0 }
      const P = mockParser(t, cls, count)
      const allowed = data.length * max
      t.ok(allowed < size / 10, 'the bomb is over the ratio')

      const p = new P(Object.assign({ maxDecompressionRatio: max }, opt))
      const errors = []
      p.on('error', er => errors.push(er))
      p.on('entry', entry => entry.resume())
      p.end(data)
      t.match(errors, [exceeded])
      t.equal(errors.length, 1)
      t.ok(count.produced <= allowed,
        `zlib made ${count.produced} bytes, at most ${allowed}`)

      // With no limit, all of it is decompressed.
      count.produced = 0
      let seen = 0
      const q = new P(Object.assign({ maxDecompressionRatio: Infinity }, opt))
      q.on('error', er => t.fail(er.message))
      q.on('entry', entry => {
        entry.on('data', c => {
          seen += c.length
        })
      })
      q.on('end', () => {
        t.equal(count.produced, plain.length)
        t.equal(seen, bodies)
        t.end()
      })
      q.end(data)
    })
  }
  t.end()
})

t.test('the ratio limit for a file that is read', t => {
  const size = 16 * 1024 * 1024
  const bomb = Buffer.concat([hdr({ path: 'bomb', size }), Buffer.alloc(size), EOA])
  const cwd = t.testdir({
    'bomb.tbr': brotliCompress(bomb),
    'bomb.tgz': zlib.gzipSync(bomb),
  })
  for (const name of ['bomb.tbr', 'bomb.tgz']) {
    const file = path.resolve(cwd, name)
    t.test(name, {
      saveFixture: process.platform === 'win32',
    }, async t => {
      t.throws(() => list({ file, sync: true, maxDecompressionRatio: 10 }),
        exceeded, 'sync')
      await t.rejects(list({ file, maxDecompressionRatio: 10 }), exceeded,
        'async')
    })
  }
  t.end()
})

t.test('damaged data is the error of zlib', t => {
  const data = makeTar()
  const cases = [
    ['gzip', zlib.gzipSync(data), {}],
    ['brotli', brotliCompress(data), { brotli: true }],
  ]
  for (const [name, compressed, opt] of cases) {
    t.test(name, t => {
      const bad = Buffer.from(compressed)
      bad.fill(0xff, 8, 30)
      const p = new Parser(opt)
      const errors = []
      p.on('error', er => errors.push(er))
      p.on('entry', entry => entry.resume())
      for (let i = 0; i < bad.length; i += 1000) {
        p.write(bad.slice(i, i + 1000))
      }
      p.end()
      t.equal(errors.length, 1)
      t.match(errors[0], { tarCode: 'TAR_ABORT', message: /^zlib: / })
      t.notMatch(errors[0].message, /ratio/)
      t.end()
    })
  }
  t.end()

  function makeTar () {
    const body = text(100 * 1024)
    return Buffer.concat([
      hdr({ path: 'a.txt', size: 5 }),
      Buffer.from('alpha'),
      pad(5),
      hdr({ path: 'b.txt', size: body.length }),
      body,
      pad(body.length),
      EOA,
    ])
  }
})

t.test('decompression waits while the entry is paused', t => {
  const size = 4 * 1024 * 1024
  const body = text(size)
  const tgz = zlib.gzipSync(Buffer.concat([hdr({ path: 'big', size }), body, EOA]))
  const writes = {
    'one write': [tgz],
    'writes of 64 KiB that do not wait': [],
  }
  for (let i = 0; i < tgz.length; i += 64 * 1024) {
    writes['writes of 64 KiB that do not wait'].push(tgz.slice(i, i + 64 * 1024))
  }
  for (const [name, chunks] of Object.entries(writes)) {
    t.test(name, async t => {
      const p = new Parser()
      p.on('error', er => t.fail(er.message))
      let entry = null
      p.on('entry', e => {
        entry = e
      })
      const returned = chunks.map(chunk => p.write(chunk))
      t.ok(entry, 'the entry is emitted')
      t.notOk(returned.includes(true), 'the writer must wait')
      t.ok(entry.bufferLength < size / 8,
        `the entry has ${entry.bufferLength} bytes in its buffer`)

      const drained = new Promise(res => p.once('drain', res))
      const ended = new Promise(res => p.once('end', res))
      const parts = []
      entry.on('data', c => parts.push(c))
      await settle(drained)
      p.end()
      await settle(ended)
      t.equal(Buffer.compare(Buffer.concat(parts), body), 0,
        'the entry has all of its data, in order')
    })
  }
  t.end()
})

t.test('the parser keeps no data after the end of the archive', t => {
  const p = new Parser()
  const entries = []
  p.on('entry', e => {
    entries.push(e.path)
    e.resume()
  })
  p.write(Buffer.concat([hdr({ path: 'f', size: 0 }), EOA]))
  const filler = Buffer.alloc(64 * 1024, 1)
  for (let i = 0; i < 16; i++) {
    p.write(filler)
  }
  const kept = Object.getOwnPropertySymbols(p)
    .map(s => p[s])
    .filter(v => Buffer.isBuffer(v))
  t.strictSame(kept, [])
  p.end()
  t.strictSame(entries, ['f'])
  t.end()
})

t.test('the data after the end of a compressed archive is not kept', t => {
  const filler = text(4 * 1024 * 1024)
  const tail = Buffer.concat([hdr({ path: 'f', size: 0 }), EOA, filler])
  const cases = {
    gzip: [zlib.gzipSync(tail), {}],
    brotli: [brotliCompress(tail), { brotli: true }],
  }
  for (const [name, [data, opt]] of Object.entries(cases)) {
    t.test(name, t => {
      const p = new Parser(opt)
      p.on('error', er => t.fail(er.message))
      const entries = []
      p.on('entry', e => {
        entries.push(e.path)
        e.resume()
      })
      t.equal(p.write(data), true, 'the writer does not wait')
      let kept = 0
      for (const s of Object.getOwnPropertySymbols(p)) {
        const v = p[s]
        for (const b of Array.isArray(v) ? v : [v]) {
          if (Buffer.isBuffer(b)) {
            kept += b.length
          }
        }
      }
      t.ok(kept < 64 * 1024, `the parser keeps ${kept} bytes`)
      p.end()
      t.strictSame(entries, ['f'])
      t.end()
    })
  }
  t.end()
})

t.test('entries of size zero do not pile up', t => {
  const n = 20000
  const blocks = []
  for (let i = 0; i < n; i++) {
    blocks.push(hdr({ path: 'f' + i, size: 0 }))
  }
  const raw = Buffer.concat(blocks.concat([EOA]))
  const cases = {
    'not compressed': raw,
    gzip: zlib.gzipSync(raw),
    brotli: brotliCompress(raw),
  }
  for (const [name, data] of Object.entries(cases)) {
    t.test(name, async t => {
      let made = 0
      class CountingEntry extends ReadEntry {
        constructor (header, ex, gex) {
          super(header, ex, gex)
          made++
        }
      }
      const P = t.mock('../lib/parse.js', {
        '../lib/read-entry.js': CountingEntry,
      })
      const p = new P(name === 'brotli' ? { brotli: true } : {})
      p.on('error', er => t.fail(er.message))
      const held = []
      const hold = e => held.push(e)
      p.on('entry', hold)
      p.write(data)
      t.equal(held.length, 1)
      t.ok(made <= 3, `${made} entries are made before the reader reads`)

      const ended = new Promise(res => p.once('end', res))
      let read = held.length
      p.removeListener('entry', hold)
      p.on('entry', e => {
        read++
        e.resume()
      })
      held[0].resume()
      p.end()
      await settle(ended)
      t.equal(made, n)
      t.equal(read, n)
    })
  }
  t.end()
})

t.test('extract an archive with backpressure', async t => {
  const size = 2 * 1024 * 1024
  const body = text(size)
  const blocks = [hdr({ path: 'big', size }), body]
  const n = 300
  for (let i = 0; i < n; i++) {
    blocks.push(hdr({ path: 'empty-' + i, size: 0 }))
  }
  blocks.push(hdr({ path: 'last.txt', size: 4 }), Buffer.from('last'), pad(4))
  blocks.push(EOA)
  const tgz = zlib.gzipSync(Buffer.concat(blocks))
  const cwd = t.testdir({})
  await settle(new Promise((res, rej) => {
    const u = new Unpack({ cwd })
    u.on('error', rej)
    u.on('close', res)
    for (let i = 0; i < tgz.length; i += 64 * 1024) {
      u.write(tgz.slice(i, i + 64 * 1024))
    }
    u.end()
  }))
  t.equal(Buffer.compare(fs.readFileSync(path.resolve(cwd, 'big')), body), 0)
  t.equal(fs.readdirSync(cwd).length, n + 2)
  t.equal(fs.readFileSync(path.resolve(cwd, 'last.txt'), 'utf8'), 'last')
})
