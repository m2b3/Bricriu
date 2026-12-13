export type SearchSort = 'newest' | 'oldest' | 'occurrences' | 'filename'

type SearchFile = {
  path: string
  updatedAt?: number
  occurrences?: number
}

export type ContentMatch = SearchFile & {
  updatedAt: number
  occurrences: number
  lineNumber: number
  lineText: string
  offset: number
}

const compareText = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0
const filename = (path: string): string => path.replace(/\\/g, '/').split('/').pop()!.toLowerCase()

export function compareSearchFiles(left: SearchFile, right: SearchFile, sort: SearchSort): number {
  const rank = sort === 'newest' ? (right.updatedAt ?? 0) - (left.updatedAt ?? 0)
    : sort === 'oldest' ? (left.updatedAt ?? 0) - (right.updatedAt ?? 0)
    : sort === 'occurrences' ? (right.occurrences ?? 0) - (left.occurrences ?? 0)
    : 0
  return rank || compareText(filename(left.path), filename(right.path))
    || compareText(left.path.toLowerCase(), right.path.toLowerCase())
    || compareText(left.path, right.path)
}

export function sortContentMatches(matches: ContentMatch[], sort: SearchSort): ContentMatch[] {
  return [...matches].sort((left, right) => compareSearchFiles(left, right, sort)
    || left.lineNumber - right.lineNumber || left.offset - right.offset)
}

export function countPathOccurrences(path: string, query: string): number {
  const needle = query.trim().toLowerCase()
  return needle ? path.toLowerCase().split(needle).length - 1 : 0
}
