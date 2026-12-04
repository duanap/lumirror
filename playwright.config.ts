import { defineConfig, devices } from '@playwright/test'

export default defineConfig({
  testDir:'./scripts/e2e',
  testMatch:'**/*.spec.ts',
  fullyParallel:false,
  workers:1,
  timeout:45_000,
  expect:{timeout:10_000},
  retries:0,
  reporter:[['list'],['html',{open:'never'}]],
  use:{baseURL:'http://127.0.0.1:18181',trace:'retain-on-failure',screenshot:'only-on-failure',launchOptions:{executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE}},
  projects:[
    {name:'desktop-chromium',use:{...devices['Desktop Chrome']}},
    // The layout suite explicitly exercises five viewports and both themes.
    {name:'mobile-chromium',testIgnore:'**/release-layout.spec.ts',use:{...devices['Pixel 7']}}
  ],
  webServer:{command:'npm run build && node scripts/e2e/server.mjs',url:'http://127.0.0.1:18181/admin/login',reuseExistingServer:false,timeout:90_000}
})
