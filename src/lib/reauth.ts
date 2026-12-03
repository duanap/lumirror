import { ElMessageBox } from 'element-plus'
import { api } from './api'

/** The password is used only for this request; the server records a short-lived session-bound authorization. */
export async function reauthenticate(action: string) {
  const result = await ElMessageBox.prompt(`请输入当前登录密码以${action}。`, '验证身份', {
    inputType:'password',
    inputPlaceholder:'当前登录密码',
    inputValidator:(value: string) => Boolean(value) || '请输入当前登录密码',
    confirmButtonText:'验证并继续',
    cancelButtonText:'取消',
    closeOnClickModal:false
  })
  await api.post('/admin/reauth', { password:result.value })
}
