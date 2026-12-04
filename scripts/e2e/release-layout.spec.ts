import { test, expect, type Page } from '@playwright/test'

const password = 'Browser-fixture-only-2026!'
const csrf = {'X-Lumirror-Request':'fetch'}
const viewports = [
  {width:1920,height:1080}, {width:1366,height:768}, {width:768,height:1024},
  {width:390,height:844}, {width:360,height:640}
]
const routes = [
  ['/admin/dashboard','数据概览'], ['/admin/departments','部门管理'], ['/admin/teams','团队管理'],
  ['/admin/employees','成员管理'], ['/admin/users','账号与权限'], ['/admin/periods','评价周期'],
  ['/admin/evaluation-codes','评价活动'], ['/admin/verify-codes','邀请码'], ['/admin/tasks','评价任务'],
  ['/admin/results','评分结果'], ['/admin/trends','趋势看板'], ['/admin/settings/score-rules','综合评分计算规则'],
  ['/admin/settings','基础与安全设置'], ['/admin/import-export','导入与导出']
]

async function assertFits(page:Page,label:string) {
  const measurements = await page.evaluate(() => ({
    width:window.innerWidth,scrollWidth:document.documentElement.scrollWidth,
    overflowing:Array.from(document.querySelectorAll('body *')).filter((element) => {
      const rect = element.getBoundingClientRect()
      return rect.width>0 && rect.right>window.innerWidth+1 && getComputedStyle(element).visibility!=='hidden'
    }).slice(0,6).map((element) => `${element.tagName}.${element.className}`)
  }))
  expect.soft(measurements.scrollWidth,`${label}: ${JSON.stringify(measurements)}`).toBeLessThanOrEqual(measurements.width+1)
}

for (const viewport of viewports) for (const theme of ['light','dark']) {
  test(`core layouts ${viewport.width}x${viewport.height} ${theme}`,async ({page},testInfo) => {
    test.setTimeout(90_000)
    const errors:string[] = []
    page.on('pageerror',(error) => errors.push(error.message))
    await page.setViewportSize(viewport)
    await page.addInitScript((theme) => localStorage.setItem('lumirror.admin.theme',theme),theme)
    await page.goto('/admin/login')
    await expect(page.locator('html')).toHaveAttribute('data-admin-theme',theme)
    await assertFits(page,'login')
    await page.getByPlaceholder('后台账号').fill('admin')
    await page.getByPlaceholder('登录密码').fill(password)
    await page.getByRole('button',{name:'登录后台'}).click()
    await expect(page).toHaveURL(/\/admin\/dashboard$/)

    for (const [route,title] of routes) await test.step(route,async () => {
      await page.goto(route,{waitUntil:'networkidle'})
      await expect(page.getByRole('heading',{name:title,exact:true})).toBeVisible()
      await expect(page.locator('html')).toHaveAttribute('data-admin-theme',theme)
      await assertFits(page,route)
      if (route==='/admin/dashboard') {
        for (const label of ['当前评价周期','当前评价团队','评价对象人数']) {
          await expect.soft(page.locator('.stat-card').filter({hasText:label})).not.toContainText('--')
        }
        if (viewport.width<=390) await page.screenshot({path:testInfo.outputPath('dashboard.png'),fullPage:true})
      }
      const dialogFor:Record<string,{button:string;title:string;footer:string}> = {
        '/admin/employees':{button:'新增成员',title:'新增成员',footer:'保存'},
        '/admin/periods':{button:'新增评价周期',title:'新增评价周期',footer:'保存'},
        '/admin/evaluation-codes':{button:'创建评价活动',title:'创建评价活动',footer:'下一步'}
      }
      const entry = dialogFor[route]
      if (entry) {
        await page.getByRole('button',{name:entry.button,exact:true}).click()
        const dialog = page.getByRole('dialog',{name:entry.title,exact:true})
        await expect(dialog).toBeVisible()
        await assertFits(page,`${route} dialog`)
        const button = dialog.getByRole('button',{name:entry.footer,exact:true})
        await button.scrollIntoViewIfNeeded()
        await expect(button).toBeInViewport()
        await button.click({trial:true})
        if (route==='/admin/evaluation-codes' && viewport.width<=390) await page.screenshot({path:testInfo.outputPath('activity-dialog.png'),fullPage:true})
        await dialog.getByRole('button',{name:'取消',exact:true}).click()
        await expect(dialog).not.toBeVisible()
      }
    })

    if (viewport.width<=768) {
      await page.getByRole('button',{name:'打开菜单',exact:true}).click()
      const menu = page.locator('.admin-shell aside')
      await expect(menu).toBeInViewport()
      await menu.getByRole('link',{name:'数据概览',exact:true}).click()
      await expect(page.locator('.admin-shell')).not.toHaveClass(/mobile-open/)
    }
    const response = await page.request.post('/api/admin/evaluation-activities/create-flow',{headers:csrf,data:{
      name:`布局验证 ${viewport.width} ${theme} ${Date.now()}`,teamId:'team_rd',participantMode:'quantity',participantCount:1,
      targetType:'employee',employeeTargetScope:'custom',targetEmployeeIds:['emp_005'],excludeSelf:false,
      periodMode:'existing',periodId:'period_demo',minSampleSize:3,
      startTime:new Date(Date.now()-1000).toISOString(),endTime:new Date(Date.now()+600000).toISOString()
    }})
    expect(response.ok(),await response.text()).toBeTruthy()
    const created = (await response.json()).data
    await page.goto(`/i/${created.activity.linkCode}`)
    await expect(page.getByRole('button',{name:'开始评价',exact:true})).toBeVisible()
    await assertFits(page,'public entry')
    await page.getByPlaceholder('请输入 6 位数字').fill(created.verifyCodes[0].code)
    await page.getByRole('button',{name:'开始评价',exact:true}).click()
    await expect(page).toHaveURL(/\/evaluate$/)
    await expect(page.locator('.score-row input')).toHaveCount(3)
    await assertFits(page,'public scoring')
    if (viewport.width<=390) await page.screenshot({path:testInfo.outputPath('public-scoring.png'),fullPage:true})
    expect(errors).toEqual([])
  })
}
