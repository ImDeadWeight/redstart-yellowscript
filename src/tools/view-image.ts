// =============================================================================
// ys_view_image — look at an image in the workspace (client-tool placement
// plan Phase 4).
// =============================================================================
// Nest's view_image opens pictures in the server's files, so in this window
// it looked in the wrong place: a screenshot in the workspace could not be
// shown to the model at all. This tool does that job here, which takes Nest's
// out of the model's view (Nest's registry declares ys_view_image as
// 'image.view'). A `nest:` path still reaches the server's view_image, through
// the router (nest-routing.ts).
//
// The image goes back as a data URL in `images`, which the host sends to the
// model only when it reads images. The limits are Nest's own for a linked
// image (linked-images.mjs): PNG, JPEG, GIF or WebP, at most 4 MB.
// =============================================================================

import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import { assertWorkspaceToolName, stringArg, toolError, toolOk, type Tool, type ToolContext, type ToolResult } from './types.ts'
import { describeWorkspacePath, PathScopeError } from './workspace-path.ts'
import { resolveReadPath } from './read-scope.ts'
import { secretReason } from './protected-paths.ts'

/** Nest's MAX_BYTES for an image shown to a model (linked-images.mjs). */
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024

/** The picture formats a vision model reads, by extension. */
export const IMAGE_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
}

/** The format a file's first bytes say it is, or null. An extension can lie. */
export function sniffImageType(bytes: Uint8Array): string | null {
  const b = bytes
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png'
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif'
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
    && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp'
  return null
}

/** "41 KB", "1.2 MB". */
export function sizeLabel(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`
}

export const viewImageTool: Tool = {
  definition: {
    name: assertWorkspaceToolName('ys_view_image'),
    description: 'Look at a workspace image (PNG, JPEG, GIF, WebP; up to 4 MB). It is shown to you if the model reads images.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },

  async execute(args: unknown, context: ToolContext): Promise<ToolResult> {
    const requested = stringArg(args, 'path')
    if (requested === null) return toolError('ys_view_image requires a "path" string argument.')

    let absolute: string
    try {
      absolute = await resolveReadPath(context, requested)
    } catch (err) {
      return toolError(err instanceof PathScopeError ? err.message : `Could not open ${requested}: ${(err as Error).message}`)
    }
    const label = describeWorkspacePath(context.workspaceRoots, absolute)
    if (!IMAGE_TYPES[path.extname(absolute).toLowerCase()]) {
      return toolError(`${label} is not a PNG, JPEG, GIF or WebP image. For a text file, use ys_read_file.`)
    }
    // A picture of a key is still a key.
    const secret = secretReason(absolute)
    if (secret) {
      const allowed = context.askRead ? await context.askRead({ absolutePath: absolute, label, reason: secret }) : false
      if (!allowed) return toolError(`Not opened: ${secret}, and it needs the person's go-ahead, which was not given.`)
    }

    let bytes: Buffer
    try {
      const stat = await fsp.stat(absolute)
      if (stat.isDirectory()) return toolError(`${label} is a directory. Use ys_list_directory to see what is in it.`)
      if (stat.size > MAX_IMAGE_BYTES) return toolError(`${label} is ${sizeLabel(stat.size)}, over the ${sizeLabel(MAX_IMAGE_BYTES)} an image may be.`)
      bytes = await fsp.readFile(absolute)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      return toolError(code === 'ENOENT' ? `${label} does not exist.` : `Could not open ${label}: ${(err as Error).message}`)
    }
    const type = sniffImageType(bytes)
    if (!type) return toolError(`${label} is not really an image (its contents are not PNG, JPEG, GIF or WebP).`)
    const result = toolOk(`Image ${label}, ${type}, ${sizeLabel(bytes.length)}.`, `Viewed ${label}`)
    result.images = [`data:${type};base64,${bytes.toString('base64')}`]
    return result
  },
}
