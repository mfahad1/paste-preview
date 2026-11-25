import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Shot } from '../types'

// "[Image #N]" -> the picture pasted under that label. Change the tag when Shot changes.
const shots = atom({ plugin: 'paste-preview', key: 'shots' } as const, {}, {
  shape: 'shots-2',
})
// The same for images still in the prompt box, shown in the band above it.
const draft = atom({ plugin: 'paste-preview', key: 'draft' } as const, {}, {
  shape: 'draft-1',
})

const MAX_COLUMNS = 60
const MAX_ROWS = 22
// Largest a thumbnail is drawn in the chat, in cells.
const THUMB_COLUMNS = 36
const THUMB_ROWS = 10
// Largest a thumbnail is drawn above the prompt.
const DRAFT_COLUMNS = 24
const DRAFT_ROWS = 7
// A terminal cell is about twice as tall as it is wide.
const CELL_RATIO = 2.1
const LABEL = /\[Image #\d+\]/g
// A pasted image's file in the temp folder is this recent when its label appears.
const PASTE_WINDOW_MS = 120_000

// One drawing may carry at most 2 MiB of Image bytes in all, base64 included.
const TREE_BUDGET = 1_800_000

async function debug($: EngineInterface, name: string, value: unknown) {
  const env = await $.process.hookEnv()
  await $.fs.write(`${env.CLAUDE_PLUGIN_DATA}/debug-${name}.json`, JSON.stringify(value, null, 2))
}

/** Converts any image sips reads to a PNG of at most 480 px, and sizes it in cells. */
async function toThumb($: EngineInterface, source: string, out: string, label: string): Promise<Shot | null> {
  // sips -Z also enlarges, so only pass it when the picture is bigger.
  const original = await $.process.run(['/usr/bin/sips', '-g', 'pixelWidth', '-g', 'pixelHeight', source])
  const longest = Math.max(0, ...[...original.stdout.matchAll(/pixel(?:Width|Height): (\d+)/g)].map(m => Number(m[1])))
  if (!longest) return null
  const shrink = longest > 480 ? ['-Z', '480'] : []
  const png = await $.process.run(['/usr/bin/sips', '-s', 'format', 'png', ...shrink, source, '--out', out])
  if (png.exitCode !== 0) return null

  const size = await $.process.run(['/usr/bin/sips', '-g', 'pixelWidth', '-g', 'pixelHeight', out])
  const width = Number(/pixelWidth: (\d+)/.exec(size.stdout)?.[1] ?? 0)
  const height = Number(/pixelHeight: (\d+)/.exec(size.stdout)?.[1] ?? 0)
  if (!width || !height) return null

  let columns = Math.min(MAX_COLUMNS, Math.ceil(width / 10))
  let rows = Math.max(1, Math.round((columns * height) / width / CELL_RATIO))
  if (rows > MAX_ROWS) {
    rows = MAX_ROWS
    columns = Math.max(1, Math.round((rows * CELL_RATIO * width) / height))
  }
  return { file: out, label, columns, rows }
}

// Base64 of each PNG, read once per load.
const bytesCache = new Map<string, string | null>()

/** Each shot with its bytes, while they fit the drawing's budget; past it, drawn from its file. */
async function withBytes($: EngineInterface, list: Shot[]) {
  const pictures: { shot: Shot; png: string | null }[] = []
  let spent = 0
  for (const shot of list) {
    if (!bytesCache.has(shot.file)) {
      try {
        const { size } = await $.fs.stat(shot.file)
        const { base64 } = size <= TREE_BUDGET ? await $.fs.read(shot.file, { as: 'bytes' }) : { base64: '' }
        bytesCache.set(shot.file, base64 || null)
      } catch {
        bytesCache.set(shot.file, null)
      }
    }
    let png = bytesCache.get(shot.file) ?? null
    if (png && spent + png.length > TREE_BUDGET) png = null
    spent += png?.length ?? 0
    pictures.push({ shot, png })
  }
  return pictures
}

const byNumber = (a: string, b: string) => Number(a.replace(/\D/g, '')) - Number(b.replace(/\D/g, ''))

// Draft tracking: the label set last seen in the prompt box, the temp files already
// matched to a label, and one sync at a time. Reset by a reload, which is harmless.
let lastLabels = ''
const usedSources = new Set<string>()
let tempDir: string | null = null
let syncing: Promise<void> = Promise.resolve()

function syncDraft($: EngineInterface, text: string) {
  syncing = syncing.then(async () => {
    const labels = [...new Set(text.match(LABEL) ?? [])].sort(byNumber)
    const key = labels.join(' ')
    if (key === lastLabels) return
    lastLabels = key

    const current = await read($, draft)
    const missing = labels.filter(label => !current[label])
    const added: Record<string, Shot> = {}

    if (missing.length > 0) {
      if (tempDir === null) {
        const got = await $.process.run(['/usr/bin/getconf', 'DARWIN_USER_TEMP_DIR'])
        tempDir = got.stdout.trim().replace(/\/$/, '')
      }
      const now = await $.clock.now()
      const fresh = (await $.fs.list(tempDir))
        .filter(f =>
          f.kind === 'file' && /^clipboard-.*\.(png|jpe?g|tiff?|heic|gif|webp)$/i.test(f.name) &&
          now - f.mtimeMs < PASTE_WINDOW_MS && !usedSources.has(f.name))
        .sort((a, b) => a.mtimeMs - b.mtimeMs)
        .slice(-missing.length)

      const env = await $.process.hookEnv()
      await $.process.run(['/bin/mkdir', '-p', `${env.CLAUDE_PLUGIN_DATA}/draft`])
      for (const [i, file] of fresh.entries()) {
        const label = missing[missing.length - fresh.length + i]
        if (!label) continue
        usedSources.add(file.name)
        try {
          const shot = await toThumb($, `${tempDir}/${file.name}`, `${env.CLAUDE_PLUGIN_DATA}/draft/${file.name}.png`, label)
          if (shot) added[label] = shot
        } catch (error) {
          void debug($, 'error', String(error))
        }
      }

      // Some terminals (herdr) paste an image without leaving a temp file. The newest
      // label then gets whatever image is on the clipboard now: the one just pasted.
      const newest = missing[missing.length - 1]
      if (newest && fresh.length === 0) {
        const out = `${env.CLAUDE_PLUGIN_DATA}/draft/clip-${now}.png`
        const grab = await $.process.run([
          '/usr/bin/osascript',
          '-e', `set f to open for access POSIX file "${out}" with write permission`,
          '-e', 'try',
          '-e', 'write (the clipboard as «class PNGf») to f',
          '-e', 'end try',
          '-e', 'close access f',
        ])
        if (grab.exitCode === 0) {
          const shot = await toThumb($, out, `${out}.thumb.png`, newest)
          if (shot) added[newest] = shot
        }
      }
    }

    await update($, draft, all => {
      const kept: Record<string, Shot> = {}
      for (const label of labels) {
        const shot = added[label] ?? all[label]
        if (shot) kept[label] = shot
      }
      return kept
    })
  }).catch(error => debug($, 'error', String(error)))
}

export const register: Register = on => {
  on('prompt.edit', async ($, e, next) => {
    const box = await next(e)
    syncDraft($, box.text)
    return box
  })

  on('prompt.change', async ($, e, next) => {
    const result = await next(e)
    syncDraft($, e.text)
    return result
  })

  on('prompt.submit', async ($, e, next) => {
    // The draft is leaving the box: its pictures move under the message.
    lastLabels = ''
    void update($, draft, () => ({}))

    const images = (e.attachments ?? []).filter(a => a.type === 'image' && a.id)
    if (images.length === 0) {
      return next(e)
    }

    // Bytes are only readable while this submission is in flight.
    const payloads: string[] = []
    for (const image of images) {
      let base64 = ''
      let offset: number | undefined
      do {
        const part = await $.prompt.media({ id: image.id!, offset })
        if (part.base64 === undefined) {
          base64 = ''
          break
        }
        base64 += part.base64
        offset = part.next
      } while (offset !== undefined)
      payloads.push(base64)
    }

    const labels = e.text.match(LABEL) ?? []

    void (async () => {
      const env = await $.process.hookEnv()
      const dir = `${env.CLAUDE_PLUGIN_DATA}/images`
      const stamp = await $.clock.now()
      const saved: Record<string, Shot> = {}

      for (const [i, base64] of payloads.entries()) {
        if (base64 === '') continue
        const base = `${dir}/${stamp}-${i}`
        const label = labels[i] ?? `[Image #${i + 1}]`
        try {
          await $.fs.write(`${base}.b64`, base64)
          await $.process.run(['/usr/bin/base64', '-D', '-i', `${base}.b64`, '-o', `${base}.bin`])
          const shot = await toThumb($, `${base}.bin`, `${base}.png`, label)
          await $.process.run(['/bin/rm', '-f', `${base}.b64`, `${base}.bin`])
          if (shot) saved[label] = shot
        } catch (error) {
          void debug($, 'error', String(error))
        }
      }

      if (Object.keys(saved).length > 0) {
        await update($, shots, all => ({ ...all, ...saved }))
        $.ui.invalidate('ui.render')
      }
    })()

    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.surface !== 'terminal' || e.props.hasSurvey || e.viewport?.isFullscreen === false) {
      return next(e)
    }
    const pending = await read($, draft)
    const list = Object.keys(pending).sort(byNumber).map(label => pending[label]).filter((s): s is Shot => Boolean(s))
    if (list.length === 0) {
      return next(e)
    }

    const { Box, Text, Image } = $.ui.resolve(e)
    const pictures = await withBytes($, list)
    // Border (2) and label (1) around each picture.
    const rowsRoom = Math.max(2, Math.min(DRAFT_ROWS, e.props.maxRows - 3))
    const fit = (shot: Shot) => {
      const scale = Math.min(1, DRAFT_COLUMNS / shot.columns, rowsRoom / shot.rows, (e.props.bodyColumns - 2) / shot.columns)
      return {
        columns: Math.max(1, Math.round(shot.columns * scale)),
        rows: Math.max(1, Math.round(shot.rows * scale)),
      }
    }

    return (
      <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
        {pictures.map(({ shot, png }) => {
          const size = fit(shot)
          return (
            <Box flexDirection="column" borderStyle="round" borderDimColor flexShrink={0}>
              <Image
                source={png ? { png } : { file: shot.file, format: 'png' }}
                columns={size.columns}
                rows={size.rows}
                alt={`${shot.label} (this terminal cannot draw images)`}
              />
              <Text dimColor>{shot.label}</Text>
            </Box>
          )
        })}
      </Box>
    )
  })

  on('ui.render', { component: 'UserMessage' }, async ($, e, next) => {
    const found = e.props.text.match(LABEL) ?? []
    if (found.length === 0) {
      return next(e)
    }

    const all = await read($, shots)
    const list = found.map(label => all[label]).filter((s): s is Shot => Boolean(s))

    if (e.surface !== 'terminal' || list.length === 0) {
      return next(e)
    }

    const { Box, Text, Image } = $.ui.resolve(e)
    const row = await next(e)
    const pictures = await withBytes($, list)

    const isFullscreen = e.viewport?.isFullscreen
    // Room for one card: thumbnails, so several sit side by side.
    const room = Math.max(10, (e.viewport?.columns ?? 100) - 6)
    const fit = (shot: Shot) => {
      const scale = Math.min(1, THUMB_COLUMNS / shot.columns, THUMB_ROWS / shot.rows, (room - 2) / shot.columns)
      return {
        columns: Math.max(1, Math.round(shot.columns * scale)),
        rows: Math.max(1, Math.round(shot.rows * scale)),
      }
    }

    return (
      <Box flexDirection="column">
        {row}
        <Box flexDirection="row" flexWrap="wrap" columnGap={1} marginLeft={2}>
          {pictures.map(({ shot, png }) => {
            const size = fit(shot)
            return isFullscreen === false ? (
              <Text dimColor>{shot.label} preview needs fullscreen: start with CLAUDE_CODE_NO_FLICKER=1</Text>
            ) : (
              <Box flexDirection="column" borderStyle="round" borderDimColor flexShrink={0}>
                <Image
                  source={png ? { png } : { file: shot.file, format: 'png' }}
                  columns={size.columns}
                  rows={size.rows}
                  alt={`${shot.label} (this terminal cannot draw images)`}
                />
                <Text dimColor>{shot.label}</Text>
              </Box>
            )
          })}
        </Box>
      </Box>
    )
  })
}
