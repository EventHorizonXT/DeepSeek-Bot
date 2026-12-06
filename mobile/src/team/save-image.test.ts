import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { after, before, test } from 'node:test'

interface Control {
  platform: { OS: string; Version: number | string }
  native: Record<string, unknown>
  saved: { data: string; name: string; mime: string }[]
  written: Uint8Array[]
  closed: number
  shared: { uri: string; name: string; mime: string }[]
}

const control: Control = {
  platform: { OS: 'android', Version: 33 },
  native: {},
  saved: [],
  written: [],
  closed: 0,
  shared: [],
}

let hooks: ReturnType<typeof registerHooks> | undefined
let save: typeof import('./save-image.ts')

before(async () => {
  ;(globalThis as any).__saveImageTest = control
  hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'expo-file-system') return { url: 'mock:expo-file-system', shortCircuit: true }
      if (specifier === 'react-native') return { url: 'mock:react-native', shortCircuit: true }
      if (specifier === './share-file.ts') return { url: 'mock:share-file', shortCircuit: true }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === 'mock:expo-file-system') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const Paths = { cache: '/mock-cache' }
            export const FileMode = { Truncate: 'truncate' }
            export class Directory {
              constructor(...parts) { this.uri = parts.join('/') }
              create() {}
            }
            export class File {
              constructor(dir, name) {
                this.name = name
                this.uri = dir.uri + '/' + name
              }
              create() {}
              open() {
                return {
                  async writeBytes(bytes) { globalThis.__saveImageTest.written.push(bytes) },
                  close() { globalThis.__saveImageTest.closed += 1 },
                }
              }
            }
          `,
        }
      }
      if (url === 'mock:react-native') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const Platform = globalThis.__saveImageTest.platform
            export const NativeModules = globalThis.__saveImageTest.native
          `,
        }
      }
      if (url === 'mock:share-file') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export async function shareFile(saved) { globalThis.__saveImageTest.shared.push(saved) }
          `,
        }
      }
      return nextLoad(url, context)
    },
  })
  save = await import('./save-image.ts')
})

after(() => {
  hooks?.deregister()
  delete (globalThis as any).__saveImageTest
})

test('the gallery name follows the bytes of the photo', () => {
  assert.equal(save.galleryName({ mime: 'image/png', data: '', name: 'screenshot.jpg' }), 'screenshot.png')
  assert.equal(save.galleryName({ mime: 'image/jpeg', data: '', name: 'a/b:c.jpg' }), 'a_b_c.jpg')
  assert.equal(save.galleryName({ mime: 'image/webp', data: '' }), 'DS Bot.webp')
  assert.throws(
    () => save.galleryName({ mime: 'image/svg+xml', data: '' }),
    (error: { code?: string }) => error.code === 'unsupported-format',
  )
})

test('only Android 10 and later save to the gallery, and only with the module', async () => {
  const photo = { mime: 'image/png', data: btoa('hello'), name: 'shot.png' }
  control.platform.OS = 'ios'
  assert.equal(save.canSaveToGallery(), false)
  control.platform.OS = 'android'
  control.platform.Version = 28
  assert.equal(save.canSaveToGallery(), false)
  await assert.rejects(() => save.saveImageToGallery(photo), (error: { code?: string }) => error.code === 'unsupported')

  control.platform.Version = 29
  assert.equal(save.canSaveToGallery(), true)
  control.native.DsBotMedia = undefined
  await assert.rejects(() => save.saveImageToGallery(photo), (error: { code?: string }) => error.code === 'unsupported')

  control.native.DsBotMedia = {
    saveImage: async (data: string, name: string, mime: string) => { control.saved.push({ data, name, mime }) },
  }
  await save.saveImageToGallery(photo)
  assert.deepEqual(control.saved, [{ data: btoa('hello'), name: 'shot.png', mime: 'image/png' }])
  // The gallery is told the standard spelling of a type.
  await save.saveImageToGallery({ mime: 'image/jpg', data: btoa('hello'), name: 'shot' })
  assert.deepEqual(control.saved[1], { data: btoa('hello'), name: 'shot.jpg', mime: 'image/jpeg' })
  assert.notEqual(save.saveFailure({ code: 'unsupported-format' }), save.saveFailure({ code: 'save-failed' }))
})

test('sharing writes the photo to the cache and hands that file to the share sheet', async () => {
  control.written = []
  control.closed = 0
  control.shared = []
  await save.shareImage({ mime: 'image/png', data: btoa('hello'), name: 'shot.png' })
  assert.equal(control.shared.length, 1)
  assert.equal(control.shared[0].name, 'shot.png')
  assert.equal(control.shared[0].mime, 'image/png')
  assert.deepEqual([...control.written[0]], [...new TextEncoder().encode('hello')])
  assert.equal(control.closed, 1)
})
