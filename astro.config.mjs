// SPDX-License-Identifier: Apache-2.0
import { defineConfig, passthroughImageService } from 'astro/config'
import starlight from '@astrojs/starlight'
import starlightLinksValidator from 'starlight-links-validator'
import starlightLlmsTxt from 'starlight-llms-txt'
import { PRE_RELEASE, SITE, readKoinonVersion } from './site.config.mjs'

// The release the pages describe, read from koinon.ref next to this file and passed to the pages
// (Banner, SiteTitle) as import.meta.env.KOINON_VERSION.
const KOINON_VERSION = readKoinonVersion(new URL('./koinon.ref', import.meta.url))

// No analytics. No external fonts (Geist is self-hosted, see src/styles/koinon.css). No deploy from
// this repository's CI: Cloudflare builds from GitHub itself.
export default defineConfig({
  site: SITE,
  vite: { define: { 'import.meta.env.KOINON_VERSION': JSON.stringify(KOINON_VERSION) } },
  // Only the logo, favicon and mascot SVGs go through the image pipeline; they need no resizing, so
  // skip sharp (a native dependency) and keep the install small.
  image: { service: passthroughImageService() },
  // The page "Gateway modes" became "Gateway" when agentgateway was removed: keep its old address.
  redirects: { '/docs/operate/gateway-modes/': '/docs/operate/gateway/' },
  integrations: [
    starlight({
      title: 'Koinon',
      description: 'Install Koinon, connect GitHub and run your first agent.',
      logo: {
        light: './src/assets/koinon-mark-light.svg',
        dark: './src/assets/koinon-mark-dark.svg',
        alt: 'Koinon',
      },
      favicon: '/favicon.svg',
      social: [{ icon: 'github', label: 'GitHub', href: 'https://github.com/stateracloud/koinon' }],
      editLink: { baseUrl: 'https://github.com/stateracloud/koinon-docs/edit/main/' },
      customCss: ['./src/styles/koinon.css'],
      components: {
        Banner: './src/components/Banner.astro',
        SiteTitle: './src/components/SiteTitle.astro',
        SocialIcons: './src/components/SocialIcons.astro',
      },
      // The pre-release switch (site.config.mjs): tell search engines not to list any page.
      head: PRE_RELEASE ? [{ tag: 'meta', attrs: { name: 'robots', content: 'noindex, nofollow' } }] : [],
      plugins: [
        // The quickstart shows http://localhost:8080 for the reader's own machine: not a broken link.
        starlightLinksValidator({ errorOnLocalLinks: false }),
        starlightLlmsTxt({
          projectName: 'Koinon',
          description:
            'Koinon is an open source org-and-work layer for AI agents on Kubernetes. These pages cover installing, operating and using it.',
        }),
      ],
      sidebar: [
        { label: 'Start here', items: [{ label: 'What is Koinon', slug: 'docs' }, 'docs/start/prerequisites', 'docs/start/substrate', 'docs/start/quickstart'] },
        {
          label: 'Install and operate',
          items: [
            {
              label: 'Install and upgrade',
              collapsed: true,
              items: [
                'docs/operate/private-registries',
                'docs/operate/upgrading',
                'docs/operate/backup-restore',
                { label: 'Secret keys', slug: 'docs/operate/secret-keys' },
                { label: 'Move the KEK wrapping key', slug: 'docs/operate/kek-key-move' },
              ],
            },
            {
              label: 'Sign-in and code hosts',
              collapsed: true,
              items: ['docs/operate/oidc', 'docs/operate/github-app', 'docs/operate/ghes', 'docs/operate/gitea'],
            },
            {
              label: 'Models and tools',
              collapsed: true,
              items: [
                'docs/operate/models',
                'docs/operate/mcp-servers',
                'docs/operate/mcp-server-tls',
                'docs/operate/gateway',
                { label: 'Agent passport', slug: 'docs/operate/agent-passport' },
                { label: 'Check an agent passport', slug: 'docs/operate/passport-receivers' },
              ],
            },
            {
              label: 'Cost',
              collapsed: true,
              items: [
                'docs/operate/prices',
                { label: 'Default price list', slug: 'docs/operate/default-prices' },
                'docs/operate/budgets',
              ],
            },
            {
              label: 'Sandboxes',
              collapsed: true,
              items: [
                { label: 'Sandbox size and defaults', slug: 'docs/operate/sandbox-resources' },
                { label: 'Stuck sandboxes', slug: 'docs/operate/agent-health' },
                { label: 'Recover admin access', slug: 'docs/operate/recover-admin-access' },
                { label: 'Sandbox break-glass', slug: 'docs/operate/sandbox-break-glass' },
              ],
            },
            {
              label: 'Audit and monitoring',
              collapsed: true,
              items: ['docs/operate/audit', 'docs/operate/audit-export', 'docs/operate/retention', 'docs/operate/metrics'],
            },
          ],
        },
        {
          label: 'Use Koinon',
          items: [
            'docs/use/tasks-and-inbox',
            'docs/use/ask-user',
            'docs/use/triggers',
            'docs/use/scoped-approvals',
            'docs/use/home-checkpoints',
          ],
        },
        { label: 'Contribute', items: ['docs/contribute'] },
      ],
    }),
  ],
})
