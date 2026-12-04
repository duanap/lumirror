import { test, expect, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'

const password = 'Browser-fixture-only-2026!'
const csrf = {'X-Lumirror-Request':'fetch'}
async function signIn(page:Page) {
  await page.goto('/admin/login')
  await page.getByPlaceholder('后台账号').fill('admin')
  await page.getByPlaceholder('登录密码').fill(password)
  await page.getByRole('button',{name:'登录后台'}).click()
  await expect(page).toHaveURL(/\/admin\/dashboard$/)
}

for (const [route,endpoint] of [
  ['/admin/dashboard','/api/admin/dashboard'], ['/admin/periods','/api/admin/periods'],
  ['/admin/trends','/api/admin/trends/options'], ['/admin/settings/score-rules','/api/admin/settings/score-rules'],
  ['/admin/settings','/api/admin/settings']
]) {
  test(`failed initial load can recover without an unhandled rejection: ${route}`,async ({page}) => {
    await signIn(page)
    const errors:string[] = []
    page.on('pageerror',(error)=>errors.push(error.message))
    const message = '合成服务暂时繁忙，请重试'
    await page.route((url)=>url.pathname===endpoint,(route)=>route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({success:false,code:'DATABASE_BUSY',message})}),{times:1})
    await page.goto(route)
    const alert = page.getByRole('alert').filter({hasText:message})
    await expect(alert).toBeVisible({timeout:2000})
    if (route==='/admin/settings/score-rules') await expect(page.locator('body')).not.toContainText('Infinity')
    const recovered = page.waitForResponse((response)=>new URL(response.url()).pathname===endpoint && response.ok())
    await alert.getByRole('button',{name:'重新加载',exact:true}).click()
    await recovered
    await expect(alert).not.toBeVisible()
    expect(errors).toEqual([])
  })
}

test('an expired public session clears the token and returns to the entry page',async ({page}) => {
  await page.goto('/')
  await page.evaluate(()=>sessionStorage.setItem('public_token','expired-synthetic-session.invalid-signature'))
  await page.goto('/evaluate')
  await expect(page).toHaveURL(/\/$/)
  expect(await page.evaluate(()=>sessionStorage.getItem('public_token'))).toBeNull()
  await expect(page.locator('.score-row')).toHaveCount(0)
})

test('a disabled invitation gives a clear entry error without issuing a public session',async ({page,request}) => {
  expect((await request.post('/api/admin/login',{data:{username:'admin',password}})).ok()).toBeTruthy()
  const created = await request.post('/api/admin/evaluation-activities/create-flow',{headers:csrf,data:{
    name:`入口失败验证 ${Date.now()}`,teamId:'team_rd',participantMode:'quantity',participantCount:1,
    targetType:'employee',employeeTargetScope:'custom',targetEmployeeIds:['emp_005'],excludeSelf:false,
    periodMode:'existing',periodId:'period_demo',minSampleSize:3,
    startTime:new Date(Date.now()-1000).toISOString(),endTime:new Date(Date.now()+600000).toISOString()
  }})
  expect(created.ok(),await created.text()).toBeTruthy()
  const fixture = (await created.json()).data
  expect((await request.post(`/api/admin/verify-codes/${fixture.verifyCodes[0].id}/lock`,{headers:csrf})).ok()).toBeTruthy()
  await page.goto(`/i/${fixture.activity.linkCode}`)
  await page.getByPlaceholder('请输入 6 位数字').fill(fixture.verifyCodes[0].code)
  await page.getByRole('button',{name:'开始评价',exact:true}).click()
  await expect(page.getByText('邀请码已停用',{exact:true})).toBeVisible()
  await expect(page).toHaveURL(new RegExp(`/i/${fixture.activity.linkCode}$`))
  expect(await page.evaluate(()=>sessionStorage.getItem('public_token'))).toBeNull()
  await expect(page.getByRole('button',{name:'开始评价',exact:true})).toBeEnabled()
})

test('published spreadsheet download contains only the fixed projection and escapes target text',async ({page}) => {
  await signIn(page)
  const memberResponse = await page.request.post('/api/admin/employees',{headers:csrf,data:{name:'<b>导出探针</b>',gender:'unknown',position:'导出验证',teamId:'team_rd',departmentId:'dep_rd',status:'active',tagIds:[]}})
  expect(memberResponse.ok(),await memberResponse.text()).toBeTruthy()
  const member = (await memberResponse.json()).data
  const created = await page.request.post('/api/admin/evaluation-activities/create-flow',{headers:csrf,data:{
    name:`已发布导出验证 ${Date.now()}`,teamId:'team_rd',participantMode:'quantity',participantCount:3,
    targetType:'employee',employeeTargetScope:'custom',targetEmployeeIds:[member.id],excludeSelf:false,
    periodMode:'existing',periodId:'period_demo',minSampleSize:3,
    startTime:new Date(Date.now()-1000).toISOString(),endTime:new Date(Date.now()+600000).toISOString()
  }})
  expect(created.ok(),await created.text()).toBeTruthy()
  const fixture = (await created.json()).data
  for (const verify of fixture.verifyCodes) {
    const entry = await page.request.post('/api/public/verify-entry',{data:{evaluationCode:fixture.activity.linkCode,verifyCode:verify.code}})
    expect(entry.ok(),await entry.text()).toBeTruthy()
    const headers = {Authorization:`Bearer ${(await entry.json()).token}`}
    const current = await page.request.get('/api/public/current-task',{headers})
    expect(current.ok(),await current.text()).toBeTruthy()
    const task = (await current.json()).data
    const scores = Object.fromEntries(task.rules.filter((rule:{enabled:boolean})=>rule.enabled).map((rule:{id:string})=>[rule.id,81]))
    const submitted = await page.request.post('/api/public/submit-score',{headers,data:{taskId:task.id,ruleSignature:task.ruleSignature,scores}})
    expect(submitted.ok(),await submitted.text()).toBeTruthy()
  }
  expect((await page.request.post(`/api/admin/evaluation-codes/${fixture.activity.id}/terminate`,{headers:csrf,data:{reason:'浏览器导出验证结束活动'}})).ok()).toBeTruthy()
  expect((await page.request.post(`/api/admin/evaluation-codes/${fixture.activity.id}/publish`,{headers:csrf})).ok()).toBeTruthy()
  await page.goto(`/admin/results?evaluationCodeId=${fixture.activity.id}`)
  await expect(page.getByText('已发布固定结果',{exact:true})).toBeVisible()
  const downloading = page.waitForEvent('download')
  await page.getByRole('button',{name:'导出已发布结果',exact:true}).click()
  const downloaded = await downloading
  expect(downloaded.suggestedFilename()).toMatch(/-已发布结果\.xls$/)
  const file = await downloaded.path()
  expect(file).toBeTruthy()
  const contents = await readFile(file!,'utf8')
  expect(contents).toContain('&lt;b&gt;导出探针&lt;/b&gt;')
  expect(contents).not.toContain('<b>导出探针</b>')
  expect(contents).toContain('<td>81</td>')
  for (const key of ['taskId','verifyCodeId','evaluatorHash','anonymousToken','passwordHash']) expect(contents).not.toContain(key)
})

test('a failed rule save keeps the draft and exposes a bounded submitting state',async ({page}) => {
  await signIn(page)
  await page.goto('/admin/settings/score-rules')
  const save = page.getByRole('button',{name:'保存并应用',exact:true})
  await expect(save).toBeEnabled()
  const name = page.locator('.rules .el-table__body tbody tr').first().locator('input').first()
  await name.fill('保留的规则草稿')
  const errors:string[] = []
  page.on('pageerror',(error)=>errors.push(error.message))
  let release!:()=>void
  let started!:()=>void
  const pending = new Promise<void>((resolve)=>{release=resolve})
  const requested = new Promise<void>((resolve)=>{started=resolve})
  await page.route('**/api/admin/settings/score-rules',async (route)=>{
    if (route.request().method()!=='PUT') return route.continue()
    started()
    await pending
    await route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({success:false,code:'DATABASE_BUSY',message:'合成规则保存失败，请重试'})})
  })
  try {
    await save.click()
    await requested
    await expect(save).toBeDisabled({timeout:2000})
  } finally { release() }
  await expect(page.getByText('合成规则保存失败，请重试',{exact:true})).toBeVisible()
  await expect(save).toBeEnabled()
  await expect(name).toHaveValue('保留的规则草稿')
  expect(errors).toEqual([])
})
