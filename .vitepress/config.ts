import { defineConfig } from 'vitepress'
import { nav, sidebar } from './navigation.ts'

const repository = 'https://github.com/Kevinjohn/oss-adonisjs-sqlite-backup'

export default defineConfig({
  srcDir: 'docs',
  outDir: 'docs/.vitepress/dist',
  cacheDir: 'docs/.vitepress/cache',
  title: 'SQLite Backup for AdonisJS',
  description: 'Verified SQLite backup and prepare-only restore for AdonisJS 7 Lucid apps',
  base: '/oss-adonisjs-sqlite-backup/',
  cleanUrls: true,
  lastUpdated: true,
  transformPageData(pageData) {
    if (pageData.relativePath.startsWith('reference/api/')) {
      pageData.frontmatter.editLink = false
    }
  },
  themeConfig: {
    search: { provider: 'local' },
    socialLinks: [{ icon: 'github', link: repository }],
    editLink: { pattern: `${repository}/edit/main/docs/:path` },
    nav,
    sidebar,
  },
})
