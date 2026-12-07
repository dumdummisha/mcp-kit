import { z } from 'zod'

import { ToolError } from './errors.js'
import { runSubprocess, stderrDetail } from './subprocess.js'

// ffprobe comes with ffmpeg and is found on the PATH the server was started with.
const FFPROBE_PROGRAM = 'ffprobe'
const FFPROBE_NOT_FOUND_HINT = 'Install ffmpeg (https://ffmpeg.org), which provides ffprobe, and put it on the PATH.'

const MediaProbeSchema = z.object({
  streams: z.array(
    z.object({
      codec_type: z.string().optional(),
      codec_name: z.string().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
      pix_fmt: z.string().optional(),
      color_range: z.string().optional(),
    })
  ),
  format: z.object({ duration: z.string().optional(), format_name: z.string().optional() }),
})

export type IMediaProbe = z.infer<typeof MediaProbeSchema>

// Every stream and the container of a media file, as ffprobe reports them.
export const probeMedia = async (path: string, timeoutMs: number, signal?: AbortSignal): Promise<IMediaProbe> => {
  const { stdout, stderr, exitCode } = await runSubprocess({
    command: FFPROBE_PROGRAM,
    args: ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', path],
    timeoutMs,
    label: FFPROBE_PROGRAM,
    notFoundHint: FFPROBE_NOT_FOUND_HINT,
    signal,
  })

  if (exitCode !== 0) {
    throw new ToolError(`ffprobe could not read "${path}". ${stderrDetail(stderr)}`, 'EXTERNAL_API_ERROR')
  }

  const parsed = MediaProbeSchema.safeParse(parseJson(stdout))

  if (!parsed.success) {
    throw new ToolError(
      `ffprobe returned an unexpected shape for "${path}": ${parsed.error.message}`,
      'EXTERNAL_API_ERROR'
    )
  }

  return parsed.data
}

export const firstVideoStream = ({ streams }: IMediaProbe): IMediaProbe['streams'][number] | undefined =>
  streams.find((stream) => stream.codec_type === 'video')

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    throw new ToolError('ffprobe returned output that was not valid JSON.', 'EXTERNAL_API_ERROR')
  }
}
