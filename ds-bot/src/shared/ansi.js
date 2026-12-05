// ANSI/terminal control cleanup for text that crosses from a CLI process into
// host state or the interface. CSI covers colors and cursor control; OSC covers
// hyperlinks/titles; the final rule covers the remaining single-sequence escapes.
const CSI = /(?:\u001b\[|\u009b)[\u0020-\u003f]*[\u0040-\u007e]/giu
const OSC = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/giu
const ESC = /\u001b[@-_]/giu

export function stripAnsi(value) {
  return String(value ?? '').replace(OSC, '').replace(CSI, '').replace(ESC, '')
}

const VERSION_SHAPE = /\d/u
const ERROR_SHAPE = /^(?:error|fatal|warning|usage|invalid|failed)\b/iu

// The first line that looks like a CLI version. Error/warning lines are never a
// version, even when the CLI exits 0 after printing them.
export function versionLineOf(value) {
  for (const line of stripAnsi(value).split(/\r?\n/u).map(line => line.trim())) {
    if (line !== '' && VERSION_SHAPE.test(line) && !ERROR_SHAPE.test(line)) return line
  }
  return ''
}
