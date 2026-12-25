import {
  dateTime,
  errors,
  headers,
  nullableDateTime,
  parameters,
  pathParameter,
  sessionSecurity,
  success,
} from '@server/kernel/openapi'
import { API_KEY_SCOPES } from '@shared/types/identity'

export function identityOpenApiPaths() {
  return {
    account: { '/account/interface-language': interfaceLanguagePath() },
    apiKeys: {
      '/api-keys': apiKeyCollectionPath(),
      '/api-keys/{apiKeyId}': apiKeyItemPath(),
    },
    appPasswords: {
      '/app-passwords': appPasswordCollectionPath(),
      '/app-passwords/{appPasswordId}': appPasswordItemPath(),
    },
  }
}

export function identityOpenApiSchemas() {
  return { account: accountSchemas(), apiKeys: apiKeySchemas(), appPasswords: appPasswordSchemas() }
}

function accountSchemas() {
  return {
    InterfaceLanguagePreference: {
      type: 'object',
      additionalProperties: false,
      required: ['language'],
      properties: {
        language: {
          type: ['string', 'null'],
          enum: ['zh-CN', 'en-US', null],
          description: "Null follows the browser's language: Chinese for a Chinese browser, English otherwise.",
        },
      },
    },
  }
}

function appPasswordSchemas() {
  return {
    AppPassword: {
      type: 'object',
      additionalProperties: false,
      description:
        'A password for signing in to the built-in Jellyfin server; its secret is only returned on creation.',
      required: ['id', 'name', 'lastUsedAt', 'createdAt'],
      properties: {
        id: { type: 'string', format: 'uuid' },
        name: { type: 'string', description: 'What the person called it, such as the device it is for.' },
        lastUsedAt: { ...nullableDateTime, description: 'When a client last signed in with it; null when none has.' },
        createdAt: dateTime,
      },
    },
    CreatedAppPassword: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'name', 'lastUsedAt', 'createdAt', 'password'],
      properties: {
        id: { type: 'string', format: 'uuid' },
        name: { type: 'string' },
        lastUsedAt: nullableDateTime,
        createdAt: dateTime,
        password: {
          type: 'string',
          description: 'The password to enter in a Jellyfin client, with the Airtrove username. Shown only this once.',
        },
      },
    },
    AppPasswordInput: {
      type: 'object',
      additionalProperties: false,
      required: ['name'],
      properties: { name: { type: 'string', minLength: 1, maxLength: 100 } },
    },
    AppPasswordCollection: {
      type: 'object',
      required: ['items', 'pagination'],
      properties: {
        items: { type: 'array', items: { $ref: '#/components/schemas/AppPassword' } },
        pagination: { $ref: '#/components/schemas/Pagination' },
      },
    },
  }
}

function interfaceLanguagePath() {
  return {
    get: {
      operationId: 'getInterfaceLanguage',
      summary: 'The interface language chosen for your account',
      tags: ['configuration'],
      security: sessionSecurity,
      parameters,
      responses: { '200': success('#/components/schemas/InterfaceLanguagePreference'), ...errors },
    },
    put: {
      operationId: 'replaceInterfaceLanguage',
      summary: 'Choose the interface language for your account, on every device',
      tags: ['configuration'],
      security: sessionSecurity,
      parameters,
      requestBody: {
        required: true,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/InterfaceLanguagePreference' } } },
      },
      responses: { '200': success('#/components/schemas/InterfaceLanguagePreference'), ...errors },
    },
  }
}

function appPasswordCollectionPath() {
  return {
    get: {
      operationId: 'listAppPasswords',
      summary: 'List your app passwords for Jellyfin clients',
      tags: ['app-passwords'],
      security: sessionSecurity,
      parameters: [
        ...parameters,
        { $ref: '#/components/parameters/Page' },
        { $ref: '#/components/parameters/PageSizeLarge' },
      ],
      responses: { '200': success('#/components/schemas/AppPasswordCollection'), ...errors },
    },
    post: {
      operationId: 'createAppPassword',
      summary: 'Create an app password; the response is the only time its secret is shown',
      tags: ['app-passwords'],
      security: sessionSecurity,
      parameters,
      requestBody: {
        required: true,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/AppPasswordInput' } } },
      },
      responses: {
        '201': { ...success('#/components/schemas/CreatedAppPassword'), description: 'App password created' },
        ...errors,
      },
    },
  }
}

function appPasswordItemPath() {
  return {
    get: {
      operationId: 'getAppPassword',
      summary: 'Read one of your app passwords, without its secret',
      tags: ['app-passwords'],
      security: sessionSecurity,
      parameters: [...parameters, pathParameter('appPasswordId', { type: 'string', format: 'uuid' })],
      responses: { '200': success('#/components/schemas/AppPassword'), ...errors },
    },
    delete: {
      operationId: 'deleteAppPassword',
      summary: 'Revoke an app password and sign out the clients that used it',
      tags: ['app-passwords'],
      security: sessionSecurity,
      parameters: [...parameters, pathParameter('appPasswordId', { type: 'string', format: 'uuid' })],
      responses: { '204': { description: 'App password revoked', headers: headers() }, ...errors },
    },
  }
}

function apiKeySchemas() {
  return {
    ApiKey: {
      type: 'object',
      additionalProperties: false,
      description: 'A personal API key for an administrator; its secret is only returned on creation.',
      required: ['id', 'name', 'prefix', 'scope', 'expiresAt', 'lastUsedAt', 'createdAt'],
      properties: {
        id: { type: 'string', format: 'uuid' },
        name: { type: 'string', description: 'What the administrator called this key, such as the agent or script.' },
        prefix: { type: 'string', description: 'Leading characters of the key for identification.' },
        scope: {
          type: 'string',
          enum: [...API_KEY_SCOPES],
          description: 'read allows GET and HEAD only; full allows read and write operations.',
        },
        expiresAt: { ...nullableDateTime, description: 'When the key stops working; null when it never expires.' },
        lastUsedAt: { ...nullableDateTime, description: 'When a caller last authenticated with it; null if unused.' },
        createdAt: dateTime,
      },
    },
    CreatedApiKey: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'name', 'prefix', 'scope', 'expiresAt', 'lastUsedAt', 'createdAt', 'token'],
      properties: {
        id: { type: 'string', format: 'uuid' },
        name: { type: 'string' },
        prefix: { type: 'string' },
        scope: { type: 'string', enum: [...API_KEY_SCOPES] },
        expiresAt: nullableDateTime,
        lastUsedAt: nullableDateTime,
        createdAt: dateTime,
        token: {
          type: 'string',
          description: 'The bearer token to send in Authorization: Bearer <token>. Shown only this once.',
        },
      },
    },
    ApiKeyInput: {
      type: 'object',
      additionalProperties: false,
      required: ['name'],
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 100 },
        scope: { type: 'string', enum: [...API_KEY_SCOPES], default: 'full' },
        expiresInDays: { type: ['integer', 'null'], minimum: 1, maximum: 3650 },
      },
    },
    ApiKeyCollection: {
      type: 'object',
      required: ['items', 'pagination'],
      properties: {
        items: { type: 'array', items: { $ref: '#/components/schemas/ApiKey' } },
        pagination: { $ref: '#/components/schemas/Pagination' },
      },
    },
  }
}

function apiKeyCollectionPath() {
  const admin = { tags: ['api-keys'], security: sessionSecurity, 'x-local-role': 'admin' }
  return {
    get: {
      ...admin,
      operationId: 'listApiKeys',
      summary: 'List your personal API keys (administrators, browser session only)',
      parameters: [
        ...parameters,
        { $ref: '#/components/parameters/Page' },
        { $ref: '#/components/parameters/PageSizeLarge' },
      ],
      responses: { '200': success('#/components/schemas/ApiKeyCollection'), ...errors },
    },
    post: {
      ...admin,
      operationId: 'createApiKey',
      summary: 'Create a personal API key; the response is the only time its secret is shown (administrators)',
      parameters,
      requestBody: {
        required: true,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiKeyInput' } } },
      },
      responses: {
        '201': { ...success('#/components/schemas/CreatedApiKey'), description: 'API key created' },
        ...errors,
      },
    },
  }
}

function apiKeyItemPath() {
  const admin = { tags: ['api-keys'], security: sessionSecurity, 'x-local-role': 'admin' }
  return {
    get: {
      ...admin,
      operationId: 'getApiKey',
      summary: 'Read one of your personal API keys, without its secret (administrators, browser session only)',
      parameters: [...parameters, pathParameter('apiKeyId', { type: 'string', format: 'uuid' })],
      responses: { '200': success('#/components/schemas/ApiKey'), ...errors },
    },
    delete: {
      ...admin,
      operationId: 'deleteApiKey',
      summary: 'Revoke a personal API key immediately (administrators, browser session only)',
      parameters: [...parameters, pathParameter('apiKeyId', { type: 'string', format: 'uuid' })],
      responses: { '204': { description: 'API key revoked', headers: headers() }, ...errors },
    },
  }
}
