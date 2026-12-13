// On Linux the dock and the window list (GNOME under Wayland above all) take an app's icon from an installed .desktop
// file whose name matches the window's app id, not from the window: Wayland has no window icon for them to read. An
// AppImage installs nothing, so Caboose showed a generic icon. When it runs from an AppImage it writes its own entry
// and icons into the user's data folder, and rewrites them when the AppImage has moved.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** The app id Electron gives the window on Linux: package.json's `name`, plus `.desktop`. */
const DESKTOP_FILE = 'caboose.desktop'
const ICON_NAME = 'caboose'
const SIZES = [16, 24, 32, 48, 64, 128, 256, 512]
/** Marks an entry Caboose wrote, so one the user (or an AppImage manager) made is never overwritten. */
const MARK = 'X-Caboose-Written=true'

/** Quotes a path for a .desktop Exec line (the spec's double-quote rules). */
function quoteExec(path: string): string {
  return `"${path.replace(/[\\"`$]/g, (c) => `\\${c}`)}"`
}

/** The .desktop entry that starts the AppImage at `appImage`. */
export function desktopEntry(appImage: string, comment: string): string {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Caboose',
    `Comment=${comment}`,
    `Exec=${quoteExec(appImage)} --no-sandbox %U`,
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
    const entry = desktopEntry(appImage, comment)
    if (old === entry) return
    mkdirSync(apps, { recursive: true })
    writeFileSync(file, entry)
  } catch (e) {
    console.warn('Could not install the desktop entry:', e instanceof Error ? e.message : e)
  }
}
