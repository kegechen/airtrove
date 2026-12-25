import type { ApiKey, ApiKeyScope, CreatedApiKey } from '@shared/types/identity'
import { apiPage, apiRequest, jsonBody } from './client'

export function listApiKeys(page: number) {
  return apiPage<ApiKey>('/api/api-keys', page, 'Failed to load API keys.')
}

export function createApiKey(input: {
  name: string
  scope: ApiKeyScope
  expiresInDays?: number | null
}): Promise<CreatedApiKey> {
  return apiRequest<CreatedApiKey>('/api/api-keys', 'Failed to create the API key.', jsonBody(input))
}

export function deleteApiKey(id: string): Promise<void> {
  return apiRequest(`/api/api-keys/${encodeURIComponent(id)}`, 'Failed to revoke the API key.', {
    method: 'DELETE',
  })
}
