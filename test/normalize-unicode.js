process.env.TESTING_TAR_FAKE_PLATFORM = 'win32'
const t = require('tap')
const normalize = require('../lib/normalize-unicode.js')
const stripSlash = require('../lib/strip-trailing-slashes.js')
const normPath = require('../lib/normalize-windows-path.js')

// café
const cafe1 = Buffer.from([0x63, 0x61, 0x66, 0xc3, 0xa9]).toString()

// cafe with a `
const cafe2 = Buffer.from([0x63, 0x61, 0x66, 0x65, 0xcc, 0x81]).toString()

t.equal(normalize(cafe1), normalize(cafe2), 'matching unicodes')
t.equal(normalize(cafe1), normalize(cafe2), 'cached')
t.equal(normalize('foo'), 'FOO', 'non-unicode string')

t.test('normalize with strip slashes', t => {
  const paths = [
    '\\a\\b\\c\\d\\',
    '﹨aaaa﹨dddd﹨',
    '＼bbb＼eee＼',
    '＼＼＼＼＼eee＼＼＼＼＼＼',
    '¼foo.txt',
    '1/4foo.txt',
  ]

  t.plan(paths.length)

  for (const path of paths) {
    t.test(JSON.stringify(path), t => {
      const a = normalize(stripSlash(normPath(path)))
      const b = stripSlash(normPath(normalize(path)))
      t.matchSnapshot(a, 'normalized')
      t.equal(a, b, 'order should not matter')
      t.end()
    })
  }
  t.end()
})

t.test('more strings than the cache holds', t => {
  // The cache drops its oldest strings at 11,000. Each string here
  // is short, and has an accent in one of two forms.
  for (let i = 0; i < 11001; i++) {
    const n1 = normalize(`cafe\u0301 ${i}`)
    const n2 = normalize(`caf\u00e9 ${i}`)
    // One check in 500 is enough.
    if (!(i % 500)) {
      t.equal(n1, n2)
    }
  }
  // A string that the cache dropped still gets the same result.
  t.equal(normalize('cafe\u0301 0'), 'CAFE\u0301 0')
  t.end()
})

// A long path is not kept in the cache. GHSA-7c32-79xj-j3jp.
t.test('a long string', t => {
  const long1 = (cafe1 + '/').repeat(100)
  const long2 = (cafe2 + '/').repeat(100)
  t.equal(normalize(long1), normalize(long2))
  t.equal(normalize(long1), 'CAFÉ/'.repeat(100))
  t.end()
})

// The cache does not keep strings for the life of the process: it
// drops the oldest ones, and never keeps a long one.
// GHSA-7c32-79xj-j3jp.
t.test('the cache does not grow without limit', t => {
  const { normalize: original } = String.prototype
  let calls = 0
  String.prototype.normalize = function (form) {
    calls++
    return original.call(this, form)
  }
  t.teardown(() => {
    String.prototype.normalize = original
  })

  // the number of String#normalize calls for one normalize() call
  const count = s => {
    calls = 0
    const result = normalize(s)
    return [result, calls]
  }

  const first = 'cache limit first'
  normalize(first)
  t.strictSame(count(first), ['CACHE LIMIT FIRST', 0],
    'a short string is cached')

  for (let i = 0; i < 11001; i++) {
    normalize(`cache limit ${i}`)
  }
  t.strictSame(count(first), ['CACHE LIMIT FIRST', 1],
    'the oldest string was dropped from the cache')

  const long = 'x'.repeat(256) + cafe1
  const expect = 'X'.repeat(256) + 'CAFE\u0301'
  t.strictSame(count(long), [expect, 1])
  t.strictSame(count(long), [expect, 1], 'a long string is not cached')
  t.end()
})
