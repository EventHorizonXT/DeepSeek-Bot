import { Directory, File, FileMode, Paths } from 'expo-file-system'
import { NativeModules, Platform } from 'react-native'
import { t } from '../ui/i18n.ts'
import { shareFile } from './share-file.ts'

// A photo as the computer sends it: the original bytes in base64 and their type.
export interface Photo { mime: string; data: string; name?: string }

// Android keeps a photo through MediaStore from Android 10 on, which asks for no
// storage permission. Older Android and other platforms have no such path here:
// there the share sheet is the way to keep a photo.
export function canSaveToGallery(): boolean {
  return Platform.OS === 'android' && typeof Platform.Version === 'number' && Platform.Version >= 29
}

const EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/bmp': 'bmp',
  'image/avif': 'avif',
}

// The type the gallery is told, which is the standard spelling of the photo's type.
const galleryMime = (mime: string) => (mime.toLowerCase() === 'image/jpg' ? 'image/jpeg' : mime.toLowerCase())

const fail = (code: string, message: string) => Object.assign(new Error(message), { code })

// Why a photo cannot be handed on at all, or undefined when it can. A format the gallery
// does not take (an SVG, say) is still shown, but it is never saved or shared.
export function photoUnavailable(photo: Photo): string | undefined {
  return EXTENSIONS[galleryMime(photo.mime)] === undefined ? t('This image format cannot be saved or shared') : undefined
}

// The gallery shows the row under the name it is given, and its type decides which
// apps show it: the name follows the bytes, whatever the computer called the photo.
export function galleryName(photo: Photo): string {
  const extension = EXTENSIONS[photo.mime.toLowerCase()]
  if (extension === undefined) throw fail('unsupported-format', t('This image format cannot be saved to the gallery'))
  const base = (photo.name ?? '').replace(/[\\/:\u0000-\u001f]/g, '_').replace(/\.[A-Za-z0-9]{1,5}$/, '').trim()
  return `${base === '' ? 'DS Bot' : base}.${extension}`
}

export async function saveImageToGallery(photo: Photo): Promise<void> {
  const media = NativeModules.DsBotMedia
  if (!canSaveToGallery() || media?.saveImage === undefined) throw fail('unsupported', t('Saving to the gallery is not available on this phone'))
  await media.saveImage(photo.data, galleryName(photo), galleryMime(photo.mime))
}

// What the viewer tells the user when a save does not go through.
export function saveFailure(error: unknown): string {
  const code = String((error as { code?: string })?.code ?? '')
  if (code === 'unsupported-format') return t('This image format cannot be saved to the gallery')
  if (code === 'unsupported') return t('Saving to the gallery is not available on this phone')
  return t('Could not save this photo to the gallery')
}

// The share sheet takes a file, so the photo is written to the cache first.
export async function shareImage(photo: Photo): Promise<void> {
  const dir = new Directory(Paths.cache, `photo-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  dir.create({ intermediates: true })
  const name = (photo.name ?? '').replace(/[\\/:\u0000-\u001f]/g, '_').trim() || `DS Bot.${EXTENSIONS[photo.mime.toLowerCase()] ?? 'img'}`
  const file = new File(dir, name)
  file.create()
  const handle = file.open(FileMode.Truncate)
  try {
    await handle.writeBytes(Uint8Array.from(atob(photo.data), char => char.charCodeAt(0)))
  } finally {
    handle.close()
  }
  await shareFile({ uri: file.uri, name: file.name, mime: photo.mime })
}
