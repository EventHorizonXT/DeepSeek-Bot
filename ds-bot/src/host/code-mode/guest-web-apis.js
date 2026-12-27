// Pure-JS, zero-IO Web APIs installed inside the QuickJS guest sandbox (and its dry-run
// counterpart) so scripts can rely on standard URL, URLSearchParams, TextEncoder,
// TextDecoder, atob, btoa, and structuredClone without touching host capabilities.
export const GUEST_WEB_APIS_SOURCE = String.raw`(function installGuestWebApis(dryHooks) {
  'use strict'

  const isTaintedValue = dryHooks && typeof dryHooks.isTaintedValue === 'function' ? dryHooks.isTaintedValue : null
  const makeTainted = dryHooks && typeof dryHooks.makeTainted === 'function' ? dryHooks.makeTainted : null

  const _ObjectKeys = Object.keys
  const _ObjectGetPrototypeOf = Object.getPrototypeOf
  const _ObjectCreate = Object.create
  const _ObjectDefineProperty = Object.defineProperty
  const _ArrayIsArray = Array.isArray
  const _ArrayBufferIsView = ArrayBuffer.isView
  const _StringFromCharCode = String.fromCharCode
  const _StringFromCodePoint = String.fromCodePoint
  const _MapPrototype = Map.prototype
  const _SetPrototype = Set.prototype
  const _DatePrototype = Date.prototype
  const _SymbolIterator = Symbol.iterator
  const _SymbolToStringTag = Symbol.toStringTag

  function makeDomError(name, message) {
    const err = new Error(message)
    err.name = name
    return err
  }

  // ---- UTF-8 byte encode / decode helpers ----
  function encodeUtf8Bytes(str) {
    const len = str.length
    const bytes = []
    for (let i = 0; i < len; i++) {
      let cp = str.charCodeAt(i)
      if (cp < 0x80) {
        bytes.push(cp)
      } else if (cp < 0x800) {
        bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f))
      } else if (cp >= 0xd800 && cp <= 0xdbff) {
        if (i + 1 < len) {
          const lo = str.charCodeAt(i + 1)
          if (lo >= 0xdc00 && lo <= 0xdfff) {
            cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00)
            i += 1
            bytes.push(
              0xf0 | (cp >> 18),
              0x80 | ((cp >> 12) & 0x3f),
              0x80 | ((cp >> 6) & 0x3f),
              0x80 | (cp & 0x3f),
            )
            continue
          }
        }
        bytes.push(0xef, 0xbf, 0xbd)
      } else if (cp >= 0xdc00 && cp <= 0xdfff) {
        bytes.push(0xef, 0xbf, 0xbd)
      } else {
        bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f))
      }
    }
    return new Uint8Array(bytes)
  }

  function decodeUtf8Strict(bytes, fatal, state) {
    const out = []
    let cp = state ? state.cp : 0
    let needed = state ? state.needed : 0
    let lower = state ? state.lower : 0x80
    let upper = state ? state.upper : 0xbf

    function emitError() {
      cp = 0
      needed = 0
      lower = 0x80
      upper = 0xbf
      if (fatal) {
        if (state) {
          state.cp = 0
          state.needed = 0
          state.lower = 0x80
          state.upper = 0xbf
        }
        throw new TypeError('The encoded data was not valid for encoding utf-8')
      }
      out.push('\uFFFD')
    }

    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i]
      if (needed === 0) {
        if (b <= 0x7f) {
          out.push(_StringFromCharCode(b))
        } else if (b >= 0xc2 && b <= 0xdf) {
          needed = 1
          cp = b & 0x1f
          lower = 0x80
          upper = 0xbf
        } else if (b >= 0xe0 && b <= 0xef) {
          needed = 2
          cp = b & 0x0f
          lower = b === 0xe0 ? 0xa0 : 0x80
          upper = b === 0xed ? 0x9f : 0xbf
        } else if (b >= 0xf0 && b <= 0xf4) {
          needed = 3
          cp = b & 0x07
          lower = b === 0xf0 ? 0x90 : 0x80
          upper = b === 0xf4 ? 0x8f : 0xbf
        } else {
          emitError()
        }
      } else if (b < lower || b > upper) {
        emitError()
        // Reprocess current byte as a fresh lead byte per WHATWG maximal subpart rule.
        i -= 1
      } else {
        lower = 0x80
        upper = 0xbf
        cp = (cp << 6) | (b & 0x3f)
        needed -= 1
        if (needed === 0) {
          out.push(_StringFromCodePoint(cp))
          cp = 0
        }
      }
    }

    if (state) {
      state.cp = cp
      state.needed = needed
      state.lower = lower
      state.upper = upper
    } else if (needed > 0) {
      emitError()
    }
    return out.join('')
  }

  // ---- atob / btoa (WHATWG HTML forgiving-base64) ----
  const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  const B64_LOOKUP = new Int16Array(128).fill(-1)
  for (let i = 0; i < B64_CHARS.length; i++) B64_LOOKUP[B64_CHARS.charCodeAt(i)] = i

  function btoa(data) {
    if (arguments.length === 0) {
      throw new TypeError("Failed to execute 'btoa': 1 argument required, but only 0 present.")
    }
    if (isTaintedValue && isTaintedValue(data)) return makeTainted()
    const str = String(data)
    const len = str.length
    const out = []
    for (let i = 0; i < len; i += 3) {
      const c0 = str.charCodeAt(i)
      if (c0 > 0xff) {
        throw makeDomError('InvalidCharacterError', 'The string to be encoded contains characters outside of the Latin1 range.')
      }
      const has1 = i + 1 < len
      const has2 = i + 2 < len
      const c1 = has1 ? str.charCodeAt(i + 1) : 0
      const c2 = has2 ? str.charCodeAt(i + 2) : 0
      if (c1 > 0xff || c2 > 0xff) {
        throw makeDomError('InvalidCharacterError', 'The string to be encoded contains characters outside of the Latin1 range.')
      }
      const n = (c0 << 16) | (c1 << 8) | c2
      out.push(
        B64_CHARS[(n >> 18) & 63],
        B64_CHARS[(n >> 12) & 63],
        has1 ? B64_CHARS[(n >> 6) & 63] : '=',
        has2 ? B64_CHARS[n & 63] : '=',
      )
    }
    return out.join('')
  }

  function atob(data) {
    if (arguments.length === 0) {
      throw new TypeError("Failed to execute 'atob': 1 argument required, but only 0 present.")
    }
    if (isTaintedValue && isTaintedValue(data)) return makeTainted()
    let str = String(data).replace(/[\t\n\f\r ]+/g, '')
    if (str.length % 4 === 0) {
      if (str.endsWith('==')) str = str.slice(0, -2)
      else if (str.endsWith('=')) str = str.slice(0, -1)
    }
    if (str.length % 4 === 1) {
      throw makeDomError('InvalidCharacterError', 'The string to be decoded is not correctly encoded.')
    }
    const out = []
    let buf = 0
    let bits = 0
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i)
      const val = code < 128 ? B64_LOOKUP[code] : -1
      if (val === -1) {
        throw makeDomError('InvalidCharacterError', 'The string to be decoded is not correctly encoded.')
      }
      buf = (buf << 6) | val
      bits += 6
      if (bits >= 8) {
        bits -= 8
        out.push(_StringFromCharCode((buf >> bits) & 0xff))
      }
    }
    return out.join('')
  }

  // ---- TextEncoder / TextDecoder (WHATWG Encoding Standard) ----
  class TextEncoder {
    get encoding() {
      return 'utf-8'
    }
    encode(input = '') {
      if (isTaintedValue && isTaintedValue(input)) return makeTainted()
      return encodeUtf8Bytes(input === undefined ? '' : String(input))
    }
    encodeInto(source, destination) {
      if (!(destination instanceof Uint8Array)) {
        throw new TypeError('The "destination" argument must be an instance of Uint8Array.')
      }
      if (isTaintedValue && isTaintedValue(source)) return { read: 0, written: 0 }
      const str = String(source)
      const maxOut = destination.length
      let read = 0
      let written = 0
      for (let i = 0; i < str.length; i++) {
        let cp = str.charCodeAt(i)
        let units = 1
        if (cp >= 0xd800 && cp <= 0xdbff) {
          if (i + 1 < str.length) {
            const lo = str.charCodeAt(i + 1)
            if (lo >= 0xdc00 && lo <= 0xdfff) {
              cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00)
              units = 2
            } else {
              cp = 0xfffd
            }
          } else {
            cp = 0xfffd
          }
        } else if (cp >= 0xdc00 && cp <= 0xdfff) {
          cp = 0xfffd
        }
        const need = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4
        if (written + need > maxOut) break
        if (need === 1) {
          destination[written++] = cp
        } else if (need === 2) {
          destination[written++] = 0xc0 | (cp >> 6)
          destination[written++] = 0x80 | (cp & 0x3f)
        } else if (need === 3) {
          destination[written++] = 0xe0 | (cp >> 12)
          destination[written++] = 0x80 | ((cp >> 6) & 0x3f)
          destination[written++] = 0x80 | (cp & 0x3f)
        } else {
          destination[written++] = 0xf0 | (cp >> 18)
          destination[written++] = 0x80 | ((cp >> 12) & 0x3f)
          destination[written++] = 0x80 | ((cp >> 6) & 0x3f)
          destination[written++] = 0x80 | (cp & 0x3f)
        }
        read += units
        if (units === 2) i += 1
      }
      return { read, written }
    }
  }
  _ObjectDefineProperty(TextEncoder.prototype, _SymbolToStringTag, { value: 'TextEncoder', configurable: true })

  // WHATWG Encoding Standard windows-1252 mapping for 0x80..0x9F.
  const WIN1252_HIGH = [
    0x20ac, 0x0081, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021,
    0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0x008d, 0x017d, 0x008f,
    0x0090, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014,
    0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0x009d, 0x017e, 0x0178,
  ]
  const UTF8_LABELS = new Set([
    'unicode-1-1-utf-8',
    'unicode11utf8',
    'unicode20utf8',
    'utf-8',
    'utf8',
    'x-unicode20utf8',
  ])
  const WIN1252_LABELS = new Set([
    'ansi_x3.4-1968',
    'ascii',
    'cp1252',
    'cp819',
    'csisolatin1',
    'ibm819',
    'iso-8859-1',
    'iso-ir-100',
    'iso8859-1',
    'iso88591',
    'iso_8859-1',
    'iso_8859-1:1987',
    'l1',
    'latin1',
    'us-ascii',
    'windows-1252',
    'x-cp1252',
  ])

  function toByteView(input) {
    if (input === undefined) return new Uint8Array(0)
    if (input instanceof ArrayBuffer) return new Uint8Array(input)
    if (_ArrayBufferIsView(input)) {
      return new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
    }
    throw new TypeError('The "input" argument must be an ArrayBuffer or ArrayBufferView.')
  }

  class TextDecoder {
    constructor(label = 'utf-8', options = {}) {
      const normalized = String(label).replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '').toLowerCase()
      if (UTF8_LABELS.has(normalized)) {
        this._encoding = 'utf-8'
      } else if (WIN1252_LABELS.has(normalized)) {
        this._encoding = 'windows-1252'
      } else {
        throw new RangeError('The encoding label provided (' + JSON.stringify(String(label)) + ') is invalid.')
      }
      const opts = options && typeof options === 'object' ? options : {}
      this._fatal = Boolean(opts.fatal)
      this._ignoreBOM = Boolean(opts.ignoreBOM)
      this._resetStream()
    }
    _resetStream() {
      this._bomSeen = false
      this._state = { cp: 0, needed: 0, lower: 0x80, upper: 0xbf }
    }
    get encoding() { return this._encoding }
    get fatal() { return this._fatal }
    get ignoreBOM() { return this._ignoreBOM }
    decode(input, options) {
      if (isTaintedValue && isTaintedValue(input)) return makeTainted()
      const stream = Boolean(options && typeof options === 'object' && options.stream)
      const bytes = toByteView(input)
      if (this._encoding === 'windows-1252') {
        const out = new Array(bytes.length)
        for (let i = 0; i < bytes.length; i++) {
          const b = bytes[i]
          out[i] = _StringFromCharCode(b >= 0x80 && b <= 0x9f ? WIN1252_HIGH[b - 0x80] : b)
        }
        return out.join('')
      }
      let text
      try {
        text = decodeUtf8Strict(bytes, this._fatal, this._state)
      } catch (err) {
        this._resetStream()
        throw err
      }
      if (!stream && this._state.needed > 0) {
        this._resetStream()
        if (this._fatal) {
          throw new TypeError('The encoded data was not valid for encoding utf-8')
        }
        text += '\uFFFD'
      }
      if (!this._ignoreBOM && !this._bomSeen && text.length > 0) {
        this._bomSeen = true
        if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
      }
      if (!stream) {
        this._resetStream()
      }
      return text
    }
  }
  _ObjectDefineProperty(TextDecoder.prototype, _SymbolToStringTag, { value: 'TextDecoder', configurable: true })

  // ---- URLSearchParams & URL (WHATWG URL Standard) ----
  const HEX_UPPER = '0123456789ABCDEF'
  function percentByte(b) {
    return '%' + HEX_UPPER[(b >> 4) & 0xf] + HEX_UPPER[b & 0xf]
  }

  function percentEncodeBytes(str, keepByte) {
    const bytes = encodeUtf8Bytes(str)
    const out = []
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i]
      if (keepByte(b)) out.push(_StringFromCharCode(b))
      else out.push(percentByte(b))
    }
    return out.join('')
  }

  function hexDigit(code) {
    if (code >= 0x30 && code <= 0x39) return code - 0x30
    if (code >= 0x41 && code <= 0x46) return code - 0x37
    if (code >= 0x61 && code <= 0x66) return code - 0x57
    return -1
  }

  function percentDecodeString(str) {
    const raw = encodeUtf8Bytes(str)
    const out = []
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === 0x25 && i + 2 < raw.length) {
        const hi = hexDigit(raw[i + 1])
        const lo = hexDigit(raw[i + 2])
        if (hi >= 0 && lo >= 0) {
          out.push((hi << 4) | lo)
          i += 2
          continue
        }
      }
      out.push(raw[i])
    }
    return decodeUtf8Strict(new Uint8Array(out), false, null)
  }

  function formEncode(str) {
    const bytes = encodeUtf8Bytes(str)
    const out = []
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i]
      if (b === 0x20) {
        out.push('+')
      } else if (
        b === 0x2a || b === 0x2d || b === 0x2e || b === 0x5f ||
        (b >= 0x30 && b <= 0x39) ||
        (b >= 0x41 && b <= 0x5a) ||
        (b >= 0x61 && b <= 0x7a)
      ) {
        out.push(_StringFromCharCode(b))
      } else {
        out.push(percentByte(b))
      }
    }
    return out.join('')
  }

  function formDecode(str) {
    return percentDecodeString(str.replace(/\+/g, ' '))
  }

  function parseQueryPairs(query) {
    const list = []
    if (!query) return list
    const raw = query.startsWith('?') ? query.slice(1) : query
    if (!raw) return list
    const parts = raw.split('&')
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]
      if (part === '') continue
      const eq = part.indexOf('=')
      if (eq === -1) {
        list.push([formDecode(part), ''])
      } else {
        list.push([formDecode(part.slice(0, eq)), formDecode(part.slice(eq + 1))])
      }
    }
    return list
  }

  class URLSearchParams {
    constructor(init = '') {
      this._list = []
      this._url = null
      this._tainted = false
      if (init === undefined || init === null || init === '') return
      if (isTaintedValue && isTaintedValue(init)) return makeTainted()
      if (typeof init === 'string') {
        this._list = parseQueryPairs(init)
      } else if (init instanceof URLSearchParams) {
        if (init._tainted) {
          this._tainted = true
          return
        }
        for (let i = 0; i < init._list.length; i++) {
          this._list.push([init._list[i][0], init._list[i][1]])
        }
      } else if (typeof init === 'object' && typeof init[_SymbolIterator] === 'function') {
        for (const pair of init) {
          if (isTaintedValue && isTaintedValue(pair)) {
            this._tainted = true
            return
          }
          if (pair === null || typeof pair !== 'object' || typeof pair[_SymbolIterator] !== 'function') {
            throw new TypeError('URLSearchParams iterable entry must be a [name, value] sequence.')
          }
          const items = Array.from(pair)
          if (items.length !== 2) {
            throw new TypeError('URLSearchParams iterable entry must have exactly 2 elements.')
          }
          if (isTaintedValue && (isTaintedValue(items[0]) || isTaintedValue(items[1]))) {
            this._tainted = true
            return
          }
          this._list.push([String(items[0]), String(items[1])])
        }
      } else if (typeof init === 'object') {
        const keys = _ObjectKeys(init)
        for (let i = 0; i < keys.length; i++) {
          const val = init[keys[i]]
          if (isTaintedValue && (isTaintedValue(keys[i]) || isTaintedValue(val))) {
            this._tainted = true
            return
          }
          this._list.push([String(keys[i]), String(val)])
        }
      } else {
        this._list = parseQueryPairs(String(init))
      }
    }
    _syncUrl() {
      if (this._url) {
        if (this._tainted) {
          this._url._tainted = true
          return
        }
        const s = this.toString()
        this._url._search = s ? '?' + s : ''
      }
    }
    get size() { return this._list.length }
    append(name, value) {
      if (arguments.length < 2) throw new TypeError("Failed to execute 'append' on 'URLSearchParams': 2 arguments required.")
      if (isTaintedValue && (isTaintedValue(name) || isTaintedValue(value))) {
        this._tainted = true
        this._syncUrl()
        return
      }
      this._list.push([String(name), String(value)])
      this._syncUrl()
    }
    delete(name, value) {
      if (arguments.length < 1) throw new TypeError("Failed to execute 'delete' on 'URLSearchParams': 1 argument required.")
      const k = String(name)
      const hasVal = value !== undefined
      const v = hasVal ? String(value) : ''
      const next = []
      for (let i = 0; i < this._list.length; i++) {
        const entry = this._list[i]
        if (entry[0] === k && (!hasVal || entry[1] === v)) continue
        next.push(entry)
      }
      this._list = next
      this._syncUrl()
    }
    get(name) {
      if (arguments.length < 1) throw new TypeError("Failed to execute 'get' on 'URLSearchParams': 1 argument required.")
      const k = String(name)
      for (let i = 0; i < this._list.length; i++) {
        if (this._list[i][0] === k) return this._list[i][1]
      }
      return null
    }
    getAll(name) {
      if (arguments.length < 1) throw new TypeError("Failed to execute 'getAll' on 'URLSearchParams': 1 argument required.")
      const k = String(name)
      const out = []
      for (let i = 0; i < this._list.length; i++) {
        if (this._list[i][0] === k) out.push(this._list[i][1])
      }
      return out
    }
    has(name, value) {
      if (arguments.length < 1) throw new TypeError("Failed to execute 'has' on 'URLSearchParams': 1 argument required.")
      const k = String(name)
      const hasVal = value !== undefined
      const v = hasVal ? String(value) : ''
      for (let i = 0; i < this._list.length; i++) {
        if (this._list[i][0] === k && (!hasVal || this._list[i][1] === v)) return true
      }
      return false
    }
    set(name, value) {
      if (arguments.length < 2) throw new TypeError("Failed to execute 'set' on 'URLSearchParams': 2 arguments required.")
      if (isTaintedValue && (isTaintedValue(name) || isTaintedValue(value))) {
        this._tainted = true
        this._syncUrl()
        return
      }
      const k = String(name)
      const v = String(value)
      let replaced = false
      const next = []
      for (let i = 0; i < this._list.length; i++) {
        const entry = this._list[i]
        if (entry[0] === k) {
          if (!replaced) {
            next.push([k, v])
            replaced = true
          }
        } else {
          next.push(entry)
        }
      }
      if (!replaced) next.push([k, v])
      this._list = next
      this._syncUrl()
    }
    sort() {
      this._list.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      this._syncUrl()
    }
    forEach(callback, thisArg) {
      if (typeof callback !== 'function') throw new TypeError('Callback must be a function.')
      for (let i = 0; i < this._list.length; i++) {
        callback.call(thisArg, this._list[i][1], this._list[i][0], this)
      }
    }
    *entries() {
      for (let i = 0; i < this._list.length; i++) yield [this._list[i][0], this._list[i][1]]
    }
    *keys() {
      for (let i = 0; i < this._list.length; i++) yield this._list[i][0]
    }
    *values() {
      for (let i = 0; i < this._list.length; i++) yield this._list[i][1]
    }
    toString() {
      if (this._tainted && makeTainted) return makeTainted()
      const out = []
      for (let i = 0; i < this._list.length; i++) {
        out.push(formEncode(this._list[i][0]) + '=' + formEncode(this._list[i][1]))
      }
      return out.join('&')
    }
  }
  URLSearchParams.prototype[_SymbolIterator] = URLSearchParams.prototype.entries
  _ObjectDefineProperty(URLSearchParams.prototype, _SymbolToStringTag, { value: 'URLSearchParams', configurable: true })

  const SPECIAL_PORTS = {
    'http:': '80',
    'https:': '443',
    'ws:': '80',
    'wss:': '443',
    'ftp:': '21',
    'file:': null,
  }
  const SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*$/
  const FULL_SCHEME_RE = /^([A-Za-z][A-Za-z0-9+.-]*):([\s\S]*)$/

  function isSpecialProtocol(protocol) {
    return Object.hasOwn(SPECIAL_PORTS, protocol)
  }

  function keepUserinfoByte(b) {
    return b > 0x20 && b < 0x7f && b !== 0x22 && b !== 0x23 && b !== 0x2f && b !== 0x3a &&
      b !== 0x3b && b !== 0x3c && b !== 0x3d && b !== 0x3e && b !== 0x3f && b !== 0x40 &&
      b !== 0x5b && b !== 0x5c && b !== 0x5d && b !== 0x5e && b !== 0x60 && b !== 0x7b &&
      b !== 0x7c && b !== 0x7d
  }
  function keepPathByte(b) {
    return b > 0x20 && b < 0x7f && b !== 0x22 && b !== 0x23 && b !== 0x3c && b !== 0x3e &&
      b !== 0x3f && b !== 0x60 && b !== 0x7b && b !== 0x7d
  }
  function keepQueryByte(b, special) {
    return b > 0x20 && b < 0x7f && b !== 0x22 && b !== 0x23 && b !== 0x3c && b !== 0x3e && (!special || b !== 0x27)
  }
  function keepHashByte(b) {
    return b > 0x1f && b < 0x7f && b !== 0x20 && b !== 0x22 && b !== 0x3c && b !== 0x3e && b !== 0x60
  }

  function isSingleDotSegment(seg) {
    return seg === '.' || seg.toLowerCase() === '%2e'
  }
  function isDoubleDotSegment(seg) {
    const low = seg.toLowerCase()
    return low === '..' || low === '.%2e' || low === '%2e.' || low === '%2e%2e'
  }

  function normalizePathSegments(rawPath, forceLeadingSlash) {
    if (!rawPath) return forceLeadingSlash ? '/' : ''
    const hasLeading = rawPath.startsWith('/')
    const input = hasLeading ? rawPath.slice(1) : rawPath
    const parts = input.split('/')
    const stack = []
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i]
      if (isDoubleDotSegment(seg)) {
        if (stack.length > 0) stack.pop()
        if (i === parts.length - 1) stack.push('')
      } else if (isSingleDotSegment(seg)) {
        if (i === parts.length - 1) stack.push('')
      } else {
        stack.push(percentEncodeBytes(seg, keepPathByte))
      }
    }
    const joined = stack.join('/')
    return (hasLeading || forceLeadingSlash) ? '/' + joined : joined
  }

  function parseAuthority(rawAuth, protocol) {
    const special = isSpecialProtocol(protocol)
    let userinfo = ''
    let hostPort = rawAuth
    const atIdx = rawAuth.lastIndexOf('@')
    if (atIdx !== -1) {
      userinfo = rawAuth.slice(0, atIdx)
      hostPort = rawAuth.slice(atIdx + 1)
    }
    let username = ''
    let password = ''
    if (userinfo) {
      const colonIdx = userinfo.indexOf(':')
      if (colonIdx === -1) {
        username = percentEncodeBytes(userinfo, keepUserinfoByte)
      } else {
        username = percentEncodeBytes(userinfo.slice(0, colonIdx), keepUserinfoByte)
        password = percentEncodeBytes(userinfo.slice(colonIdx + 1), keepUserinfoByte)
      }
    }

    let hostname = ''
    let port = ''
    if (hostPort.startsWith('[')) {
      const closeIdx = hostPort.indexOf(']')
      if (closeIdx === -1) throw new TypeError('Invalid URL')
      const ipv6Body = hostPort.slice(1, closeIdx).toLowerCase()
      if (!/^[0-9a-f:.]+$/.test(ipv6Body)) throw new TypeError('Invalid URL')
      hostname = '[' + ipv6Body + ']'
      const rest = hostPort.slice(closeIdx + 1)
      if (rest.length > 0) {
        if (!rest.startsWith(':')) throw new TypeError('Invalid URL')
        port = rest.slice(1)
      }
    } else {
      const colonIdx = hostPort.lastIndexOf(':')
      if (colonIdx !== -1) {
        hostname = hostPort.slice(0, colonIdx)
        port = hostPort.slice(colonIdx + 1)
      } else {
        hostname = hostPort
      }
      if (special && protocol !== 'file:' && hostname.length === 0) {
        throw new TypeError('Invalid URL')
      }
      if (special && /[\t\n\r #%/:<>?@[\\\]^|]/.test(hostname)) {
        throw new TypeError('Invalid URL')
      }
      hostname = hostname.toLowerCase()
    }

    if (port.length > 0) {
      if (!/^\d+$/.test(port)) throw new TypeError('Invalid URL')
      const portNum = Number(port)
      if (!Number.isInteger(portNum) || portNum < 0 || portNum > 65535) {
        throw new TypeError('Invalid URL')
      }
      const normPort = String(portNum)
      port = SPECIAL_PORTS[protocol] === normPort ? '' : normPort
    }
    if (protocol === 'file:') port = ''
    return { username, password, hostname, port }
  }

  function parseUrlRecord(rawInput, baseRecord) {
    const trimmed = String(rawInput).replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '').replace(/[\t\n\r]/g, '')
    const schemeMatch = FULL_SCHEME_RE.exec(trimmed)
    let protocol = ''
    let rest = ''
    let hasAuthority = false
    let username = ''
    let password = ''
    let hostname = ''
    let port = ''
    let pathname = ''
    let search = ''
    let hash = ''

    if (schemeMatch) {
      protocol = schemeMatch[1].toLowerCase() + ':'
      rest = schemeMatch[2]
      const special = isSpecialProtocol(protocol)
      const hashIdx = rest.indexOf('#')
      if (hashIdx !== -1) {
        const rawHash = rest.slice(hashIdx + 1)
        hash = rawHash ? '#' + percentEncodeBytes(rawHash, keepHashByte) : ''
        rest = rest.slice(0, hashIdx)
      }
      const queryIdx = rest.indexOf('?')
      if (queryIdx !== -1) {
        const rawQuery = rest.slice(queryIdx + 1)
        search = rawQuery ? '?' + percentEncodeBytes(rawQuery, b => keepQueryByte(b, special)) : ''
        rest = rest.slice(0, queryIdx)
      }
      if (special && protocol !== 'file:') {
        rest = rest.replace(/\\/g, '/')
        if (rest.startsWith('//')) {
          rest = rest.slice(2)
        } else if (baseRecord && baseRecord.protocol === protocol) {
          // Special relative URL with same scheme as base (e.g. "http:foo" against "http://a/b").
          return parseUrlRecord(rest + search + hash, baseRecord)
        } else {
          rest = rest.replace(/^\/+/, '')
        }
        hasAuthority = true
        const slashIdx = rest.indexOf('/')
        const authPart = slashIdx === -1 ? rest : rest.slice(0, slashIdx)
        const pathPart = slashIdx === -1 ? '/' : rest.slice(slashIdx)
        const auth = parseAuthority(authPart, protocol)
        username = auth.username
        password = auth.password
        hostname = auth.hostname
        port = auth.port
        pathname = normalizePathSegments(pathPart, true)
      } else if (protocol === 'file:') {
        rest = rest.replace(/\\/g, '/')
        hasAuthority = true
        if (rest.startsWith('//')) {
          rest = rest.slice(2)
          const slashIdx = rest.indexOf('/')
          const authPart = slashIdx === -1 ? rest : rest.slice(0, slashIdx)
          const pathPart = slashIdx === -1 ? '/' : rest.slice(slashIdx)
          const auth = parseAuthority(authPart, protocol)
          hostname = auth.hostname === 'localhost' ? '' : auth.hostname
          pathname = normalizePathSegments(pathPart, true)
        } else {
          pathname = normalizePathSegments(rest || '/', true)
        }
      } else if (rest.startsWith('//')) {
        hasAuthority = true
        rest = rest.slice(2)
        const slashIdx = rest.indexOf('/')
        const authPart = slashIdx === -1 ? rest : rest.slice(0, slashIdx)
        const pathPart = slashIdx === -1 ? '' : rest.slice(slashIdx)
        const auth = parseAuthority(authPart, protocol)
        username = auth.username
        password = auth.password
        hostname = auth.hostname
        port = auth.port
        pathname = pathPart ? normalizePathSegments(pathPart, true) : ''
      } else {
        pathname = percentEncodeBytes(rest, b => b > 0x1f && b < 0x7f)
      }
      return { protocol, hasAuthority, username, password, hostname, port, pathname, search, hash }
    }

    if (!baseRecord) {
      throw new TypeError('Invalid URL')
    }
    if (!baseRecord.hasAuthority && !trimmed.startsWith('#') && trimmed !== '') {
      throw new TypeError('Invalid URL')
    }

    protocol = baseRecord.protocol
    const special = isSpecialProtocol(protocol)
    rest = special ? trimmed.replace(/\\/g, '/') : trimmed

    const hashIdx = rest.indexOf('#')
    if (hashIdx !== -1) {
      const rawHash = rest.slice(hashIdx + 1)
      hash = rawHash ? '#' + percentEncodeBytes(rawHash, keepHashByte) : ''
      rest = rest.slice(0, hashIdx)
    }

    if (rest === '') {
      return {
        protocol: baseRecord.protocol,
        hasAuthority: baseRecord.hasAuthority,
        username: baseRecord.username,
        password: baseRecord.password,
        hostname: baseRecord.hostname,
        port: baseRecord.port,
        pathname: baseRecord.pathname,
        search: baseRecord.search,
        hash,
      }
    }

    if (rest.startsWith('//')) {
      return parseUrlRecord(protocol + rest + hash, null)
    }

    const queryIdx = rest.indexOf('?')
    if (queryIdx !== -1) {
      const rawQuery = rest.slice(queryIdx + 1)
      search = rawQuery ? '?' + percentEncodeBytes(rawQuery, b => keepQueryByte(b, special)) : ''
      rest = rest.slice(0, queryIdx)
    }

    hasAuthority = baseRecord.hasAuthority
    username = baseRecord.username
    password = baseRecord.password
    hostname = baseRecord.hostname
    port = baseRecord.port

    if (rest === '') {
      pathname = baseRecord.pathname
    } else if (rest.startsWith('/')) {
      pathname = normalizePathSegments(rest, true)
    } else {
      const basePath = baseRecord.pathname || '/'
      const lastSlash = basePath.lastIndexOf('/')
      const baseDir = lastSlash >= 0 ? basePath.slice(0, lastSlash + 1) : '/'
      pathname = normalizePathSegments(baseDir + rest, true)
    }

    return { protocol, hasAuthority, username, password, hostname, port, pathname, search, hash }
  }

  class URL {
    constructor(input, base) {
      if (arguments.length === 0) {
        throw new TypeError("Failed to construct 'URL': 1 argument required, but only 0 present.")
      }
      if (isTaintedValue && (isTaintedValue(input) || (base !== undefined && isTaintedValue(base)))) {
        return makeTainted()
      }
      let baseRecord = null
      if (base !== undefined) {
        baseRecord = base instanceof URL ? base._toRecord() : parseUrlRecord(base, null)
      }
      const rec = parseUrlRecord(input, baseRecord)
      this._tainted = false
      this._applyRecord(rec)
      this._searchParams = new URLSearchParams(this._search)
      this._searchParams._url = this
    }
    _applyRecord(rec) {
      this._protocol = rec.protocol
      this._hasAuthority = rec.hasAuthority
      this._username = rec.username
      this._password = rec.password
      this._hostname = rec.hostname
      this._port = rec.port
      this._pathname = rec.pathname
      this._search = rec.search
      this._hash = rec.hash
      if (this._searchParams) {
        this._searchParams._list = parseQueryPairs(this._search)
      }
    }
    _toRecord() {
      return {
        protocol: this._protocol,
        hasAuthority: this._hasAuthority,
        username: this._username,
        password: this._password,
        hostname: this._hostname,
        port: this._port,
        pathname: this._pathname,
        search: this._search,
        hash: this._hash,
      }
    }
    get href() {
      if (this._tainted && makeTainted) return makeTainted()
      let out = this._protocol
      if (this._hasAuthority) {
        out += '//'
        if (this._username || this._password) {
          out += this._username
          if (this._password) out += ':' + this._password
          out += '@'
        }
        out += this.host
      }
      out += this._pathname + this._search + this._hash
      return out
    }
    set href(val) {
      if (isTaintedValue && isTaintedValue(val)) {
        this._tainted = true
        return
      }
      const rec = parseUrlRecord(val, null)
      this._tainted = false
      this._applyRecord(rec)
    }
    get origin() {
      if (this._tainted && makeTainted) return makeTainted()
      if (
        this._protocol === 'http:' ||
        this._protocol === 'https:' ||
        this._protocol === 'ws:' ||
        this._protocol === 'wss:' ||
        this._protocol === 'ftp:'
      ) {
        return this._protocol + '//' + this.host
      }
      return 'null'
    }
    get protocol() { return this._tainted && makeTainted ? makeTainted() : this._protocol }
    set protocol(val) {
      if (isTaintedValue && isTaintedValue(val)) {
        this._tainted = true
        return
      }
      const raw = String(val).replace(/:$/, '').toLowerCase()
      if (!SCHEME_RE.test(raw)) return
      const next = raw + ':'
      if (isSpecialProtocol(this._protocol) !== isSpecialProtocol(next)) return
      this._protocol = next
      if (SPECIAL_PORTS[next] && this._port === SPECIAL_PORTS[next]) this._port = ''
      if (next === 'file:') this._port = ''
    }
    get username() { return this._tainted && makeTainted ? makeTainted() : this._username }
    set username(val) {
      if (isTaintedValue && isTaintedValue(val)) {
        this._tainted = true
        return
      }
      if (!this._hasAuthority || this._protocol === 'file:') return
      this._username = percentEncodeBytes(String(val), keepUserinfoByte)
    }
    get password() { return this._tainted && makeTainted ? makeTainted() : this._password }
    set password(val) {
      if (isTaintedValue && isTaintedValue(val)) {
        this._tainted = true
        return
      }
      if (!this._hasAuthority || this._protocol === 'file:') return
      this._password = percentEncodeBytes(String(val), keepUserinfoByte)
    }
    get host() {
      if (this._tainted && makeTainted) return makeTainted()
      return this._port ? this._hostname + ':' + this._port : this._hostname
    }
    set host(val) {
      if (isTaintedValue && isTaintedValue(val)) {
        this._tainted = true
        return
      }
      if (!this._hasAuthority) return
      const str = String(val)
      if (str.includes('@')) return
      try {
        const auth = parseAuthority(str, this._protocol)
        this._hostname = auth.hostname
        this._port = auth.port
      } catch {
        // WHATWG URL setters ignore invalid host assignments.
      }
    }
    get hostname() { return this._tainted && makeTainted ? makeTainted() : this._hostname }
    set hostname(val) {
      if (isTaintedValue && isTaintedValue(val)) {
        this._tainted = true
        return
      }
      if (!this._hasAuthority) return
      const str = String(val)
      if (str.includes('@') || (!str.startsWith('[') && str.includes(':'))) return
      try {
        const auth = parseAuthority(str, this._protocol)
        this._hostname = auth.hostname
      } catch {
        // Ignore invalid hostname assignments.
      }
    }
    get port() { return this._tainted && makeTainted ? makeTainted() : this._port }
    set port(val) {
      if (isTaintedValue && isTaintedValue(val)) {
        this._tainted = true
        return
      }
      if (!this._hasAuthority || this._protocol === 'file:') return
      const str = String(val).trim()
      if (str === '') {
        this._port = ''
        return
      }
      const m = /^(\d+)/.exec(str)
      if (!m) return
      const portNum = Number(m[1])
      if (!Number.isInteger(portNum) || portNum < 0 || portNum > 65535) return
      const normPort = String(portNum)
      this._port = SPECIAL_PORTS[this._protocol] === normPort ? '' : normPort
    }
    get pathname() { return this._tainted && makeTainted ? makeTainted() : this._pathname }
    set pathname(val) {
      if (isTaintedValue && isTaintedValue(val)) {
        this._tainted = true
        return
      }
      const str = String(val)
      if (!this._hasAuthority) {
        this._pathname = percentEncodeBytes(str, b => b > 0x1f && b < 0x7f)
        return
      }
      const special = isSpecialProtocol(this._protocol)
      this._pathname = normalizePathSegments(special ? str.replace(/\\/g, '/') : str, true)
    }
    get search() { return this._tainted && makeTainted ? makeTainted() : this._search }
    set search(val) {
      if (isTaintedValue && isTaintedValue(val)) {
        this._tainted = true
        return
      }
      const str = String(val)
      if (str === '' || str === '?') {
        this._search = ''
      } else {
        const raw = str.startsWith('?') ? str.slice(1) : str
        const special = isSpecialProtocol(this._protocol)
        this._search = '?' + percentEncodeBytes(raw, b => keepQueryByte(b, special))
      }
      this._searchParams._tainted = false
      this._searchParams._list = parseQueryPairs(this._search)
    }
    get searchParams() { return this._searchParams }
    get hash() { return this._tainted && makeTainted ? makeTainted() : this._hash }
    set hash(val) {
      if (isTaintedValue && isTaintedValue(val)) {
        this._tainted = true
        return
      }
      const str = String(val)
      if (str === '' || str === '#') {
        this._hash = ''
      } else {
        const raw = str.startsWith('#') ? str.slice(1) : str
        this._hash = '#' + percentEncodeBytes(raw, keepHashByte)
      }
    }
    toString() { return this.href }
    toJSON() { return this.href }
    static canParse(input, base) {
      if (isTaintedValue && (isTaintedValue(input) || (base !== undefined && isTaintedValue(base)))) {
        return true
      }
      try {
        new URL(input, base)
        return true
      } catch {
        return false
      }
    }
    static parse(input, base) {
      if (isTaintedValue && (isTaintedValue(input) || (base !== undefined && isTaintedValue(base)))) {
        return makeTainted()
      }
      try {
        return new URL(input, base)
      } catch {
        return null
      }
    }
  }
  _ObjectDefineProperty(URL.prototype, _SymbolToStringTag, { value: 'URL', configurable: true })

  // ---- structuredClone (HTML Structured Clone Algorithm) ----
  const ERROR_CTORS = {
    Error,
    EvalError,
    RangeError,
    ReferenceError,
    SyntaxError,
    TypeError,
    URIError,
  }
  if (typeof AggregateError === 'function') ERROR_CTORS.AggregateError = AggregateError

  function cloneArrayBuffer(buf, seen) {
    if (seen.has(buf)) return seen.get(buf)
    if (buf.detached) {
      throw makeDomError('DataCloneError', 'Cannot clone a detached ArrayBuffer.')
    }
    const copy = buf.slice(0)
    seen.set(buf, copy)
    return copy
  }

  function cloneValue(val, seen) {
    if (isTaintedValue && isTaintedValue(val)) return makeTainted()
    if (val === null || val === undefined) return val
    const t = typeof val
    if (t === 'boolean' || t === 'number' || t === 'string' || t === 'bigint') return val
    if (t === 'function' || t === 'symbol') {
      throw makeDomError('DataCloneError', 'Value of type ' + t + ' cannot be cloned.')
    }
    if (seen.has(val)) return seen.get(val)

    if (val instanceof Date) {
      const copy = new Date(_DatePrototype.getTime.call(val))
      seen.set(val, copy)
      return copy
    }
    if (val instanceof RegExp) {
      const copy = new RegExp(val.source, val.flags)
      seen.set(val, copy)
      return copy
    }
    if (val instanceof Boolean) {
      const copy = new Boolean(val.valueOf())
      seen.set(val, copy)
      return copy
    }
    if (val instanceof Number) {
      const copy = new Number(val.valueOf())
      seen.set(val, copy)
      return copy
    }
    if (val instanceof String) {
      const copy = new String(val.valueOf())
      seen.set(val, copy)
      return copy
    }
    if (val instanceof ArrayBuffer) {
      return cloneArrayBuffer(val, seen)
    }
    if (_ArrayBufferIsView(val)) {
      const clonedBuf = cloneArrayBuffer(val.buffer, seen)
      let copy
      if (val instanceof DataView) {
        copy = new DataView(clonedBuf, val.byteOffset, val.byteLength)
      } else {
        const Ctor = val.constructor
        copy = new Ctor(clonedBuf, val.byteOffset, val.length)
      }
      seen.set(val, copy)
      return copy
    }
    if (val instanceof Map) {
      const copy = new Map()
      seen.set(val, copy)
      _MapPrototype.forEach.call(val, (v, k) => {
        copy.set(cloneValue(k, seen), cloneValue(v, seen))
      })
      return copy
    }
    if (val instanceof Set) {
      const copy = new Set()
      seen.set(val, copy)
      _SetPrototype.forEach.call(val, v => {
        copy.add(cloneValue(v, seen))
      })
      return copy
    }
    if (val instanceof Error) {
      const Ctor = Object.hasOwn(ERROR_CTORS, val.name) ? ERROR_CTORS[val.name] : Error
      const msg = typeof val.message === 'string' ? val.message : ''
      const copy = Ctor === ERROR_CTORS.AggregateError && typeof AggregateError === 'function'
        ? new AggregateError([], msg)
        : new Ctor(msg)
      seen.set(val, copy)
      if (Ctor === ERROR_CTORS.AggregateError && typeof AggregateError === 'function') {
        copy.errors = _ArrayIsArray(val.errors) ? val.errors.map(e => cloneValue(e, seen)) : []
      }
      if (typeof val.name === 'string' && val.name !== copy.name) copy.name = val.name
      if (typeof val.stack === 'string') copy.stack = val.stack
      if ('cause' in val) {
        _ObjectDefineProperty(copy, 'cause', {
          value: cloneValue(val.cause, seen),
          writable: true,
          enumerable: false,
          configurable: true,
        })
      }
      return copy
    }
    if (val instanceof WeakMap || val instanceof WeakSet || val instanceof Promise) {
      throw makeDomError('DataCloneError', 'Object cannot be cloned.')
    }
    if (_ArrayIsArray(val)) {
      const copy = new Array(val.length)
      seen.set(val, copy)
      const keys = _ObjectKeys(val)
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i]
        _ObjectDefineProperty(copy, k, {
          value: cloneValue(val[k], seen),
          writable: true,
          enumerable: true,
          configurable: true,
        })
      }
      return copy
    }

    const proto = _ObjectGetPrototypeOf(val)
    const copy = proto === null ? _ObjectCreate(null) : {}
    seen.set(val, copy)
    const keys = _ObjectKeys(val)
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]
      _ObjectDefineProperty(copy, k, {
        value: cloneValue(val[k], seen),
        writable: true,
        enumerable: true,
        configurable: true,
      })
    }
    return copy
  }

  function structuredClone(value, options) {
    if (arguments.length === 0) {
      throw new TypeError("Failed to execute 'structuredClone': 1 argument required, but only 0 present.")
    }
    if (isTaintedValue && isTaintedValue(value)) return makeTainted()
    const seen = new Map()
    const transferList = []
    if (options !== undefined && options !== null) {
      if (typeof options !== 'object') throw new TypeError('structuredClone options must be an object.')
      if (options.transfer !== undefined) {
        if (typeof options.transfer[_SymbolIterator] !== 'function') {
          throw new TypeError('structuredClone transfer option must be iterable.')
        }
        const seenTransfer = new Set()
        for (const item of options.transfer) {
          if (!(item instanceof ArrayBuffer)) {
            throw makeDomError('DataCloneError', 'Transferable item must be an ArrayBuffer.')
          }
          if (seenTransfer.has(item)) {
            throw makeDomError('DataCloneError', 'Duplicate ArrayBuffer in transfer list.')
          }
          if (item.detached) {
            throw makeDomError('DataCloneError', 'Cannot transfer a detached ArrayBuffer.')
          }
          seenTransfer.add(item)
          transferList.push(item)
        }
      }
    }
    const result = cloneValue(value, seen)
    for (let i = 0; i < transferList.length; i++) {
      const buf = transferList[i]
      if (!buf.detached && typeof buf.transfer === 'function') {
        buf.transfer()
      }
    }
    return result
  }

  const webGlobals = {
    atob,
    btoa,
    TextEncoder,
    TextDecoder,
    URL,
    URLSearchParams,
    structuredClone,
  }
  for (const name of _ObjectKeys(webGlobals)) {
    _ObjectDefineProperty(globalThis, name, {
      value: webGlobals[name],
      writable: true,
      enumerable: false,
      configurable: true,
    })
  }
})`
