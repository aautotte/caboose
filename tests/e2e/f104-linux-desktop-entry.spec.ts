// F104: run from an AppImage on Linux, Caboose installs its .desktop entry and icons, so the dock shows its icon.
import { test, expect } from '@playwright/test'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launch, seed } from './harness'

const data = join(seed, 'desktop-entry-data')
const entry = join(data, 'applications', 'caboose.desktop')

test.skip(process.platform !== 'linux', 'Only Linux reads app icons from .desktop files.')
test.beforeEach(() => rmSync(data, { recursive: true, force: true }))

test('F104-H1 an AppImage installs its desktop entry and icons, and follows the AppImage when it moves', async () => {
  let h = await launch('desktop-entry', { open: [], extraEnv: { APPIMAGE: '/opt/apps/Caboose 1.AppImage', XDG_DATA_HOME: data } })
  // The entry is written before the window is made, so it is there once launch returns.
  const text = readFileSync(entry, 'utf8')
  expect(text).toContain('Exec="/opt/apps/Caboose 1.AppImage" --no-sandbox %U')
  expect(text).toContain('Icon=caboose')
  for (const size of [16, 48, 256, 512])
    expect(existsSync(join(data, 'icons', 'hicolor', `${size}x${size}`, 'apps', 'caboose.png'))).toBe(true)
  h.expectClean()
  await h.close()

  h = await launch('desktop-entry', { open: [], reseed: false, extraEnv: { APPIMAGE: '/home/me/Caboose.AppImage', XDG_DATA_HOME: data } })
  expect(readFileSync(entry, 'utf8')).toContain('Exec="/home/me/Caboose.AppImage" --no-sandbox %U')
  h.expectClean()
  await h.close()
})

test('F104-H3 a path with %, a backslash or quotes is escaped for the Exec line, and no temp file is left behind', async () => {
  const h = await launch('desktop-entry', {
    open: [],
    extraEnv: { APPIMAGE: '/opt/100% done/Ca\\boose "x".AppImage', XDG_DATA_HOME: data }
  })
  // The spec's two layers: quoting turns \ into \\ and " into \", then string escaping doubles every backslash again.
  // A literal % is written %%, or the launcher reads it as a field code.
  expect(readFileSync(entry, 'utf8')).toContain('Exec="/opt/100%% done/Ca\\\\\\\\boose \\\\"x\\\\".AppImage" --no-sandbox %U')
  // The entry is written to a temp file and renamed over, so a killed start never leaves half an entry.
  expect(readdirSync(join(data, 'applications'))).toEqual(['caboose.desktop'])
  h.expectClean()
  await h.close()
})

test('F104-H4 a path with a line break writes no entry', async () => {
  const h = await launch('desktop-entry', { open: [], extraEnv: { APPIMAGE: '/opt/a\nb/Caboose.AppImage', XDG_DATA_HOME: data } })
  // A line break can't be written in an Exec line, and would start a new key in the entry.
  expect(existsSync(entry)).toBe(false)
  h.expectClean()
  await h.close()
})

test('F104-H2 an entry the user made is left alone, and nothing is written without an AppImage', async () => {
  // Written in setup, after the harness has reseeded .seed/.
  let h = await launch('desktop-entry', {
    open: [],
    extraEnv: { APPIMAGE: '/opt/Caboose.AppImage', XDG_DATA_HOME: data },
    setup: () => {
      mkdirSync(join(data, 'applications'), { recursive: true })
      writeFileSync(entry, '[Desktop Entry]\nName=Mine\n')
    }
  })
  expect(readFileSync(entry, 'utf8')).toBe('[Desktop Entry]\nName=Mine\n')
  await h.close()

  rmSync(data, { recursive: true, force: true })
  h = await launch('desktop-entry', { open: [], reseed: false, extraEnv: { APPIMAGE: '', XDG_DATA_HOME: data } })
  expect(existsSync(entry)).toBe(false)
  h.expectClean()
  await h.close()
})
