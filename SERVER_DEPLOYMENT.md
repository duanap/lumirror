# Direct server deployment — v1.6.0 / Schema 5

本文件是仓库升级方案，不是生产部署记录。发布由项目所有者执行；本次代码修复没有连接生产服务器、修改生产数据、轮换真实密钥或切换线上版本。

## 运行布局

保持 Nginx → PM2 单实例 fork → 原生 Node API → SQLite。Node 最低为 22.16，建议使用受支持的 Node 22 LTS 小版本。禁止 PM2 cluster；不恢复全局请求队列。

| 项目 | 示例路径 |
| --- | --- |
| 不可变发布目录 | `/www/wwwroot/duanap/apps/lumirror/releases/<validated-sha>/` |
| 当前代码软链接 | `/www/wwwroot/duanap/apps/lumirror/current` |
| 持久数据库 | `/www/wwwroot/duanap/apps/lumirror/shared/data/lumirror.sqlite` |
| 加密备份 | `/www/wwwroot/duanap/apps/lumirror/shared/backups/` |
| 真实环境配置 | `/www/wwwroot/duanap/apps/lumirror/shared/lumirror.env` |

发布目录中的 `shared/` 是评分源码，父目录中的 `shared/` 是持久运行数据，二者含义不同。数据库和备份目录必须位于代码发布目录之外，且分别设置；目录 0700，数据库、环境文件和备份 0600。

## 配置预检

复制 `.env.example` 的结构，填写实际值。生产启动会拒绝占位或过短密钥、复用密钥、非 HTTPS Origin、关闭 Secure Cookie、演示数据、相对目录和位于当前发布目录内的数据路径。

需要三个不同的随机密钥：`ADMIN_TOKEN_SECRET`、`PUBLIC_TOKEN_SECRET`、`INVITATION_HASH_SECRET`。可分别使用 `openssl rand -hex 32` 生成。**邀请码密钥必须单独备份并保持稳定**；数据库记录密钥指纹，错配时拒绝启动。不要把密钥随完整数据库备份放在同一个可公开访问的位置。

`BACKUP_PASSPHRASE` 是独立的至少 12 字符备份口令，用于自动备份、恢复前备份和离线 CLI。网页下载的业务备份由操作者单独选择口令。丢失相应口令就无法解密备份。

`INITIAL_ADMIN_PASSWORD` 只在完全空库第一次启动时需要，至少 12 字符。第一次登录修改密码后，从配置中移除。生产不提供默认密码，也拒绝 `BOOTSTRAP_DEMO_DATA=true`。

Cookie 必须 Secure；`ALLOWED_ORIGINS` 为 HTTPS Origin，不带路径。反向代理保持 `TRUST_PROXY=loopback`；普通评价时长以后台设置为准，环境中的 `PUBLIC_SESSION_SECONDS` 仅作设置不存在时的后备值。

## 发布前必须通过

部署精确提交的 CI `validate` 和 `browser` 两个作业。等价本地命令见 README；必须包含安全/隐私/备份/迁移回归、生产服务 smoke、并发、快照门禁、构建、文档及 Playwright。

同时在脱离生产的副本上验证 Schema 4 → 5、完整性、加密备份解密与恢复。不要用旧提交 CI 成功证明新提交可部署。合成数据验证不替代真实服务器上的路径、磁盘空间、Nginx TLS 和数据规模检查。

## Schema 4 → 5：显式迁移

该版本新增会话、发布快照、历史授权、批量结果和维护运行表；隐私策略、组织基线、规则版本和邀请码访问状态放在现有实体的 JSON 元数据中。没有更换数据库或部署模型。

迁移不会修改已提交评分数值、已有账号密码或删除评分。历史活动默认未发布；迁移采集的组织基线标注历史不确定性，不伪造迁移前的组织沿革。旧 8 位时效链接全部撤销，需要重新发放；普通 6 位邀请码的旧 SHA 摘要会转换为 HMAC 包裹摘要，原始码仍可使用。旧无服务端记录的管理员与公开令牌失效。

操作顺序：

1. 记录旧代码精确 SHA、`current` 指向、配置副本以及数据库实体数量。准备已验证的新发布目录，暂不切换流量。
2. 通知维护窗口，停止发放邀请，等待正在进行的限时评价结束；暂停写入并 `pm2 stop lumirror`。确认没有其他进程或定时任务写库。
3. 配置并离线备份三个应用密钥及备份口令。确保备份磁盘空间充足。
4. 从新代码目录运行迁移。CLI 首先通过 SQLite online backup API 生成一致性副本，执行完整性和外键检查，再加密保存，随后才升级数据库：

```bash
CONFIRM_MAINTENANCE=STOPPED_WRITES node --env-file=/www/wwwroot/duanap/apps/lumirror/shared/lumirror.env scripts/database-maintenance.mjs migrate
```

5. 记录输出的 `recoveryBackup` 路径，再验证该加密备份可解密：

```bash
node --env-file=/www/wwwroot/duanap/apps/lumirror/shared/lumirror.env scripts/database-maintenance.mjs verify /absolute/path/to/before-schema5.backup.json
```

6. 对照迁移前后的用户、活动、任务、评分数量；执行 `PRAGMA integrity_check` 和 `PRAGMA foreign_key_check`。检查历史结果仍未发布、旧时效链接被撤销、账号需要重新登录。
7. 切换 `current` 到已验证的新 SHA，按既有 PM2 ecosystem 启动单 fork。

生产 HTTP 进程会拒绝自动打开需要升级的 Schema 4；必须经过上述显式迁移。Schema 5 数据库也会被旧应用的版本检查拒绝，不能仅回退代码而继续使用它。

## 备份、业务导入与系统灾备

| 方式 | 内容与用途 | 上限 / 注意事项 |
| --- | --- | --- |
| 统计 JSON | 已发布且满足门槛的聚合结果，不能恢复 | 没有身份—任务—评分映射 |
| 网页加密业务备份 | 业务数据、历史发布快照及敏感关联 | 原文 ≤36 MiB；AES-256-GCM + scrypt；恢复保留当前后台账号 |
| 专用网页上传 | 解密、严格校验、10 分钟预检凭据 | 请求 ≤50 MiB，普通 API 仍 ≤2 MiB；全局至多 5 个已上传/处理中备份，每人至多 2 个 |
| SQLite 加密灾备 CLI | 全部数据库表 | 当前 ≤512 MiB；环境配置、应用密钥和口令须另外备份 |

网页恢复要求近期密码复核及与预检一致的文件哈希、数据库修订号。真正替换前再次生成一致性加密恢复副本，短时间暂停写请求，事务内校验、替换和升级凭证；失败回滚。恢复后所有会话失效，未完成的时效链接撤销，用户重新登录、管理员重新发放时效链接。统计报告不能当作恢复备份。

超过网页上限的数据库使用：

```bash
node --env-file=/www/wwwroot/duanap/apps/lumirror/shared/lumirror.env scripts/database-maintenance.mjs backup
node --env-file=/www/wwwroot/duanap/apps/lumirror/shared/lumirror.env scripts/database-maintenance.mjs verify /absolute/path/to/backup.json
```

备份 API 可以读取 WAL 中的已提交数据；不要直接复制正在运行中的单个 `lumirror.sqlite` 文件并认为备份完整。

离线恢复前停掉应用及所有写入者，然后执行：

```bash
CONFIRM_MAINTENANCE=STOPPED_WRITES node --env-file=/www/wwwroot/duanap/apps/lumirror/shared/lumirror.env scripts/database-maintenance.mjs restore /absolute/path/to/backup.json
```

CLI 解密至同目录临时文件、验证完整性、拒绝未来 Schema、撤销恢复的会话和活跃时效邀请，为当前数据库再生成恢复前备份，确认 WAL 可以 checkpoint 后才原子替换。它不会自动选择备份，也不会自动回退业务数据。最后验证数据数量与对应代码 Schema，再启动服务。

## 自动维护

单 Node 进程内的维护调度器每分钟检查到期任务；不阻塞普通请求队列。按小时处理过期会话、时效邀请、临时上传和日志；配置独立备份口令后每日生成并验证加密备份，按 `BACKUP_RETENTION_DAYS` 清理自动日备份；每周执行数据库完整性检查。

撤销但未过期的公开会话记录继续保留，避免确定性领取凭据复活旧令牌。评分和历史活动不会自动清理；恢复前备份也不会随普通日备份轮换删除。查看 `GET /api/admin/maintenance/status` 的运行记录，配置缺失或磁盘失败须人工处理。优雅退出等待正在执行的维护任务，在 10 秒总关闭期限后才强制结束。

## Nginx 与发布后检查

`deploy/nginx-lumirror.conf` 是示例，需放入 Nginx 的 `http` 上下文。原始 `$request_uri` 的条件日志在 SPA 内部跳转后仍阻止 `/i/` 和 `/t/` 凭证进入 access log。只有 `/api/admin/import/upload` 的请求体上限为 50 MiB；其他 API 保持 2 MiB，保留安全响应头、同源 CSP 和 TLS。

修改实际 Nginx 配置后先 `nginx -t`，成功才 reload。开发环境的静态配置断言不能代替服务器上的 Nginx 校验。

启动后检查：

```bash
curl --fail http://127.0.0.1:3020/api/health
curl --fail https://lumirror.duanap.cn/api/health
```

预期 `ready:true`、`version:1.6.0`、`storageType:sqlite-relational`、`schemaVersion:5`。再检查真实 HTTPS 登录、退出后 Cookie 不可重放、未发布结果隐藏、专用上传大小限制、一次性测试邀请及原始邀请路径不进入日志。

## 回退

**新版本尚未接收新写入时**：保持停机，使用迁移前加密备份恢复 Schema 4，同时恢复匹配的旧代码 SHA、配置和旧密钥，验证后启动。不能拿 Schema 5 配合旧应用运行。

**新版本已接收写入时**：先停写并对当前 Schema 5 再备份，评估差异并优先向前修复。直接恢复旧备份会丢失新评分，必须由所有者明确决定数据取舍，不能作为自动回退动作。

此次仓库修改没有创建自动部署流程，也未修改主分支保护策略；建议的可审阅配置见 `docs/architecture/v1.6-remediation-checklist.md`。
