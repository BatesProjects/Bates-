import { getBlob, putBlob } from './db'
import { makeId } from './id'
import type { Project, Sheet } from './types'

const EXPORT_VERSION = 1

interface ExportedSheet extends Omit<Sheet, 'imageBlobKey'> {
  /** Base64 data URL of the sheet bitmap, embedded so the file is fully portable. */
  imageData: string | null
}

interface ExportedProject extends Omit<Project, 'sheets'> {
  sheets: ExportedSheet[]
}

interface ExportPayload {
  version: number
  exportedAt: string
  project: ExportedProject
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })
}

// Deliberately not fetch(dataUrl): a sandboxed iframe host (Claude's
// artifact viewer, confirmed) blocks fetch() of data: URLs under its CSP —
// "Failed to fetch" — even though data: URLs work fine everywhere else
// (img src, canvas, Blob). atob()/Uint8Array are plain JS, no network
// involved, so this works identically in every host.
function dataUrlToBlob(dataUrl: string): Blob {
  const commaIndex = dataUrl.indexOf(',')
  const header = dataUrl.slice(0, commaIndex)
  const mimeMatch = header.match(/data:([^;]+)/)
  const mime = mimeMatch ? mimeMatch[1] : 'application/octet-stream'
  const binary = atob(dataUrl.slice(commaIndex + 1))
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return new Blob([bytes], { type: mime })
}

function slugify(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'project'
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

interface DownloadsCapability {
  save(request: { filename: string; data: Blob }): Promise<{ status: string }>
}

function getClaudeUse(): ((name: string) => Promise<unknown>) | undefined {
  return (window as unknown as { claude?: { use?: (name: string) => Promise<unknown> } }).claude?.use
}

/**
 * Saves a generated file for the user. A plain <a download> click (the
 * `downloadBlob` approach below) works in a normal browser tab and the
 * standalone file:// build, but Claude's artifact viewer blocks any
 * script-triggered download outright under its CSP — there it must go
 * through the page's `downloads` capability instead, which the viewer
 * explicitly confirms. Everywhere else, `window.claude` doesn't exist, so
 * this falls straight back to the anchor-click approach.
 */
export async function saveFile(blob: Blob, filename: string): Promise<void> {
  const claudeUse = getClaudeUse()
  if (claudeUse) {
    const downloads = (await claudeUse('downloads')) as DownloadsCapability | null
    if (downloads) {
      try {
        await downloads.save({ filename, data: blob })
        return
      } catch (err) {
        const code = (err as { code?: string } | undefined)?.code
        if (code === 'declined') return // the user said no — not a failure, nothing to report
        const message = (err as { message?: string } | undefined)?.message
        throw new Error(message ?? 'Could not save the file')
      }
    }
  }
  downloadBlob(blob, filename)
}

export async function exportProjectJson(project: Project): Promise<void> {
  const sheets: ExportedSheet[] = await Promise.all(
    project.sheets.map(async (sheet) => {
      const blob = await getBlob(sheet.imageBlobKey)
      const imageData = blob ? await blobToDataUrl(blob) : null
      const { imageBlobKey: _imageBlobKey, ...rest } = sheet
      return { ...rest, imageData }
    }),
  )

  const payload: ExportPayload = {
    version: EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    project: { ...project, sheets },
  }

  const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' })
  await saveFile(blob, `${slugify(project.name)}.takeoff.json`)
}

export async function importProjectJson(file: File): Promise<Project> {
  const text = await file.text()
  const payload = JSON.parse(text) as ExportPayload
  if (!payload?.project?.sheets) throw new Error('Not a valid takeoff project file')

  const sheets: Sheet[] = await Promise.all(
    payload.project.sheets.map(async (exported) => {
      const { imageData, ...rest } = exported
      const imageBlobKey = makeId()
      if (imageData) {
        await putBlob(imageBlobKey, dataUrlToBlob(imageData))
      }
      return { ...rest, imageBlobKey }
    }),
  )

  return { ...payload.project, sheets }
}
