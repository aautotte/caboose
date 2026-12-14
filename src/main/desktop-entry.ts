// On Linux the dock and the window list (GNOME under Wayland above all) take an app's icon from an installed .desktop
// file whose name matches the window's app id, not from the window: Wayland has no window icon for them to read. An
// AppImage installs nothing, so Caboose showed a generic icon. When it runs from an AppImage it writes its own entry
// and icons into the user's data folder, and rewrites them when the AppImage has moved.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** The app id Electron gives the window on Linux: package.json's `name`, plus `.desktop`. */
const DESKTOP_FILE = 'caboose.desktop'
const ICON_NAME = 'caboose'
const SIZES = [16, 24, 32, 48, 64, 128, 256, 512]
/** Marks an entry Caboose wrote, so one the user (or an AppImage manager) made is never overwritten. */
const MARK = 'X-Caboose-Written=true'

/**
 * Writes a path as one argument of a .desktop Exec line. The spec stacks three rules: inside double quotes, \, ", ` and
 * $ take a backslash; a literal % is written %% so it isn't read as a field code; and the key's value is a string, whose
 * own escaping doubles every backslash again. A path with a control character (a line break above all) can't be written
 * at all, so it gives null.
 */
function quoteExec(path: string): string | null {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what this rejects.
  if (/[\u0000-\u001f\u007f]/.test(path)) return null
  const quoted = path.replace(/[\\"`$]/g, (c) => `\\${c}`).replace(/%/g, '%%')
  return `"${quoted.replace(/\\/g, '\\\\')}"`
}

/** The .desktop entry that starts the AppImage at `appImage`, or null when its path can't go in an Exec line. */
export function desktopEntry(appImage: string, comment: string): string | null {
  const exec = quoteExec(appImage)
  if (exec === null) return null
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Caboose',
    `Comment=${comment}`,
    // --no-sandbox turns off Chromium's process sandbox, and has to: an AppImage can't start with it on many distros.
    // Chromium sandboxes through a user namespace or a setuid chrome-sandbox helper. Ubuntu 23.10 and later block
    // unprivileged user namespaces for apps without an AppArmor profile, and an AppImage is mounted nosuid, so neither
    // works and Electron aborts at start. The window keeps its other protections (see SECURITY.md).
    `Exec=${exec} --no-sandbox %U`,
    `Icon=${ICON_NAME}`,
    'Terminal=false',
    'Categories=Development;RevisionControl;',
    'StartupWMClass=caboose',
    MARK,
    ''
  ].join('\n')
}

/**
 * Installs Caboose's .desktop entry and icons for the current user when it runs from an AppImage on Linux. `iconDir`
 * holds `<size>x<size>.png` files. Does nothing elsewhere, and never throws: a missing icon is not worth a failed start.
 */
export function installDesktopEntry(iconDir: string, comment: string, env: NodeJS.ProcessEnv = process.env): void {
  const appImage = env.APPIMAGE
  if (process.platform !== 'linux' || !appImage) return
  try {
    const data = env.XDG_DATA_HOME || join(homedir(), '.local', 'share')
    const apps = join(data, 'applications')
    const file = join(apps, DESKTOP_FILE)
    const old = existsSync(file) ? readFileSync(file, 'utf8') : null
    if (old !== null && !old.includes(MARK)) return
    const entry = desktopEntry(appImage, comment)
    if (entry === null) return
    for (const size of SIZES) {
      const src = join(iconDir, `${size}x${size}.png`)
      if (!existsSync(src)) continue
      const dir = join(data, 'icons', 'hicolor', `${size}x${size}`, 'apps')
      const dest = join(dir, `${ICON_NAME}.png`)
      const png = readFileSync(src)
      if (existsSync(dest) && readFileSync(dest).equals(png)) continue
      mkdirSync(dir, { recursive: true })
      writeFileSync(dest, png)
    }
    if (old === entry) return
    mkdirSync(apps, { recursive: true })
    // Written beside it and renamed over, so a start killed mid-write leaves the old entry or the new one, never a
    // truncated file without MARK that every later start would take for the user's and leave broken. The temp name
    // doesn't end in .desktop, so launchers watching the folder ignore it.
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, entry)
    renameSync(tmp, file)
  } catch (e) {
    console.warn('Could not install the desktop entry:', e instanceof Error ? e.message : e)
  }
}
