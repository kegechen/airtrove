import type { EditionSummary } from '@shared/editions'
import type { InstanceSettings, InstanceSettingsPatch } from '@shared/types/platform'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { describe, expect, it } from 'vitest'
import { editionSummary, editionUpgrade } from '@/test/edition'
import { server } from '@/test/msw'
import { renderApp } from '@/test/render-app'

const defaults: InstanceSettings = {
  site: { origin: 'https://first.app.test', source: 'setting' },
  mail: { available: true, from: null },
  streaming: { available: true },
  trakt: { clientId: null, configured: false },
  stremioLiveStreamLimit: 2,
  pauseLimitMinutes: 30,
}

const full = { storages: 1, downloadNodes: 1, members: 5, indexers: 1, notificationChannels: 1 }
const communityFull = { storages: 2, downloadNodes: 2, members: 5, indexers: 2, notificationChannels: 2 }
const ACCOUNT = { id: 'acc_1', name: 'Saltbo' }

const pro = editionSummary({
  edition: 'pro',
  used: full,
  account: ACCOUNT,
  license: { id: 'lic_pro', edition: 'pro', syncedAt: new Date().toISOString() },
})

const plus = editionSummary({
  edition: 'plus',
  editionName: 'Plus',
  features: [],
  used: full,
  account: ACCOUNT,
  limits: { storages: 3, downloadNodes: 2, members: 15, indexers: 3, notificationChannels: 3 },
  upgrades: [editionUpgrade('pro', 'Pro')],
  license: { id: 'lic_plus', edition: 'plus', syncedAt: new Date().toISOString() },
})

function serveSettings(initial: InstanceSettings) {
  let current = initial
  const patches: InstanceSettingsPatch[] = []
  server.use(
    http.get('/api/instance-settings', () => HttpResponse.json(current)),
    http.patch('/api/instance-settings', async ({ request }) => {
      const patch = (await request.json()) as InstanceSettingsPatch
      patches.push(patch)
      if (patch.siteOrigin && !patch.siteOrigin.startsWith('https://')) {
        return HttpResponse.json(
          { type: 'https://app.test/problems/invalid-instance-setting', status: 422, detail: 'Not HTTPS' },
          { status: 422, headers: { 'Content-Type': 'application/problem+json' } },
        )
      }
      current = {
        ...current,
        ...(patch.siteOrigin ? { site: { origin: patch.siteOrigin, source: 'setting' as const } } : {}),
        ...(patch.mailFrom !== undefined ? { mail: { ...current.mail, from: patch.mailFrom } } : {}),
        ...(patch.trakt !== undefined
          ? { trakt: { clientId: patch.trakt?.clientId ?? null, configured: Boolean(patch.trakt) } }
          : {}),
        ...(patch.stremioLiveStreamLimit ? { stremioLiveStreamLimit: patch.stremioLiveStreamLimit } : {}),
        ...(patch.pauseLimitMinutes ? { pauseLimitMinutes: patch.pauseLimitMinutes } : {}),
      }
      return HttpResponse.json(current)
    }),
  )
  return patches
}

function serveEdition(initial: EditionSummary) {
  const state = { edition: initial, syncs: 0 }
  server.use(
    http.get('/api/edition', () => HttpResponse.json(state.edition)),
    http.get('/api/license', () =>
      HttpResponse.json({
        manageUrl: 'https://cloud.test/instances',
        services: [],
        ...(state.edition.account ? { account: ACCOUNT } : {}),
      }),
    ),
    http.get('/api/downloader-order', () => HttpResponse.json({ items: [] })),
    http.post('/api/license/syncs', () => {
      state.syncs += 1
      return HttpResponse.json(
        {
          id: crypto.randomUUID(),
          syncedAt: new Date().toISOString(),
          license: {
            manageUrl: 'https://cloud.test/instances',
            services: [],
            ...(state.edition.account ? { account: state.edition.account } : {}),
          },
        },
        { status: 201 },
      )
    }),
  )
  return state
}

describe('Admin › Site', () => {
  it('orders the downloaders for automatic downloads and sets the pause limit', async () => {
    serveEdition(editionSummary())
    const patches = serveSettings(defaults)
    const hosted = { id: 'hosted-1', kind: 'hosted', description: null, enabled: true }
    const own = { id: 'own-1', kind: 'agent', description: 'Home NAS', enabled: true }
    const orders: unknown[] = []
    server.use(
      http.get('/api/downloader-order', () => HttpResponse.json({ items: [hosted, own] })),
      http.put('/api/downloader-order', async ({ request }) => {
        const body = (await request.json()) as { order: string[] }
        orders.push(body)
        const byId = new Map([hosted, own].map((item) => [item.id, item]))
        return HttpResponse.json({ items: body.order.map((id) => byId.get(id)) })
      }),
    )
    renderApp('/admin/site')

    const downloads = await screen.findByRole('region', { name: 'Downloads' })
    const order = await within(downloads).findByRole('list', { name: 'Downloader order' })
    await waitFor(() =>
      expect(
        within(order)
          .getAllByRole('listitem')
          .map((item) => item.textContent),
      ).toEqual([expect.stringContaining('Hosted download'), expect.stringContaining('Home NAS')]),
    )
    expect(within(order).getByRole('button', { name: 'Move Hosted download up' })).toBeDisabled()
    fireEvent.click(within(order).getByRole('button', { name: 'Move Home NAS up' }))
    await waitFor(() => expect(orders.at(-1)).toEqual({ order: ['own-1', 'hosted-1'] }))
    await waitFor(() =>
      expect(
        within(order)
          .getAllByRole('listitem')
          .map((item) => item.textContent),
      ).toEqual([expect.stringContaining('Home NAS'), expect.stringContaining('Hosted download')]),
    )

    expect(within(downloads).getByLabelText('Pause limit')).toHaveTextContent('30 minutes')
    fireEvent.click(within(downloads).getByRole('button', { name: 'Lengthen the limit' }))
    await waitFor(() => expect(patches.at(-1)).toEqual({ pauseLimitMinutes: 60 }))
    await waitFor(() => expect(within(downloads).getByLabelText('Pause limit')).toHaveTextContent('1 hour'))
    fireEvent.click(within(downloads).getByRole('button', { name: 'Shorten the limit' }))
    await waitFor(() => expect(patches.at(-1)).toEqual({ pauseLimitMinutes: 30 }))
  })

  it('saves the site address, the mail sender, the Trakt app, music tags and the Stremio limit [spec: instance/site-address-warns-passkeys]', async () => {
    serveEdition(editionSummary())
    const patches = serveSettings(defaults)
    renderApp('/admin/site')

    const services = await screen.findByRole('region', { name: 'Site services' })
    expect(within(services).getByText('https://first.app.test')).toBeInTheDocument()

    fireEvent.click(within(services).getByRole('button', { name: 'Edit' }))
    const origin = within(services).getByLabelText('Site address')
    expect(origin).toHaveValue('https://first.app.test')
    expect(within(services).getByText(/existing passkeys stop working/)).toBeInTheDocument()
    fireEvent.change(origin, { target: { value: 'http://media.app.test' } })
    fireEvent.click(within(services).getByRole('button', { name: 'Save' }))
    expect(await within(services).findByRole('alert')).toHaveTextContent('Enter an HTTPS address')
    fireEvent.change(origin, { target: { value: 'https://media.app.test' } })
    fireEvent.click(within(services).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(patches.at(-1)).toEqual({ siteOrigin: 'https://media.app.test' }))

    fireEvent.click(within(services).getByRole('button', { name: 'Configure' }))
    fireEvent.change(within(services).getByLabelText('Sender address'), { target: { value: 'no-reply@app.test' } })
    fireEvent.click(within(services).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(patches.at(-1)).toEqual({ mailFrom: 'no-reply@app.test' }))

    const integrations = screen.getByRole('region', { name: 'Integrations & playback' })
    fireEvent.click(within(integrations).getByRole('button', { name: 'Configure' }))
    fireEvent.change(within(integrations).getByLabelText('Client ID'), { target: { value: 'trakt-client' } })
    fireEvent.click(within(integrations).getByRole('button', { name: 'Save' }))
    expect(await within(integrations).findByRole('alert')).toHaveTextContent('Both the Client ID')
    fireEvent.change(within(integrations).getByLabelText('Client Secret'), { target: { value: 'trakt-secret' } })
    fireEvent.click(within(integrations).getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(patches.at(-1)).toEqual({ trakt: { clientId: 'trakt-client', clientSecret: 'trakt-secret' } }),
    )
    fireEvent.click(await within(integrations).findByRole('button', { name: 'Edit' }))
    expect(within(integrations).getByPlaceholderText('Saved; leave empty to keep it')).toBeInTheDocument()

    fireEvent.click(within(integrations).getByRole('button', { name: 'Increase limit' }))
    await waitFor(() => expect(patches.at(-1)).toEqual({ stremioLiveStreamLimit: 3 }))
  })

  it('shows whether downloads play while they download, and how to turn it on [spec: instance/streaming-state-shown]', async () => {
    serveEdition(editionSummary())
    serveSettings({ ...defaults, streaming: { available: false } })
    const view = renderApp('/admin/site')

    const downloads = await screen.findByRole('region', { name: 'Downloads' })
    expect(within(downloads).getByText('Play while downloading')).toBeInTheDocument()
    expect(within(downloads).getByText('Off')).toBeInTheDocument()
    expect(within(downloads).getByText(/Enable R2 in the Cloudflare dashboard, then deploy again/)).toBeInTheDocument()
    view.unmount()

    serveSettings(defaults)
    renderApp('/admin/site')
    const on = await screen.findByRole('region', { name: 'Downloads' })
    expect(await within(on).findByText('On')).toBeInTheDocument()
    expect(within(on).queryByText(/Enable R2/)).not.toBeInTheDocument()
  })

  it('shows an origin the environment sets as read-only, and says when mail cannot be sent', async () => {
    serveEdition(editionSummary())
    serveSettings({
      ...defaults,
      site: { origin: 'https://app.test', source: 'environment' },
      mail: { available: false, from: null },
    })
    renderApp('/admin/site')

    const services = await screen.findByRole('region', { name: 'Site services' })
    expect(within(services).getByText('Environment')).toBeInTheDocument()
    expect(within(services).queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument()
    expect(within(services).getByText(/PUBLIC_APP_ORIGIN/)).toBeInTheDocument()
    expect(within(services).getByText(/no Cloudflare Email Service binding/)).toBeInTheDocument()
  })

  it('shows Community usage against each limit beside what Pro unlocks, bought in the cloud with no code [spec: editions/license-page]', async () => {
    serveSettings(defaults)
    const state = serveEdition(editionSummary({ used: communityFull, account: ACCOUNT }))
    renderApp('/admin/site')

    const community = await screen.findByRole('region', { name: 'Airtrove' })
    expect(within(community).getByText('Community')).toBeInTheDocument()
    expect(within(community).getByText(/Free to use\. The 5 items below have limits; 5 are full/u)).toBeInTheDocument()
    const storages = within(community).getByText('Storages').closest('li') as HTMLElement
    expect(within(storages).getByText('2 / 2')).toBeInTheDocument()
    expect(storages).toHaveAttribute('data-full', 'true')
    expect(within(community).queryByText('Synced lists')).not.toBeInTheDocument()

    const offer = screen.getByRole('region', { name: 'Upgrade' })
    expect(within(offer).getByText('No cap on any limit')).toBeInTheDocument()
    expect(within(offer).getByRole('link', { name: 'Buy Pro' })).toHaveAttribute('href', 'https://cloud.test/buy-pro')
    expect(within(offer).getByText(/Buy it for this instance in your cloud account/u)).toBeInTheDocument()
    expect(within(offer).queryByRole('textbox')).not.toBeInTheDocument()

    state.edition = pro
    fireEvent.click(within(offer).getByRole('button', { name: 'Bought it? Sync now' }))
    await screen.findByText(/Everything unlocked/u)
    expect(state.syncs).toBe(1)
    expect(screen.queryByRole('region', { name: 'Upgrade' })).not.toBeInTheDocument()
  })

  it('offers every edition above a Community instance, each with what it allows [spec: editions/upgrade-choices]', async () => {
    serveSettings(defaults)
    serveEdition(
      editionSummary({
        used: full,
        account: ACCOUNT,
        upgrades: [editionUpgrade('plus', 'Plus', { storages: 3, members: 15 }), editionUpgrade('pro', 'Pro')],
      }),
    )
    renderApp('/admin/site')

    const offer = await screen.findByRole('region', { name: 'Upgrade' })
    expect(within(offer).getByText('Plus')).toBeInTheDocument()
    expect(within(offer).getByText(/Storages 3 · .*Members 15/u)).toBeInTheDocument()
    expect(within(offer).getByRole('link', { name: 'Buy Plus' })).toHaveAttribute('href', 'https://cloud.test/buy-plus')
    expect(within(offer).getByRole('link', { name: 'Buy Pro' })).toHaveAttribute('href', 'https://cloud.test/buy-pro')
  })

  it('shows a Plus card with its badge, caps and the one edition above it [spec: editions/upgrade-choices]', async () => {
    serveSettings(defaults)
    serveEdition(plus)
    renderApp('/admin/site')

    const card = await screen.findByRole('region', { name: 'Airtrove' })
    expect(within(card).getByText('PLUS')).toBeInTheDocument()
    expect(card).toHaveTextContent('Plus edition')
    const storages = within(card).getByText('Storages').closest('li') as HTMLElement
    expect(within(storages).getByText('1 / 3')).toBeInTheDocument()
    const offer = await screen.findByRole('region', { name: 'Upgrade' })
    expect(within(offer).queryByText('Plus')).not.toBeInTheDocument()
    expect(within(offer).getByRole('link', { name: 'Buy Pro' })).toBeInTheDocument()
  })

  it('shows the Pro edition card with the PRO badge, cloud account and unlimited usage [spec: editions/license-page]', async () => {
    serveSettings(defaults)
    serveEdition(pro)
    renderApp('/admin/site')

    const passport = await screen.findByRole('region', { name: 'Airtrove' })
    expect(within(passport).getByText('PRO')).toBeInTheDocument()
    expect(within(passport).getByText('Saltbo')).toBeInTheDocument()
    expect(within(passport).getByText(/Everything unlocked/u)).toBeInTheDocument()
    expect(within(passport).getByRole('button', { name: 'Sync now' })).toBeInTheDocument()
    expect(within(passport).getByRole('link', { name: 'Manage account' })).toHaveAttribute(
      'href',
      'https://cloud.test/instances',
    )
    expect(screen.queryByText('1 / 1')).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Unlock everything' })).not.toBeInTheDocument()
  })

  it('connects the instance to a cloud account with a code approved in the cloud [spec: downloads/hosted/connect-account, downloads/hosted/disconnected-shown]', async () => {
    serveSettings(defaults)
    const state = serveEdition(editionSummary())
    let claims = 0
    server.use(
      http.post('/api/license/claims', () => {
        claims += 1
        return HttpResponse.json(
          {
            id: crypto.randomUUID(),
            userCode: 'WDJB-MJHT',
            verificationUri: 'https://cloud.test/claim',
            verificationUriComplete: 'https://cloud.test/claim?code=WDJB-MJHT',
            expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
          },
          { status: 201 },
        )
      }),
    )
    renderApp('/admin/site')

    const card = await screen.findByRole('region', { name: 'Airtrove' })
    expect(within(card).getByText(/No cloud account connected/u)).toBeInTheDocument()
    expect(within(card).getByText(/free monthly allowance of hosted download/u)).toBeInTheDocument()
    fireEvent.click(within(card).getByRole('button', { name: 'Connect cloud account' }))

    expect(await within(card).findByText('WDJB-MJHT')).toBeInTheDocument()
    expect(within(card).getByRole('link', { name: 'Approve in your cloud account' })).toHaveAttribute(
      'href',
      'https://cloud.test/claim?code=WDJB-MJHT',
    )
    await waitFor(() => expect(state.syncs).toBeGreaterThan(0))
    expect(claims).toBe(1)

    state.edition = editionSummary({ account: ACCOUNT })
    await within(card).findByText('Saltbo', undefined, { timeout: 8_000 })
    expect(within(card).getByRole('link', { name: 'Manage account' })).toHaveAttribute(
      'href',
      'https://cloud.test/instances',
    )
    expect(within(card).queryByText('WDJB-MJHT')).not.toBeInTheDocument()

    state.edition = editionSummary()
    fireEvent.click(within(card).getByRole('button', { name: 'Sync now' }))
    await within(card).findByText(/No cloud account connected/u)
    expect(within(card).queryByText('WDJB-MJHT')).not.toBeInTheDocument()
    expect(within(card).getByRole('button', { name: 'Connect cloud account' })).toBeInTheDocument()
  }, 15_000)

  it('shows the running version and guides updating via Sync fork when a newer release is available [spec: instance/update-notice-guides-sync-fork]', async () => {
    serveSettings(defaults)
    serveEdition(editionSummary())
    server.use(
      http.get('/api/version', () =>
        HttpResponse.json({
          current: '1.0.0',
          commit: 'abc1234',
          updateAvailable: true,
          latest: {
            version: '1.2.0',
            tagName: 'v1.2.0',
            url: 'https://github.com/bonaysoft/airtrove/releases/tag/v1.2.0',
            notes: 'Added guided onboarding and release update notices.',
            publishedAt: '2026-12-08T00:00:00Z',
          },
          repositoryUrl: 'https://github.com/bonaysoft/airtrove',
        }),
      ),
    )

    renderApp('/admin/site')

    const notice = await screen.findByRole('region', {
      name: /A newer version of Airtrove is out: v1\.0\.0 → v1\.2\.0/,
    })
    expect(within(notice).getByText('Added guided onboarding and release update notices.')).toBeVisible()
    expect(within(notice).getByText(/choose Sync fork/u)).toBeVisible()
    expect(within(notice).getByRole('link', { name: 'Sync fork guide' })).toHaveAttribute(
      'href',
      'https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/working-with-forks/syncing-a-fork',
    )
    expect(
      within(notice).getByText(/Workers Builds redeploys automatically and applies any pending migrations/u),
    ).toBeVisible()
    expect(within(notice).getByRole('link', { name: 'Release notes' })).toHaveAttribute(
      'href',
      'https://github.com/bonaysoft/airtrove/releases/tag/v1.2.0',
    )
    expect(screen.getByText('v1.0.0 · abc1234')).toBeVisible()
  })

  it('opens the synced license certificate card from the edition header and hides the trigger without one [spec: editions/license-certificate-card]', async () => {
    serveSettings(defaults)
    serveEdition(
      editionSummary({
        edition: 'pro',
        used: full,
        account: ACCOUNT,
        license: {
          id: 'lic_pro',
          edition: 'pro',
          syncedAt: new Date().toISOString(),
          certificateImageSha256: 'abc123sha',
        },
      }),
    )

    renderApp('/admin/site')

    const trigger = await screen.findByRole('button', { name: 'View certificate' })
    fireEvent.click(trigger)

    const dialog = await screen.findByRole('dialog', { name: 'License certificate' })
    const image = within(dialog).getByRole('img', { name: 'Airtrove PRO license certificate' })
    expect(image).toHaveAttribute('src', '/api/license/certificate-image?v=abc123sha')

    fireEvent.click(within(dialog).getByRole('button', { name: 'Flip card' }))
    expect(within(dialog).getByText('lic_pro')).toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Close certificate' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'License certificate' })).not.toBeInTheDocument())
  })

  it('does not show the certificate button when no certificate image is synced', async () => {
    serveSettings(defaults)
    serveEdition(pro)

    renderApp('/admin/site')

    await screen.findByRole('button', { name: 'Sync now' })
    expect(screen.queryByRole('button', { name: 'View certificate' })).not.toBeInTheDocument()
  })

  it('displays LAN cache concurrency and retries failed prefetch items', async () => {
    serveSettings(defaults)
    serveEdition(pro)
    const retried: unknown[] = []
    server.use(
      http.get('/api/lan-cache/status', () =>
        HttpResponse.json({
          nodes: [
            {
              downloaderId: 'dl-lan-1',
              nodeName: 'Home Node',
              online: true,
              lanServe: true,
              lanUrl: 'http://192.168.10.10:18920',
              cacheUsedBytes: 1024,
              cacheMaxBytes: 1024 * 1024,
              cachedCount: 1,
              watchCount: 0,
              prefetchConcurrency: 8,
              perStorageConcurrency: 4,
              active: [],
              queued: [],
              recentFailed: [
                { fileId: 'f-1', fileName: 'ep01.mp4', error: 'HTTP 403', failedAt: 100 },
                { fileId: 'f-2', fileName: 'ep02.mp4', error: 'HTTP 500', failedAt: 101 },
                { fileId: 'f-1', fileName: 'ep01.mp4', error: 'HTTP 403', failedAt: 99 },
              ],
            },
          ],
        }),
      ),
      http.post('/api/lan-cache/prefetch', async ({ request }) => {
        retried.push(await request.json())
        return HttpResponse.json(
          {
            downloaderId: 'dl-lan-1',
            nodeName: 'Home Node',
            totalMatched: 2,
            truncated: false,
            queued: 2,
            skippedCached: 0,
            skippedActive: 0,
            skippedTooLarge: 0,
            skippedUnsupported: 0,
          },
          { status: 202 },
        )
      }),
    )

    renderApp('/admin/site')

    expect(await screen.findByText('8 workers (max 4/drive)')).toBeInTheDocument()
    const retryBtn = screen.getByRole('button', { name: 'Retry failed (2)' })
    fireEvent.click(retryBtn)

    await waitFor(() => expect(retried).toEqual([{ downloaderId: 'dl-lan-1', fileIds: ['f-1', 'f-2'] }]))
  })
})
