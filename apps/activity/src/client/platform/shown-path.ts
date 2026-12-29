/** Leaves out the prefix Windows puts before long paths. */
export function shownPath(path: string) {
  return path.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')
}
