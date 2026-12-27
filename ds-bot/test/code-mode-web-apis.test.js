import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { ScriptWorkerPool } from '../src/host/code-mode/sandbox-host.js'
import { dryRunScript } from '../src/host/code-mode/dry-run.js'
import { adaptToolResult } from '../src/host/code-mode/adapters.js'

describe('code-mode guest Web APIs (real sandbox + dry-run parity)', () => {
  const pool = new ScriptWorkerPool()
  after(async () => { await pool.dispose() })

  const run = code => pool.run({ code, bindings: [] }).result

  it('supports URL and URLSearchParams with live sync, relative resolution, and static helpers', async () => {
    const res = await run(`
      const u = new URL('https://user:p%40ss@Example.COM:443/a/b/../c?x=1&y=hello+world#sec')
      u.searchParams.append('z', 'a&b=c')
      u.searchParams.set('x', '2')
      const sameRef = u.searchParams === u.searchParams
      const rel1 = new URL('../d?k=v', u)
      const rel2 = new URL('/root', u)
      const rel3 = new URL('//cdn.test:8080/f.js', u)
      const rel4 = new URL('#next', u)
      const rel5 = new URL('', u)
      const ipv6 = new URL('http://[::1]:80/path')
      const fileUrl = new URL('file:///tmp/my%20file.txt')
      const mailto = new URL('mailto:ops@example.com')

      const sp = new URLSearchParams('?b=2&a=1&a=3')
      sp.sort()
      const hasA3 = sp.has('a', '3')
      const hasA9 = sp.has('a', '9')
      sp.delete('a', '1')
      const afterDel = [...sp]

      const fromPairs = new URLSearchParams([['k', 'v1'], ['k', 'v2']]).toString()
      const fromObj = new URLSearchParams({ q: 'hi there', page: 2 }).toString()

      let invalidThrew = false
      try { new URL('not-a-valid-url') } catch (e) { invalidThrew = e instanceof TypeError }

      let badPairThrew = false
      try { new URLSearchParams([['only_one']]) } catch (e) { badPairThrew = e instanceof TypeError }

      u.search = '?fresh=yes'
      const afterSearchSet = u.searchParams.get('fresh')

      // Same-scheme relative URLs with colons must stay on base origin and never recurse infinitely
      const sameSchemeEvil = new URL('http:https://evil.com/x', 'http://trusted.example/a')
      const sameSchemeColon = new URL('http:foo:bar', 'http://trusted.example/a')
      const sameSchemeMany = new URL('http:'.repeat(300) + 'x', 'http://trusted.example/a')

      // Setting URL.host without a port (or trailing ':') preserves existing non-default port; explicit non-empty port updates/clears it
      const hostPort = new URL('https://example.org:8443/data')
      hostPort.host = 'mirror.example'
      const hostKeptPort = hostPort.href
      hostPort.host = 'mirror.example:'
      const hostTrailingColonKeptPort = hostPort.href
      hostPort.host = '[::1]'
      const ipv6KeptPort = hostPort.href
      hostPort.host = 'mirror.example:9000'
      const hostNewPort = hostPort.href
      hostPort.host = 'mirror.example:443'
      const hostDefaultPort = hostPort.href

      // Empty query '?' and empty fragment '#' markers survive in href while search/hash getters return ''
      const emptyMarkers = new URL('https://example.org/a?#')
      const emptyMarkerRel = new URL('#next', 'https://example.org/a?')
      const emptyMarkerCleared = new URL('https://example.org/a?#')
      emptyMarkerCleared.search = ''
      emptyMarkerCleared.hash = ''
      const emptyMarkerSet = new URL('https://example.org/a')
      emptyMarkerSet.search = '?'
      emptyMarkerSet.hash = '#'

      // Windows file:///C:/ drive letters survive parent traversal (..) and root-relative resolution
      const winUp = new URL('../../b', 'file:///C:/a/f')
      const winRootRel = new URL('/d/e', 'file:///C:/a/f')
      const winPipe = new URL('file:///C|/a/../b')

      // IDNA / Punycode + percent-decoded special hostnames
      const idna = new URL('https://bücher.example/path')
      const pctHost = new URL('https://%65xample.com/ok')

      return {
        href: u.href,
        origin: u.origin,
        protocol: u.protocol,
        username: u.username,
        password: u.password,
        host: u.host,
        hostname: u.hostname,
        port: u.port,
        pathname: u.pathname,
        sameRef,
        rel1: rel1.href,
        rel2: rel2.href,
        rel3: rel3.href,
        rel4: rel4.href,
        rel5: rel5.href,
        ipv6: { hostname: ipv6.hostname, port: ipv6.port, host: ipv6.host, origin: ipv6.origin },
        fileUrl: { protocol: fileUrl.protocol, pathname: fileUrl.pathname, origin: fileUrl.origin },
        mailto: { protocol: mailto.protocol, pathname: mailto.pathname, origin: mailto.origin },
        canParseOk: URL.canParse('https://example.com'),
        canParseBad: URL.canParse(':::'),
        parseOk: URL.parse('/x', 'https://example.com/a/b')?.href ?? null,
        parseBad: URL.parse(':::'),
        hasA3,
        hasA9,
        afterDel,
        fromPairs,
        fromObj,
        invalidThrew,
        badPairThrew,
        afterSearchSet,
        sameSchemeEvil: { href: sameSchemeEvil.href, origin: sameSchemeEvil.origin },
        sameSchemeColon: { href: sameSchemeColon.href, origin: sameSchemeColon.origin },
        sameSchemeManyOrigin: sameSchemeMany.origin,
        hostKeptPort,
        hostTrailingColonKeptPort,
        ipv6KeptPort,
        hostNewPort,
        hostDefaultPort,
        emptyMarkers: { href: emptyMarkers.href, search: emptyMarkers.search, hash: emptyMarkers.hash },
        emptyMarkerRel: emptyMarkerRel.href,
        emptyMarkerCleared: emptyMarkerCleared.href,
        emptyMarkerSet: emptyMarkerSet.href,
        winUp: winUp.href,
        winRootRel: winRootRel.href,
        winPipe: winPipe.href,
        idnaHost: idna.hostname,
        pctHost: pctHost.hostname,
      }
    `)
    assert.equal(res.status, 'completed', JSON.stringify(res.error))
    // Cross-check key URL invariants directly against Node's native WHATWG URL implementation
    const nativeSameSchemeEvil = new URL('http:https://evil.com/x', 'http://trusted.example/a')
    const nativeEmptyMarkers = new URL('https://example.org/a?#')
    const nativeWinUp = new URL('../../b', 'file:///C:/a/f')
    const nativeIdna = new URL('https://bücher.example/path')
    const nativePctHost = new URL('https://%65xample.com/ok')
    assert.deepEqual(res.returnValue, {
      href: 'https://user:p%40ss@example.com/a/c?fresh=yes#sec',
      origin: 'https://example.com',
      protocol: 'https:',
      username: 'user',
      password: 'p%40ss',
      host: 'example.com',
      hostname: 'example.com',
      port: '',
      pathname: '/a/c',
      sameRef: true,
      rel1: 'https://user:p%40ss@example.com/d?k=v',
      rel2: 'https://user:p%40ss@example.com/root',
      rel3: 'https://cdn.test:8080/f.js',
      rel4: 'https://user:p%40ss@example.com/a/c?x=2&y=hello+world&z=a%26b%3Dc#next',
      rel5: 'https://user:p%40ss@example.com/a/c?x=2&y=hello+world&z=a%26b%3Dc',
      ipv6: { hostname: '[::1]', port: '', host: '[::1]', origin: 'http://[::1]' },
      fileUrl: { protocol: 'file:', pathname: '/tmp/my%20file.txt', origin: 'null' },
      mailto: { protocol: 'mailto:', pathname: 'ops@example.com', origin: 'null' },
      canParseOk: true,
      canParseBad: false,
      parseOk: 'https://example.com/x',
      parseBad: null,
      hasA3: true,
      hasA9: false,
      afterDel: [['a', '3'], ['b', '2']],
      fromPairs: 'k=v1&k=v2',
      fromObj: 'q=hi+there&page=2',
      invalidThrew: true,
      badPairThrew: true,
      afterSearchSet: 'yes',
      sameSchemeEvil: { href: nativeSameSchemeEvil.href, origin: nativeSameSchemeEvil.origin },
      sameSchemeColon: { href: 'http://trusted.example/foo:bar', origin: 'http://trusted.example' },
      sameSchemeManyOrigin: 'http://trusted.example',
      hostKeptPort: 'https://mirror.example:8443/data',
      hostTrailingColonKeptPort: 'https://mirror.example:8443/data',
      ipv6KeptPort: 'https://[::1]:8443/data',
      hostNewPort: 'https://mirror.example:9000/data',
      hostDefaultPort: 'https://mirror.example/data',
      emptyMarkers: { href: nativeEmptyMarkers.href, search: nativeEmptyMarkers.search, hash: nativeEmptyMarkers.hash },
      emptyMarkerRel: 'https://example.org/a?#next',
      emptyMarkerCleared: 'https://example.org/a',
      emptyMarkerSet: 'https://example.org/a?#',
      winUp: nativeWinUp.href,
      winRootRel: 'file:///C:/d/e',
      winPipe: 'file:///C:/b',
      idnaHost: nativeIdna.hostname,
      pctHost: nativePctHost.hostname,
    })
  })

  it('supports TextEncoder, TextDecoder (streaming, BOM, fatal, windows-1252), atob, and btoa', async () => {
    const res = await run(`
      const enc = new TextEncoder()
      const dec = new TextDecoder()
      const sample = 'Hello 你好 🚀!'
      const bytes = enc.encode(sample)
      const roundtrip = dec.decode(bytes)

      // encodeInto stops before splitting a 4-byte emoji
      const buf = new Uint8Array(5)
      const into = enc.encodeInto('ab🚀', buf)

      // Streaming UTF-8 split across 4-byte emoji boundary
      const streamDec = new TextDecoder()
      const emojiBytes = enc.encode('🚀')
      const s1 = streamDec.decode(emojiBytes.subarray(0, 2), { stream: true })
      const s2 = streamDec.decode(emojiBytes.subarray(2), { stream: false })

      // BOM stripping repeats across independent non-streaming calls; ignoreBOM keeps BOM
      const bomBytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x61])
      const bom1 = dec.decode(bomBytes)
      const bom2 = dec.decode(bomBytes)
      const keepBom = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bomBytes)

      // fatal: true rejects invalid UTF-8 (overlong & surrogate)
      const fatalDec = new TextDecoder('utf-8', { fatal: true })
      let overlongErr = false
      try { fatalDec.decode(new Uint8Array([0xc0, 0xaf])) } catch (e) { overlongErr = e instanceof TypeError }
      let surrogateErr = false
      try { fatalDec.decode(new Uint8Array([0xed, 0xa0, 0x80])) } catch (e) { surrogateErr = e instanceof TypeError }
      // Decoder recovers cleanly after fatal error
      const afterFatal = fatalDec.decode(enc.encode('ok'))

      // windows-1252 / latin1 mapping for 0x80..0x9F
      const w1252 = new TextDecoder('latin1').decode(new Uint8Array([0x80, 0x20, 0xe9]))

      // UTF-16LE and UTF-16BE (including BOM stripping, ignoreBOM, streaming odd-byte & surrogate split)
      const u16le = new TextDecoder('utf-16le').decode(new Uint8Array([0xff, 0xfe, 0x41, 0x00, 0x3d, 0xd8, 0x80, 0xde]))
      const u16leKeepBom = new TextDecoder('utf-16le', { ignoreBOM: true }).decode(new Uint8Array([0xff, 0xfe, 0x41, 0x00]))
      const u16beDec = new TextDecoder('utf-16be')
      const u16be = u16beDec.decode(new Uint8Array([0xfe, 0xff, 0x00, 0x42, 0xd8]), { stream: true })
        + u16beDec.decode(new Uint8Array([0x3d, 0xde, 0x80]), { stream: false })
      let u16FatalErr = false
      try { new TextDecoder('utf-16le', { fatal: true }).decode(new Uint8Array([0x00, 0xd8])) } catch (e) { u16FatalErr = e instanceof TypeError }

      // atob / btoa
      const b64 = btoa('hello world')
      const unb64 = atob('aGVs\\nbG8g d29ybGQ')
      let nonLatin1Err = ''
      try { btoa('你好') } catch (e) { nonLatin1Err = e.name }
      let badB64Err = ''
      try { atob('abcde') } catch (e) { badB64Err = e.name }

      return {
        encoding: enc.encoding,
        decEncoding: dec.encoding,
        byteLen: bytes.length,
        roundtrip,
        into,
        intoHead: Array.from(buf.subarray(0, into.written)),
        streamed: s1 + s2,
        bom1,
        bom2,
        keepBomCode: keepBom.charCodeAt(0),
        overlongErr,
        surrogateErr,
        afterFatal,
        w1252,
        u16le,
        u16leKeepBomCode: u16leKeepBom.charCodeAt(0),
        u16be,
        u16FatalErr,
        b64,
        unb64,
        nonLatin1Err,
        badB64Err,
      }
    `)
    assert.equal(res.status, 'completed', JSON.stringify(res.error))
    assert.deepEqual(res.returnValue, {
      encoding: 'utf-8',
      decEncoding: 'utf-8',
      byteLen: 18,
      roundtrip: 'Hello 你好 🚀!',
      into: { read: 2, written: 2 },
      intoHead: [97, 98],
      streamed: '🚀',
      bom1: 'a',
      bom2: 'a',
      keepBomCode: 0xfeff,
      overlongErr: true,
      surrogateErr: true,
      afterFatal: 'ok',
      w1252: '€ é',
      u16le: 'A🚀',
      u16leKeepBomCode: 0xfeff,
      u16be: 'B🚀',
      u16FatalErr: true,
      b64: 'aGVsbG8gd29ybGQ=',
      unb64: 'hello world',
      nonLatin1Err: 'InvalidCharacterError',
      badB64Err: 'InvalidCharacterError',
    })
  })

  it('supports structuredClone for cycles, shared buffers, transfer, Map/Set/Date/RegExp/Error, and rejects functions', async () => {
    const res = await run(`
      const shared = { tag: 'x' }
      const root = {
        a: shared,
        b: shared,
        date: new Date('2026-01-02T03:04:05.000Z'),
        re: /foo/gi,
        map: new Map([['k', [1, 2]]]),
        set: new Set(['s1', 's2']),
        nullProto: Object.assign(Object.create(null), { n: 7 }),
      }
      root.re.lastIndex = 3
      root.self = root

      const cloned = structuredClone(root)
      cloned.a.tag = 'mutated'

      // Shared ArrayBuffer across two views stays shared in clone
      const rawBuf = new ArrayBuffer(8)
      const v1 = new Uint8Array(rawBuf, 0, 4)
      const v2 = new Uint8Array(rawBuf, 2, 4)
      v1.set([10, 20, 30, 40])
      const clonedViews = structuredClone({ v1, v2 })
      clonedViews.v1[2] = 99

      // Transfer detaches source buffer without truncating TypedArray view
      const tArr = new Uint8Array([1, 2, 3, 4])
      const tClone = structuredClone(tArr, { transfer: [tArr.buffer] })

      // Error + AggregateError with cause and circular reference
      const err = new TypeError('bad input')
      err.cause = { code: 400 }
      const clonedErr = structuredClone(err)

      const agg = new AggregateError([new RangeError('r1')], 'many')
      agg.errors.push(agg)
      const clonedAgg = structuredClone(agg)

      let fnErrName = ''
      try { structuredClone({ fn: () => {} }) } catch (e) { fnErrName = e.name }

      const nonCloneableErrs = [
        new URL('https://example.com'),
        new URLSearchParams('a=1'),
        new TextEncoder(),
        new TextDecoder(),
      ].map(v => {
        try { structuredClone(v); return 'cloned' } catch (e) { return e.name }
      })

      // Non-enumerable globals, zero host capability leakage
      const enumerableCheck = Object.keys(globalThis).filter(k =>
        ['URL', 'URLSearchParams', 'TextEncoder', 'TextDecoder', 'atob', 'btoa', 'structuredClone'].includes(k),
      )

      return {
        cycleOk: cloned.self === cloned && cloned !== root,
        sharedOk: cloned.a === cloned.b && root.a.tag === 'x' && cloned.a.tag === 'mutated',
        dateIso: cloned.date.toISOString(),
        dateDistinct: cloned.date !== root.date,
        reOk: cloned.re.source === 'foo' && cloned.re.flags === 'gi' && cloned.re.lastIndex === 0,
        mapVal: cloned.map.get('k'),
        setVals: [...cloned.set],
        nullProtoOk: Object.getPrototypeOf(cloned.nullProto) === null && cloned.nullProto.n === 7,
        sharedBufOk: clonedViews.v1.buffer === clonedViews.v2.buffer && clonedViews.v1.buffer !== rawBuf && clonedViews.v2[0] === 99 && v2[0] === 30,
        transferOk: Array.from(tClone).join(',') === '1,2,3,4' && tArr.buffer.detached === true,
        errOk: clonedErr instanceof TypeError && clonedErr.message === 'bad input' && clonedErr.cause?.code === 400,
        aggOk: clonedAgg instanceof AggregateError && clonedAgg.errors[0] instanceof RangeError && clonedAgg.errors[1] === clonedAgg,
        fnErrName,
        nonCloneableErrs,
        enumerableCheck,
      }
    `)
    assert.equal(res.status, 'completed', JSON.stringify(res.error))
    assert.deepEqual(res.returnValue, {
      cycleOk: true,
      sharedOk: true,
      dateIso: '2026-01-02T03:04:05.000Z',
      dateDistinct: true,
      reOk: true,
      mapVal: [1, 2],
      setVals: ['s1', 's2'],
      nullProtoOk: true,
      sharedBufOk: true,
      transferOk: true,
      errOk: true,
      aggOk: true,
      fnErrName: 'DataCloneError',
      nonCloneableErrs: ['DataCloneError', 'DataCloneError', 'DataCloneError', 'DataCloneError'],
      enumerableCheck: [],
    })
  })

  it('works identically in dry-run for static inputs and propagates taint for dynamic tool values', async () => {
    const bindings = [
      { path: ['web_fetch'], toolName: 'web_fetch', dotPath: 'web_fetch' },
      { path: ['get_slug'], toolName: 'get_slug', dotPath: 'get_slug' },
    ]
    const toolSchemas = new Map([
      ['web_fetch', {
        type: 'object',
        required: ['url'],
        additionalProperties: false,
        properties: { url: { type: 'string' } },
      }],
      ['get_slug', { type: 'object', properties: {} }],
    ])

    // Static URL + URLSearchParams + btoa + structuredClone resolves cleanly in dry-run
    const staticDry = await dryRunScript({
      workerPool: pool,
      code: `
        const u = new URL('https://api.example.com/v1/search')
        u.searchParams.set('q', atob(btoa('hello world')))
        const payload = structuredClone({ url: u.href })
        await tools.web_fetch(payload)
      `,
      bindings,
      toolSchemas,
    })
    assert.equal(staticDry.ok, true, JSON.stringify(staticDry))
    assert.equal(staticDry.truncated, undefined, JSON.stringify(staticDry))
    assert.equal(staticDry.calls.length, 1)
    assert.equal(staticDry.calls[0].input.value.url, 'https://api.example.com/v1/search?q=hello+world')
    assert.equal(staticDry.calls[0].input.tainted, false)

    // Invalid static type built via structuredClone is caught before real execution
    const badDry = await dryRunScript({
      workerPool: pool,
      code: `
        const payload = structuredClone({ url: 12345 })
        await tools.web_fetch(payload)
      `,
      bindings,
      toolSchemas,
    })
    assert.equal(badDry.ok, false, JSON.stringify(badDry))
    assert.match(badDry.message, /expects string, got integer/)

    // Dynamic tainted value passed through URL / URLSearchParams / atob / TextEncoder / structuredClone
    // must NOT crash dry-run and must preserve taint on the resulting tool argument.
    const taintedDry = await dryRunScript({
      workerPool: pool,
      code: `
        const slug = await tools.get_slug({})
        const u = new URL('https://api.example.com/items')
        u.searchParams.set('q', slug)
        const copy = structuredClone({ url: u.href, raw: atob(slug), enc: new TextEncoder().encode(slug) })
        await tools.web_fetch({ url: copy.url })
      `,
      bindings,
      toolSchemas,
    })
    assert.equal(taintedDry.ok, true, JSON.stringify(taintedDry))
    assert.equal(taintedDry.truncated, undefined, JSON.stringify(taintedDry))
    assert.equal(taintedDry.calls.length, 2)
    assert.ok(
      taintedDry.calls[1].input.tainted || taintedDry.calls[1].input.taintedPaths.includes('url'),
      `expected tainted url path, got ${JSON.stringify(taintedDry.calls[1].input)}`,
    )

    // Dry-run URLSearchParams retains known keys with tainted values so Object.fromEntries(sp)
    // satisfies required schema fields instead of dropping them, and URL <-> searchParams stay in sync.
    const paramsToObjDry = await dryRunScript({
      workerPool: pool,
      code: `
        const dynUrl = await tools.get_slug({})
        const sp = new URLSearchParams()
        sp.set('url', dynUrl)
        const trimmed = sp.get('url').trim()
        const payload = Object.fromEntries(sp)
        await tools.web_fetch(payload)

        const u = new URL('https://api.example.com/?mode=strict')
        u.search = dynUrl
        await tools.web_fetch({ url: u.searchParams.toString() })

        u.href = 'https://clean.example/?a=1'
        await tools.web_fetch({ url: u.searchParams.get('a') + '|' + trimmed })
      `,
      bindings,
      toolSchemas,
    })
    assert.equal(paramsToObjDry.ok, true, JSON.stringify(paramsToObjDry))
    assert.equal(paramsToObjDry.truncated, undefined, JSON.stringify(paramsToObjDry))
    assert.equal(paramsToObjDry.calls.length, 4)
    assert.ok(paramsToObjDry.calls[1].input.taintedPaths.includes('url'))
    assert.ok(paramsToObjDry.calls[2].input.taintedPaths.includes('url'))
    assert.ok(paramsToObjDry.calls[3].input.taintedPaths.includes('url'))
  })

  it('end-to-end: primitive false/0/null tool returns stay falsy inside script logic', async () => {
    const runRes = await pool.run({
      code: `
        const links = ['ok.md', 'missing1.md', 'missing2.md']
        const flags = await Promise.all(links.map(p => tools.check_exists({ path: p })))
        const broken = links.filter((_, i) => !flags[i])
        const zero = await tools.count_zero({})
        const missing = await tools.find_none({})
        return { broken, zeroType: typeof zero, zeroVal: zero, missing }
      `,
      bindings: [
        { path: ['check_exists'], toolName: 'check_exists' },
        { path: ['count_zero'], toolName: 'count_zero' },
        { path: ['find_none'], toolName: 'find_none' },
      ],
      onToolCall: async ({ toolName, input }) => {
        if (toolName === 'check_exists') {
          const exists = input.path === 'ok.md'
          return adaptToolResult(toolName, input, {
            isError: false,
            value: exists,
            content: [{ type: 'text', text: String(exists) }],
          }).value
        }
        if (toolName === 'count_zero') {
          return adaptToolResult(toolName, input, {
            isError: false,
            value: 0,
            content: [{ type: 'text', text: '0' }],
          }).value
        }
        return adaptToolResult(toolName, input, {
          isError: false,
          value: null,
          content: [{ type: 'text', text: 'null' }],
        }).value
      },
    }).result
    assert.equal(runRes.status, 'completed', JSON.stringify(runRes.error))
    assert.deepEqual(runRes.returnValue, {
      broken: ['missing1.md', 'missing2.md'],
      zeroType: 'number',
      zeroVal: 0,
      missing: null,
    })
  })
})
