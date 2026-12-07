import { closeSync, openSync, readSync } from 'node:fs'

import { ToolError } from './errors.js'

// The size, format and animation of a raster image, read from its header without decoding it. SVG has no raster
// header and is refused.
export interface IImageMetadata {
  width: number
  height: number
  format: 'png' | 'jpeg' | 'gif' | 'webp' | 'bmp'
  isAnimated: boolean
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

// The other formats carry their dimensions in the first few dozen bytes, but a JPEG's start-of-frame marker can
// sit behind a large EXIF block. The window still caps a multi-megabyte raster at a fraction of its size.
const HEADER_READ_BYTES = 512 * 1024

export const readImageMetadata = (path: string): IImageMetadata => {
  const header = readHeader(path)
  const metadata = parsePng(header) ?? parseJpeg(header) ?? parseGif(header) ?? parseWebP(header) ?? parseBmp(header)

  if (metadata === null) {
    throw new ToolError(`Could not read image dimensions from "${path}".`, 'VALIDATION_ERROR')
  }

  return metadata
}

const readHeader = (path: string): Buffer => {
  const buffer = Buffer.alloc(HEADER_READ_BYTES)
  const fd = openSync(path, 'r')

  try {
    return buffer.subarray(0, readSync(fd, buffer, 0, HEADER_READ_BYTES, 0))
  } finally {
    closeSync(fd)
  }
}

const parsePng = (buffer: Buffer): IImageMetadata | null => {
  if (buffer.length < 24 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return null
  }

  return {
    format: 'png',
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
    isAnimated: isApng(buffer),
  }
}

// A valid APNG places its acTL chunk before the first IDAT.
const isApng = (buffer: Buffer): boolean => {
  let offset = 8

  while (offset + 8 <= buffer.length) {
    const chunkLength = buffer.readUInt32BE(offset)
    const chunkType = buffer.subarray(offset + 4, offset + 8).toString('ascii')

    if (chunkType === 'acTL') {
      return true
    }

    if (chunkType === 'IDAT') {
      return false
    }

    offset += 12 + chunkLength
  }

  return false
}

const parseJpeg = (buffer: Buffer): IImageMetadata | null => {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
    return null
  }

  let offset = 2

  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1
      continue
    }

    const marker = buffer.readUInt8(offset + 1)
    offset += 2

    if (marker === 0xd9 || marker === 0xda) {
      return null
    }

    if (isStandaloneJpegMarker(marker)) {
      continue
    }

    const segmentLength = buffer.readUInt16BE(offset)

    if (segmentLength < 2 || offset + segmentLength > buffer.length) {
      return null
    }

    if (isJpegStartOfFrame(marker)) {
      if (segmentLength < 8) {
        return null
      }

      return {
        format: 'jpeg',
        height: buffer.readUInt16BE(offset + 3),
        width: buffer.readUInt16BE(offset + 5),
        isAnimated: false,
      }
    }

    offset += segmentLength
  }

  return null
}

const parseGif = (buffer: Buffer): IImageMetadata | null => {
  const signature = buffer.subarray(0, 6).toString('ascii')

  if (buffer.length < 10 || (signature !== 'GIF87a' && signature !== 'GIF89a')) {
    return null
  }

  return {
    format: 'gif',
    width: buffer.readUInt16LE(6),
    height: buffer.readUInt16LE(8),
    isAnimated: true,
  }
}

const parseWebP = (buffer: Buffer): IImageMetadata | null => {
  if (
    buffer.length < 30 ||
    buffer.subarray(0, 4).toString('ascii') !== 'RIFF' ||
    buffer.subarray(8, 12).toString('ascii') !== 'WEBP'
  ) {
    return null
  }

  const fourCc = buffer.subarray(12, 16).toString('ascii')
  const size = buffer.readUInt32LE(16)

  if (fourCc === 'VP8X' && size >= 10) {
    return {
      format: 'webp',
      width: 1 + buffer.readUIntLE(24, 3),
      height: 1 + buffer.readUIntLE(27, 3),
      isAnimated: (buffer.readUInt8(20) & 0x02) !== 0,
    }
  }

  if (fourCc === 'VP8 ' && size >= 10) {
    return {
      format: 'webp',
      width: buffer.readUInt16LE(26) & 0x3fff,
      height: buffer.readUInt16LE(28) & 0x3fff,
      isAnimated: false,
    }
  }

  if (fourCc === 'VP8L' && size >= 5) {
    const bits = buffer.readUInt32LE(21)

    return {
      format: 'webp',
      width: (bits & 0x3fff) + 1,
      height: ((bits >> 14) & 0x3fff) + 1,
      isAnimated: false,
    }
  }

  return null
}

const parseBmp = (buffer: Buffer): IImageMetadata | null => {
  if (buffer.length < 26 || buffer.subarray(0, 2).toString('ascii') !== 'BM') {
    return null
  }

  return {
    format: 'bmp',
    width: buffer.readInt32LE(18),
    height: Math.abs(buffer.readInt32LE(22)),
    isAnimated: false,
  }
}

const isStandaloneJpegMarker = (marker: number): boolean => marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)

const isJpegStartOfFrame = (marker: number): boolean =>
  (marker >= 0xc0 && marker <= 0xc3) ||
  (marker >= 0xc5 && marker <= 0xc7) ||
  (marker >= 0xc9 && marker <= 0xcb) ||
  (marker >= 0xcd && marker <= 0xcf)
