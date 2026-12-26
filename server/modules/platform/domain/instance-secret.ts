export const MIN_INSTANCE_SECRET_LENGTH = 32

export type DerivedSecretPurpose =
  | 'better-auth'
  | 'connector-credentials'
  | 'download-resource-ref'
  | 'lan-prefetch-grant'

export function validateInstanceSecret(secret: string): void {
  if (secret.length < MIN_INSTANCE_SECRET_LENGTH) {
    throw new Error(`CRYPTO_SECRET must be at least ${MIN_INSTANCE_SECRET_LENGTH} characters.`)
  }
}

export async function deriveSecret(instanceSecret: string, purpose: DerivedSecretPurpose): Promise<string> {
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(instanceSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(`instance:${purpose}`))
  return toHex(new Uint8Array(signature))
}

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}
