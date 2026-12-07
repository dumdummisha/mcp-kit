import { readFile } from 'node:fs/promises'

import { z } from 'zod'

import { errorMessage, hasErrorCode, ToolError } from './errors.js'

// A JSON config file read through its schema: null when the file does not exist, a VALIDATION_ERROR naming the file
// when it is not JSON or does not match.
export const readJsonConfig = async <TSchema extends z.ZodType>(
  path: string,
  schema: TSchema
): Promise<z.infer<TSchema> | null> => {
  const text = await readConfigText(path)

  if (text === null) {
    return null
  }

  const parsed = schema.safeParse(parseJson(path, text))

  if (!parsed.success) {
    throw new ToolError(`Invalid config file ${path}:\n${z.prettifyError(parsed.error)}`, 'VALIDATION_ERROR')
  }

  return parsed.data
}

const readConfigText = async (path: string): Promise<string | null> => {
  try {
    return await readFile(path, 'utf-8')
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) {
      return null
    }

    throw error
  }
}

const parseJson = (path: string, text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new ToolError(`Invalid JSON in config file ${path}: ${errorMessage(error)}`, 'VALIDATION_ERROR', {
      cause: error,
    })
  }
}
