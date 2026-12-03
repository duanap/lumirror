import { test, expect, type APIRequestContext, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'

const password = 'Browser-fixture-only-2026!'
const csrf = {'X-Lumirror-Request':'fetch'}
interface ActivityFixture {
  activity:{id:string;linkCode:string;name:string}
  verifyCodes:Array<{code:string;id:string}>
}
async function signInApi(request:APIRequestContext) {
  const response = await request.post('/api/admin/login',{data:{username:'admin',password}})
  expect(response.ok()).toBeTruthy()
}
async function signInUi(page:Page, username = 'admin', secret = password) {
  await page.goto('/admin/login')
  await page.getByPlaceholder('后台账号').fill(username)
  await page.getByPlaceholder('登录密码').fill(secret)
  await page.getByRole('button',{name:'登录后台'}).click()
  await expect(page).toHaveURL(/\/admin\/dashboard$/)
  await expect(page.getByRole('heading',{name:'数据概览',exact:true})).toBeVisible()
}
async function createActivity(request:APIRequestContext, count = 1):Promise<ActivityFixture> {
  const response = await request.post('/api/admin/evaluation-activities/create-flow',{headers:csrf,data:{
    name:`浏览器验证 ${Date.now()}`,teamId:'team_rd',participantMode:'quantity',participantCount:count,
    targetType:'employee',employeeTargetScope:'custom',targetEmployeeIds:['emp_005'],excludeSelf:false,
    periodMode:'existing',periodId:'period_demo',minSampleSize:3,
    startTime:new Date(Date.now()-1000).toISOString(),endTime:new Date(Date.now()+600_000).toISOString()
  }})
  expect(response.ok(),await response.text()).toBeTruthy()
  return (await response.json()).data
}
async function submitViaApi(request:APIRequestContext,activity:ActivityFixture,index = 0) {
  const entry = await request.post('/api/public/verify-entry',{data:{evaluationCode:activity.activity.linkCode,verifyCode:activity.verifyCodes[index].code}})
  expect(entry.ok(),await entry.text()).toBeTruthy()
  const token = (await entry.json()).token
  const headers = {Authorization:`Bearer ${token}`}
  const current = await request.get('/api/public/current-task',{headers})
  expect(current.ok(),await current.text()).toBeTruthy()
  const task = (await current.json()).data
  const scores = Object.fromEntries(task.rules.filter((rule:{enabled:boolean}) => rule.enabled).map((rule:{id:string}) => [rule.id,81]))
  const submitted = await request.post('/api/public/submit-score',{headers,data:{taskId:task.id,ruleSignature:task.ruleSignature,scores}})
  expect(submitted.ok(),await submitted.text()).toBeTruthy()
}
async function confirmDialog(page:Page,name:string) {
  await page.getByRole('dialog').last().getByRole('button',{name,exact:true}).click()
}

test('ordinary evaluation reconciles a lost submit response without duplicating a score',async ({page,request}) => {
  await signInApi(request)
  const activity = await createActivity(request)
  await page.goto(`/i/${activity.activity.linkCode}`)
  await page.getByPlaceholder('请输入 6 位数字').fill(activity.verifyCodes[0].code)
  await page.getByRole('button',{name:'开始评价',exact:true}).click()
  await expect(page).toHaveURL(/\/evaluate$/)
  const inputs = page.locator('.score-row input')
  await expect(inputs).toHaveCount(3)
  for (const input of await inputs.all()) await input.fill('81')
  await page.route('**/api/public/submit-score',async (route) => {
    const committed = await route.fetch()
    expect(committed.ok()).toBeTruthy()
    await route.abort('connectionfailed')
  },{times:1})
  await page.getByRole('button',{name:'提交评价',exact:true}).click()
  await confirmDialog(page,'确认提交')
  await expect(page.getByRole('heading',{name:'全部评价已完成'})).toBeVisible()
  const tasks = await request.get(`/api/admin/tasks?evaluationCodeId=${activity.activity.id}`)
  const items = (await tasks.json()).data.items
  expect(items).toHaveLength(1)
  expect(items[0].status).toBe('submitted')
  expect(items[0]).not.toHaveProperty('submittedAt')
})

test('timed entry requires a click and keeps its original claim and expiry',async ({page,request,browser}) => {
  await signInApi(request)
  const activity = await createActivity(request)
  const generated = await request.post('/api/admin/timed-invites/generate',{headers:csrf,data:{evaluationCodeId:activity.activity.id}})
  expect(generated.ok(),await generated.text()).toBeTruthy()
  const {linkCode} = (await generated.json()).data
  expect(linkCode).toMatch(/^[A-Za-z0-9_-]{43}$/)
  let claims = 0
  page.on('request',(request) => { if (request.url().endsWith('/public/timed-entry') && request.method()==='POST') claims++ })
  await page.goto(`/t/${linkCode}`)
  await expect(page.getByRole('button',{name:'开始限时评价',exact:true})).toBeVisible()
  expect(claims).toBe(0)
  await page.getByRole('button',{name:'开始限时评价',exact:true}).click()
  await expect(page).toHaveURL(/\/evaluate$/)
  await expect(page.locator('.score-row')).toHaveCount(3)
  const original = await page.evaluate(() => JSON.parse(sessionStorage.getItem('evaluation_summary') || '{}'))
  await page.goto(`/t/${linkCode}`)
  await page.getByRole('button',{name:'开始限时评价',exact:true}).click()
  await expect(page).toHaveURL(/\/evaluate$/)
  const recovered = await page.evaluate(() => JSON.parse(sessionStorage.getItem('evaluation_summary') || '{}'))
  expect(recovered.expiresAt).toBe(original.expiresAt)
  expect(claims).toBe(2)
  const outsider = await browser.newContext()
  const other = await outsider.newPage()
  await other.goto(`http://127.0.0.1:18181/t/${linkCode}`)
  const response = other.waitForResponse((response) => response.url().endsWith('/public/timed-entry'))
  await other.getByRole('button',{name:'开始限时评价',exact:true}).click()
  expect((await response).status()).toBe(409)
  await expect(other.getByRole('alert').first()).toBeVisible()
  await outsider.close()
  const listing = await request.get(`/api/admin/timed-invites?evaluationCodeId=${activity.activity.id}`)
  const row = (await listing.json()).data.items[0]
  expect(row).not.toHaveProperty('linkCode')
})

test('results stay hidden until publication and suppress a small sample in light and dark layouts',async ({page,request},testInfo) => {
  await signInApi(request)
  const activity = await createActivity(request)
  await submitViaApi(request,activity)
  const results = await request.get(`/api/admin/results?evaluationCodeId=${activity.activity.id}`)
  const before = (await results.json()).data
  expect(before.publicationStatus).toBe('unpublished')
  expect(before.items.every((row:{total:unknown;values:unknown}) => row.total == null && row.values == null)).toBeTruthy()
  const stopped = await request.post(`/api/admin/evaluation-codes/${activity.activity.id}/terminate`,{headers:csrf,data:{reason:'浏览器测试结束活动'}})
  expect(stopped.ok(),await stopped.text()).toBeTruthy()
  await signInUi(page)
  await page.goto(`/admin/results?evaluationCodeId=${activity.activity.id}`)
  await expect(page.getByText('尚未发布',{exact:true})).toBeVisible()
  await page.getByRole('button',{name:'发布结果',exact:true}).click()
  await confirmDialog(page,'确认发布')
  await expect(page.getByText('已发布固定结果',{exact:true})).toBeVisible()
  await expect(page.getByText('样本不足',{exact:true}).first()).toBeVisible()
  await expect(page.locator('.el-table__body')).not.toContainText('81')
  for (const theme of ['light','dark']) {
    await page.evaluate((theme) => { localStorage.setItem('lumirror.admin.theme',theme) },theme)
    await page.reload()
    await expect(page.locator('html')).toHaveAttribute('data-admin-theme',theme)
    await expect(page.getByText('已发布固定结果',{exact:true})).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBeTruthy()
  }
  await page.screenshot({path:testInfo.outputPath('published-small-sample.png'),fullPage:true})
  await page.getByRole('button',{name:'撤回结果',exact:true}).click()
  await page.getByRole('dialog').locator('input').fill('浏览器测试撤回结果')
  await confirmDialog(page,'确认撤回')
  await expect(page.locator('.publication-notice').getByText('结果已撤回',{exact:true})).toBeVisible()
})

test('revoking the current admin session invalidates replay of its cookie',async ({page,request}) => {
  await signInUi(page)
  const cookie = (await page.context().cookies()).find((cookie) => cookie.name==='lumirror_admin')
  expect(cookie).toBeTruthy()
  await page.goto('/admin/settings')
  const current = page.locator('.session-row').filter({hasText:'当前浏览器'})
  await current.getByRole('button',{name:'撤销',exact:true}).click()
  await confirmDialog(page,'确认撤销')
  await expect(page).toHaveURL(/\/admin\/login$/)
  const replay = await request.get('/api/admin/me',{headers:{Cookie:`lumirror_admin=${cookie!.value}`}})
  expect(replay.status()).toBe(401)
})

test('a read-only leader cannot generate invitations or publish results',async ({page,request}) => {
  await signInApi(request)
  const username = `reader_${Date.now()}`
  const created = await request.post('/api/admin/users',{headers:csrf,data:{username,displayName:'只读审阅账号',password,role:'leader',departmentId:'dep_rd',status:'active',mustChangePassword:false}})
  expect(created.ok(),await created.text()).toBeTruthy()
  const activity = await createActivity(request)
  await signInUi(page,username)
  await page.goto('/admin/verify-codes')
  await expect(page.getByRole('button',{name:'补充生成邀请码',exact:true})).toHaveCount(0)
  const forbidden = await page.request.post('/api/admin/timed-invites/generate',{headers:csrf,data:{evaluationCodeId:activity.activity.id}})
  expect(forbidden.status()).toBe(403)
  await page.goto(`/admin/results?evaluationCodeId=${activity.activity.id}`)
  await expect(page.getByRole('button',{name:'发布结果',exact:true})).toHaveCount(0)
  expect((await page.request.post(`/api/admin/evaluation-codes/${activity.activity.id}/publish`,{headers:csrf})).status()).toBe(403)
})

test('encrypted business backup can be downloaded, previewed and restored with reauthentication',async ({page,request}) => {
  await signInUi(page)
  await page.goto('/admin/import-export')
  await page.getByRole('button',{name:'导出加密业务备份',exact:true}).click()
  await confirmDialog(page,'继续')
  await page.getByRole('dialog',{name:'验证身份',exact:true}).locator('input[type=password]').fill(password)
  await confirmDialog(page,'验证并继续')
  const backupSecret = 'Browser-backup-passphrase-2026!'
  await page.getByRole('dialog',{name:'设置备份口令',exact:true}).locator('input[type=password]').fill(backupSecret)
  await confirmDialog(page,'继续')
  await page.getByRole('dialog',{name:'确认备份口令',exact:true}).locator('input[type=password]').fill(backupSecret)
  const downloading = page.waitForEvent('download')
  await confirmDialog(page,'加密并导出')
  const download = await downloading
  const filename = await download.path()
  expect(filename).toBeTruthy()
  const envelope = JSON.parse(await readFile(filename!,'utf8'))
  expect(envelope.format).toBe('lumirror-encrypted-backup-v1')
  expect(envelope).not.toHaveProperty('scores')
  await page.getByLabel('选择业务备份文件').setInputFiles(filename!)
  await page.getByRole('button',{name:'上传预检并恢复',exact:true}).click()
  await page.getByRole('dialog',{name:'验证身份',exact:true}).locator('input[type=password]').fill(password)
  await confirmDialog(page,'验证并继续')
  await page.getByRole('dialog',{name:'解密备份',exact:true}).locator('input[type=password]').fill(backupSecret)
  await confirmDialog(page,'继续')
  await expect(page.getByRole('dialog',{name:'确认恢复业务备份',exact:true})).toContainText('预检通过')
  await confirmDialog(page,'确认覆盖并恢复')
  await expect(page).toHaveURL(/\/admin\/login$/)
  await signInUi(page)
  expect((await page.request.get('/api/admin/me')).ok()).toBeTruthy()
})

test('invitation pagination and once-only timed links work without exposing saved credentials',async ({page,request}) => {
  await signInApi(request)
  const activity = await createActivity(request,25)
  await signInUi(page)
  await page.goto(`/admin/verify-codes?evaluationCodeId=${activity.activity.id}`)
  await expect(page.locator('.el-table__body-wrapper tbody tr')).toHaveCount(20)
  await expect(page.locator('.table-pagination')).toContainText('25')
  await page.locator('.table-pagination .btn-next').click()
  await expect(page.locator('.el-table__body-wrapper tbody tr')).toHaveCount(5)
  await page.getByRole('tab',{name:'时效链接进度'}).click()
  await page.getByRole('button',{name:'生成时效链接',exact:true}).click()
  const dialog = page.getByRole('dialog',{name:'保存本次时效链接',exact:true})
  await expect(dialog).toBeVisible()
  const link = await dialog.locator('textarea').inputValue()
  expect(link).toMatch(/\/t\/[A-Za-z0-9_-]{43}$/)
  await dialog.getByRole('button',{name:'已保存，关闭'}).click()
  await expect(dialog).not.toBeVisible()
  expect(await page.locator('#app').textContent()).not.toContain(link)
  const data = (await (await request.get(`/api/admin/timed-invites?evaluationCodeId=${activity.activity.id}`)).json()).data
  expect(data.items[0]).not.toHaveProperty('linkCode')
})

test('historical access grants provide only scoped reading and can be revoked',async ({page,request,playwright}) => {
  await signInApi(request)
  const activity = await createActivity(request)
  const username = `historian_${Date.now()}`
  const user = await request.post('/api/admin/users',{headers:csrf,data:{username,displayName:'历史复盘负责人',password,role:'team_leader',teamId:'team_pm',departmentId:'dep_product',status:'active',mustChangePassword:false}})
  expect(user.ok(),await user.text()).toBeTruthy()
  const outsider = await playwright.request.newContext({baseURL:'http://127.0.0.1:18181'})
  await outsider.post('/api/admin/login',{data:{username,password}})
  expect((await outsider.get(`/api/admin/results?evaluationCodeId=${activity.activity.id}`)).status()).toBe(404)
  await signInUi(page)
  await page.goto('/admin/evaluation-codes')
  const row = page.getByRole('row').filter({hasText:activity.activity.name})
  await row.getByRole('button',{name:'历史授权',exact:true}).click()
  const dialog = page.getByRole('dialog',{name:'历史查看授权',exact:true})
  await dialog.locator('.el-select').click()
  await page.getByRole('option').filter({hasText:username}).click()
  await dialog.getByPlaceholder('例如：组织调整后负责复盘该活动').fill('授权浏览器验证历史复盘')
  await dialog.getByRole('button',{name:'授予历史查看权限',exact:true}).click()
  await page.getByRole('dialog',{name:'验证身份',exact:true}).locator('input[type=password]').fill(password)
  await confirmDialog(page,'验证并继续')
  await expect(dialog.locator('.grant-item')).toContainText(username)
  expect((await outsider.get(`/api/admin/results?evaluationCodeId=${activity.activity.id}`)).status()).toBe(200)
  expect((await outsider.put(`/api/admin/evaluation-codes/${activity.activity.id}`,{headers:csrf,data:{name:'不应允许修改'}})).status()).toBe(404)
  await dialog.locator('.grant-item').getByRole('button',{name:'撤销',exact:true}).click()
  await page.getByRole('dialog',{name:'撤销历史授权',exact:true}).locator('input').fill('浏览器验证完成撤销授权')
  await confirmDialog(page,'继续')
  await page.getByRole('dialog',{name:'验证身份',exact:true}).locator('input[type=password]').fill(password)
  await confirmDialog(page,'验证并继续')
  await expect(dialog.locator('.grant-item')).toHaveCount(0)
  expect((await outsider.get(`/api/admin/results?evaluationCodeId=${activity.activity.id}`)).status()).toBe(404)
  await outsider.dispose()
})

test('employee pagination reaches later members and resets selection and filtered pages',async ({page,request}) => {
  await signInApi(request)
  const prefix = `分页验证${Date.now()}`
  for (let index = 0; index < 25; index++) {
    const created = await request.post('/api/admin/employees',{headers:csrf,data:{
      name:`${prefix}-${String(index).padStart(2,'0')}`,position:'浏览器分页验证',gender:'unknown',
      departmentId:'dep_rd',teamId:'team_rd',status:'active',tagIds:[]
    }})
    expect(created.ok(),await created.text()).toBeTruthy()
  }
  await signInUi(page)
  await page.goto('/admin/employees')
  const search = page.getByPlaceholder('姓名、岗位、团队、部门')
  await search.fill(prefix)
  await page.getByRole('button',{name:'查询',exact:true}).click()
  const rows = page.locator('.el-table__body-wrapper tbody tr')
  await expect(rows).toHaveCount(20)
  await expect(page.locator('.table-pagination')).toContainText('25')
  await page.locator('.el-table__header-wrapper .el-checkbox').click()
  await expect(page.locator('.batch-bar')).toContainText('本页已选择 20 项')
  await page.locator('.table-pagination .btn-next').click()
  await expect(rows).toHaveCount(5)
  await expect(rows).toContainText([`${prefix}-20`,`${prefix}-21`,`${prefix}-22`,`${prefix}-23`,`${prefix}-24`])
  await expect(page.locator('.batch-bar')).toHaveCount(0)
  await expect(page.locator('.el-table__body-wrapper .el-checkbox.is-checked')).toHaveCount(0)
  await search.fill(`${prefix}-24`)
  await page.getByRole('button',{name:'查询',exact:true}).click()
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toContainText(`${prefix}-24`)
  await expect(page.locator('.table-pagination .btn-prev')).toBeDisabled()
  await page.getByRole('button',{name:'重置',exact:true}).click()
  await expect(rows).toHaveCount(20)
  await expect(search).toHaveValue('')
})
