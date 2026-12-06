import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

// Streaming's source, compiled on its own and driven through its feed handler. The order
// the link delivers events in is covered by link-sync.test.ts, with the real link.
function mountStreaming() {
  const source = readFileSync(new URL('../Chat.tsx', import.meta.url), 'utf8')
  const component = source.slice(source.indexOf('function Streaming('), source.indexOf('\nconst type ='))
  const { outputText } = ts.transpileModule(component, { compilerOptions: { jsx: ts.JsxEmit.React } })
  let listener: (event: string, data?: any) => void = () => {}
  let text = ''
  const render = runInNewContext(`${outputText}\nStreaming`, {
    useTeam: () => ({ onFeed: (fn: typeof listener) => { listener = fn; return () => {} } }),
    useState: () => [text, (value: string) => { text = value }],
    useEffect: (fn: () => void) => fn(),
    React: { createElement: () => null },
    Item: () => null,
  })
  render({ sessionId: 's1' })
  return {
    feed: (event: string, data?: any) => listener(event, data),
    emit: (data: any) => listener('stream', { sessionId: 's1', attemptId: 'a1', ...data }),
    text: () => text,
  }
}

test('Streaming clears all attempts on hello before rebuilding from replay', () => {
  const chat = mountStreaming()
  chat.emit({ phase: 'start' })
  chat.emit({ text: 'Before' })
  assert.equal(chat.text(), 'Before')
  chat.feed('hello', {})
  assert.equal(chat.text(), '')
  chat.emit({ phase: 'start' })
  chat.emit({ text: 'BeforeGap' })
  assert.equal(chat.text(), 'BeforeGap')
  chat.emit({ text: 'After' })
  assert.equal(chat.text(), 'BeforeGapAfter')
  chat.feed('hello', {})
  chat.emit({ phase: 'start', attemptId: 'a2' })
  chat.emit({ text: 'New reply', attemptId: 'a2' })
  assert.equal(chat.text(), 'New reply')
  chat.emit({ phase: 'end', attemptId: 'a2' })
  assert.equal(chat.text(), '')
  chat.feed('stream', { sessionId: 'other', text: 'ignored' })
  assert.equal(chat.text(), '')
})

test('Streaming drops an attempt whose end was lost with the link, then follows the new one', () => {
  const chat = mountStreaming()
  chat.emit({ phase: 'start' })
  chat.emit({ text: '如果想' })
  assert.equal(chat.text(), '如果想')
  // The reply is saved while the phone's link is down, so its `end` never arrives: the new
  // connection says hello, and what the old link left behind goes.
  chat.feed('hello', { boot: 'second' })
  assert.equal(chat.text(), '')
  // A turn still streaming on the new connection builds its bubble again and ends clean.
  chat.emit({ phase: 'start', attemptId: 'a2' })
  chat.emit({ text: '接着写', attemptId: 'a2' })
  assert.equal(chat.text(), '接着写')
  chat.emit({ phase: 'end', attemptId: 'a2' })
  assert.equal(chat.text(), '')
})
