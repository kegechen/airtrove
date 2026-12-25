import { readResourceConfig } from '@server/config'
import type { Env } from '@server/env'
import type { TraceContext } from '@server/observability/trace'
import type { Context, MiddlewareHandler } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { z } from 'zod'

export type Principal = {
  userId: string
  role: 'admin' | 'user'
}

export interface RequestVariables {
  principal: Principal
  requestId: string
  trace: TraceContext
  authMethod?: 'session' | 'api_key'
}

export type RouteEnv<Deps, Variables extends object = object> = {
  Bindings: Env
  Variables: RequestVariables & Variables & { deps: Deps }
}

export type RequestEnv = { Bindings: Env; Variables: RequestVariables }

export function problem<E extends RequestEnv>(
  c: Context<E>,
  status: ContentfulStatusCode,
  type: string,
  title: string,
  detail?: string,
  extensions?: object | undefined,
) {
  const requestId = c.get('requestId') ?? crypto.randomUUID()
  return c.json(
    {
      type: `${readResourceConfig(c.env).appOrigin}/problems/${type}`,
      title,
      status,
      detail: detail ?? title,
      instance: `urn:request:${requestId}`,
      ...extensions,
    },
    status,
    { 'Content-Type': 'application/problem+json', 'Request-Id': requestId },
  )
}

export function requireMergePatch<E extends RequestEnv>(c: Context<E>) {
  if (c.req.header('Content-Type')?.split(';', 1)[0].trim().toLowerCase() === 'application/merge-patch+json') {
    return null
  }
  return problem(c, 415, 'unsupported-media-type', 'PATCH requires application/merge-patch+json')
}

export function isAdministrator<E extends RequestEnv>(c: Context<E>): boolean {
  return c.get('principal').role === 'admin'
}

export const requireAdminMiddleware: MiddlewareHandler<RequestEnv> = async (c, next) => {
  if (!isAdministrator(c)) {
    return problem(c, 403, 'administrator-required', 'Administrator access required')
  }
  await next()
}

export const idParamsSchema = z.object({
  id: z.string().trim().min(1),
})

export const DEFAULT_PAGE_SIZE = 20
export const MAX_PAGE_SIZE = 100

export interface PageQuery {
  page: number
  pageSize: number
}

export function pageQuery(options: { pageSize?: number; maxPageSize?: number } = {}) {
  return z.object({
    page: z.coerce.number().int().positive().default(1),
    pageSize: z.coerce
      .number()
      .int()
      .min(1)
      .max(options.maxPageSize ?? MAX_PAGE_SIZE)
      .default(options.pageSize ?? DEFAULT_PAGE_SIZE),
  })
}

export function pageWindow(query: PageQuery) {
  return { limit: query.pageSize, offset: (query.page - 1) * query.pageSize }
}

export function pageSlice<T>(items: readonly T[], query: PageQuery): T[] {
  const { limit, offset } = pageWindow(query)
  return items.slice(offset, offset + limit)
}

export function pageResponse<E extends RequestEnv, T, X extends object = object>(
  c: Context<E>,
  query: PageQuery,
  items: T[],
  totalItems: number,
  extra?: X,
) {
  setPageLinks(c, query, totalItems)
  return c.json({ ...extra, ...pageRepresentation(items, query.page, query.pageSize, totalItems) })
}

export function boundedCollection<T, X extends object = object>(items: T[], extra?: X) {
  return {
    ...extra,
    items,
    pagination: { page: 1, pageSize: items.length, totalItems: items.length, totalPages: items.length ? 1 : 0 },
  } as X & { items: T[]; pagination: { page: 1; pageSize: number; totalItems: number; totalPages: number } }
}

export function pageRepresentation<T>(
  items: T[],
  page: number,
  pageSize: number,
  totalItems: number,
  totalPages = Math.ceil(totalItems / pageSize),
) {
  return { items, pagination: { page, pageSize, totalItems, totalPages } }
}

export function setPageLinks<E extends RequestEnv>(
  c: Context<E>,
  page: PageQuery,
  totalItems: number,
  query?: Record<string, string>,
): void {
  const totalPages = Math.ceil(totalItems / page.pageSize)
  const links: string[] = []
  const add = (targetPage: number, relation: string) => {
    const url = URL.parse(c.req.url)
    if (!url) return
    for (const [name, value] of Object.entries(query ?? {})) url.searchParams.set(name, value)
    url.searchParams.set('page', String(targetPage))
    url.searchParams.set('pageSize', String(page.pageSize))
    links.push(`<${url.toString()}>; rel="${relation}"`)
  }
  add(1, 'first')
  if (page.page > 1) add(page.page - 1, 'prev')
  if (page.page < totalPages) add(page.page + 1, 'next')
  if (totalPages > 0) add(totalPages, 'last')
  for (const link of links) appendLink(c, link)
}

export function appendLink<E extends RequestEnv>(c: Context<E>, value: string): void {
  const existing = c.res.headers.get('Link')
  c.header('Link', existing ? `${existing}, ${value}` : value)
}

export function readerOf(c: { get(key: 'principal'): { userId: string } }, language: string | undefined) {
  return { userId: c.get('principal').userId, language }
}
