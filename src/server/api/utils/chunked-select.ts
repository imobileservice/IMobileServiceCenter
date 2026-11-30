/**
 * Reading many rows by id without hitting the API's two silent limits.
 *
 * Ids travel in the URL, which Supabase echoes back in a response header: near
 * 400 ids the header passes Node's 16KB limit and the whole request fails. And
 * one response never holds more than 1000 rows; the rest are simply missing.
 */
const ID_CHUNK = 100
const PAGE_SIZE = 1000

export function chunkIds<T>(ids: T[], size = ID_CHUNK): T[][] {
  const chunks: T[][] = []
  for (let start = 0; start < ids.length; start += size) chunks.push(ids.slice(start, start + size))
  return chunks
}

/**
 * Every row of a query, however many pages that takes.
 *
 * `build` must give its query a stable order, so no row falls between two pages.
 * Stops at the first error and returns it, like a normal Supabase call.
 */
export async function selectAll<Row = any>(build: () => any): Promise<{ data: Row[]; error: any }> {
  const rows: Row[] = []
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const { data, error } = await build().range(offset, offset + PAGE_SIZE - 1)
    if (error) return { data: [], error }
    rows.push(...((data || []) as Row[]))
    if (!data || data.length < PAGE_SIZE) return { data: rows, error: null }
  }
}

/** Every row `build` selects for `ids`, read in small id chunks and full pages. */
export async function selectInChunks<Row = any>(
  ids: string[],
  build: (chunk: string[]) => any
): Promise<{ data: Row[]; error: any }> {
  const unique = Array.from(new Set(ids.filter(Boolean)))
  const results = await Promise.all(chunkIds(unique).map((chunk) => selectAll<Row>(() => build(chunk))))

  const failed = results.find((result) => result.error)
  if (failed) return { data: [], error: failed.error }
  return { data: results.flatMap((result) => result.data), error: null }
}

/** Two product reads as one list without repeats, newest first. */
export function mergeNewestFirst(a: any[], b: any[]): any[] {
  const byId = new Map<string, any>()
  for (const row of [...a, ...b]) if (!byId.has(row.id)) byId.set(row.id, row)
  return Array.from(byId.values()).sort((x, y) =>
    String(y.created_at || '').localeCompare(String(x.created_at || ''))
  )
}

/**
 * A search term as an ILIKE pattern that is safe inside PostgREST's `or=(...)`.
 *
 * Unquoted, the brackets in "Y9 Prime (2019)" match nothing and the comma in
 * "C11,C12" is a syntax error.
 */
export function orPattern(term: string): string {
  const escaped = term.trim().replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  return `"%${escaped}%"`
}
