import { Inflate, inflateSync as inflateRawStrict } from 'fflate'

export const constants = {
  Z_NO_FLUSH: 0,
  Z_PARTIAL_FLUSH: 1,
  Z_SYNC_FLUSH: 2,
  Z_FULL_FLUSH: 3,
  Z_FINISH: 4,
  Z_BLOCK: 5,
} as const

export interface InflateOptions {
  finishFlush?: number
  maxOutputLength?: number
}

export function inflateRawSync(input: Uint8Array, options: InflateOptions = {}): Uint8Array {
  return checkLength(inflateRaw(input, options), options)
}

export function inflateSync(input: Uint8Array, options: InflateOptions = {}): Uint8Array {
  if (input.length < 2) {
    if (options.finishFlush === constants.Z_SYNC_FLUSH) return new Uint8Array(0)
    throw zlibError('unexpected end of file', 'Z_BUF_ERROR')
  }
  const cmf = input[0]!
  const flg = input[1]!
  if ((cmf & 0x0f) !== 8 || ((cmf << 8) | flg) % 31 !== 0) throw zlibError('incorrect header check', 'Z_DATA_ERROR')
  if (flg & 0x20) throw zlibError('Missing dictionary', 'Z_NEED_DICT')
  return checkLength(inflateRaw(input.subarray(2), options), options)
}

function inflateRaw(input: Uint8Array, options: InflateOptions): Uint8Array {
  if (options.finishFlush !== constants.Z_SYNC_FLUSH) {
    try {
      return inflateRawStrict(input)
    } catch {
      throw zlibError('unexpected end of file', 'Z_BUF_ERROR')
    }
  }
  // Like zlib with Z_SYNC_FLUSH, a stream that ends early yields what was decoded so far.
  let output = new Uint8Array(0)
  const stream = new Inflate(chunk => {
    output = chunk
  })
  try {
    stream.push(input, false)
  } catch {
    throw zlibError('invalid stored block lengths', 'Z_DATA_ERROR')
  }
  return output
}

function checkLength(output: Uint8Array, options: InflateOptions): Uint8Array {
  const limit = options.maxOutputLength
  if (limit != null && output.byteLength > limit) {
    const error = new RangeError(`Cannot create a Buffer larger than ${limit} bytes`) as RangeError & { code: string }
    error.code = 'ERR_BUFFER_TOO_LARGE'
    throw error
  }
  return output
}

function zlibError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code })
}
