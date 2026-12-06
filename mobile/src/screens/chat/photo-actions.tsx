import { useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import * as Haptics from 'expo-haptics'
import { canSaveToGallery, photoUnavailable, saveFailure, saveImageToGallery, shareImage, type Photo } from '../../team/save-image.ts'
import { t } from '../../ui/i18n.ts'
import { radius, type as typeScale } from '../../ui/tokens.ts'

// What a photo viewer offers for the photo on screen: share it, and on Android 10 and
// later keep it in the gallery. Every viewer of a photo uses this one, so the feedback
// and the native path stay the same everywhere. When there is nothing to act on, the
// reason is said here instead of leaving two buttons that only fail when tapped.
export function PhotoActions({ photo, note, bottom }: { photo: Photo | undefined; note?: string; bottom: number }) {
  const [busy, setBusy] = useState<'save' | 'share' | undefined>(undefined)
  const [status, setStatus] = useState<string | undefined>(undefined)
  // A format the phone cannot hand on (an SVG, say) is shown, never saved or shared.
  const problem = photo === undefined ? undefined : photoUnavailable(photo)
  const act = async (kind: 'save' | 'share') => {
    if (photo === undefined || problem !== undefined || busy !== undefined) return
    setBusy(kind)
    setStatus(undefined)
    try {
      if (kind === 'save') {
        await saveImageToGallery(photo)
        setStatus(t('Saved to the gallery'))
      } else {
        await shareImage(photo)
      }
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {})
    } catch (error) {
      setStatus(kind === 'save' ? saveFailure(error) : t('Could not share this photo'))
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => {})
    } finally {
      setBusy(undefined)
    }
  }
  const off = photo === undefined || busy !== undefined
  const shown = status ?? problem ?? (photo === undefined ? note : undefined)
  // Nothing to act on and a reason for it: say the reason, offer nothing. A photo still
  // loading keeps its buttons, disabled, until it is there.
  const offered = problem === undefined && (photo !== undefined || note === undefined)
  return (
    <View style={[styles.actions, { bottom }]} pointerEvents="box-none">
      {shown === undefined ? null : <Text style={[typeScale.small, styles.status]}>{shown}</Text>}
      {offered ? (
        <View style={styles.row}>
          <Pressable accessibilityRole="button" disabled={off} onPress={() => act('share')} style={styles.action}>
            <Text style={[typeScale.settingsRow, styles.label]}>{busy === 'share' ? t('Sharing…') : t('Share')}</Text>
          </Pressable>
          {canSaveToGallery() ? (
            <Pressable accessibilityRole="button" disabled={off} onPress={() => act('save')} style={styles.action}>
              <Text style={[typeScale.settingsRow, styles.label]}>{busy === 'save' ? t('Saving…') : t('Save to gallery')}</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  actions: { position: 'absolute', left: 16, right: 16 },
  row: { flexDirection: 'row', justifyContent: 'center', gap: 12 },
  action: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 20, paddingVertical: 10, borderRadius: radius.pill, backgroundColor: 'rgba(255,255,255,0.16)' },
  label: { color: '#fff' },
  status: { color: '#fff', textAlign: 'center', marginBottom: 10 },
})
