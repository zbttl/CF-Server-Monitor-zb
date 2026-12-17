<template>
  <section class="settings-section archive-section" aria-labelledby="onedrive-archive-title">
    <div id="onedrive-archive-title" class="section-title"><span>▸</span> {{ copy.title }}</div>
    <p class="text-muted text-sm">{{ copy.about }}</p>
    <p v-if="notice" role="status">{{ notice }}</p>
    <p v-if="state && !state.configured">{{ copy.unconfigured }}</p>
    <p v-else-if="state" role="status">
      {{ state.connected ? copy.connected : copy.notConnected }} · {{ state.enabled ? copy.on : copy.off }}
    </p>
    <p v-if="state?.lastDay" class="text-sm">{{ copy.last }}：{{ state.lastDay }} ({{ state.lastZone }}) · {{ describe(state.lastResult) }}</p>
    <p v-if="state?.lastError" class="text-sm" role="alert">{{ copy.lastError }}：{{ describe(state.lastError) }}</p>
    <details v-if="state?.configured && !device" class="archive-advanced">
      <summary>{{ copy.advanced }}</summary>
      <label for="archive-client-id">{{ copy.clientId }}</label>
      <input id="archive-client-id" v-model.trim="customClient" class="form-input" type="text" maxlength="36"
        placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" :disabled="busy">
      <p class="text-muted text-sm">{{ copy.clientHint }}</p>
    </details>
    <div v-if="device" class="archive-device">
      <p>{{ copy.deviceHint }}</p>
      <p><strong>{{ device.userCode }}</strong></p>
      <a class="btn" href="https://www.microsoft.com/link" target="_blank" rel="noopener noreferrer">{{ copy.microsoft }}</a>
      <button class="btn" type="button" @click="act('cancel')">{{ copy.cancel }}</button>
    </div>
    <div v-if="state?.configured && !device" class="archive-actions">
      <button class="btn" type="button" :disabled="busy" @click="act('connect')">{{ state.connected ? copy.reconnect : copy.connect }}</button>
      <template v-if="state.connected">
        <button class="btn" type="button" :disabled="busy" @click="act(state.enabled ? 'pause' : 'enable')">{{ state.enabled ? copy.pause : copy.enable }}</button>
        <button class="btn" type="button" :disabled="busy" @click="act('run')">{{ copy.run }}</button>
        <button v-if="!confirmDisconnect" class="btn" type="button" :disabled="busy" @click="confirmDisconnect = true">{{ copy.disconnect }}</button>
        <template v-else>
          <button class="btn" type="button" :disabled="busy" @click="act('disconnect')">{{ copy.confirmDisconnect }}</button>
          <button class="btn" type="button" :disabled="busy" @click="confirmDisconnect = false">{{ copy.cancel }}</button>
        </template>
      </template>
    </div>
    <button v-if="!state && !busy" class="btn" type="button" @click="act('status')">{{ copy.retry }}</button>
  </section>
</template>

<script setup>
import { computed, onMounted, onBeforeUnmount, ref } from 'vue'
import { adminApi } from '../../../utils/api.js'
import { currentLang } from '../../../utils/i18n.js'

const props = defineProps({ apiIndex: { type: Number, required: true } })
const device = ref(null)
const customClient = ref('')
let timer
let generation = 0
let disposed = false
let starting = false
const busy = ref(false)
const confirmDisconnect = ref(false)
const state = ref(null)
const code = ref('')
const zh = computed(() => currentLang.value.startsWith('zh'))
const copy = computed(() => zh.value ? {
  title: 'OneDrive 每日流量归档',
  about: '只将前一天各节点的收发流量和数据完整性导出为 CSV，写入探针自己的应用文件夹。默认关闭，不覆盖同名文件。',
  unconfigured: '探针没有可用的安全加密密钥。请核对后台 JWT 密钥，或在 Worker 设置 ONEDRIVE_TOKEN_KEY。', connected: '已连接', notConnected: '未连接', on: '自动导出开启',
  off: '自动导出关闭', last: '最近归档', lastError: '最近失败', connect: '连接 OneDrive', reconnect: '重新连接 OneDrive',
  pause: '暂停自动导出', enable: '开启自动导出', run: '立即归档昨日', disconnect: '断开连接', confirmDisconnect: '确认断开（保留文件）',
  cancel: '取消', retry: '重试', succeeded: '授权完成，自动导出仍关闭。',
  advanced: '高级：使用自己的应用', clientId: 'Microsoft 应用客户端 ID',
  clientHint: '留空用默认应用。自己的应用需支持个人 Microsoft 帐户、公用客户端流和 AppFolder 委派权限。无需客户端密码。',
  deviceHint: '只在微软官方登录页输入你刚刚在本后台生成的代码。不要分享代码，也不要输入别人发来的代码。',
  microsoft: '打开微软官方验证页'
} : {
  title: 'OneDrive daily traffic archive',
  about: 'Archive only the previous day\'s server traffic totals and coverage to this app\'s folder. Off by default; existing files are not replaced.',
  unconfigured: 'No suitable encryption key. Check the monitor JWT secret or set the Worker secret ONEDRIVE_TOKEN_KEY.', connected: 'Connected', notConnected: 'Not connected',
  on: 'Automatic export on', off: 'Automatic export off', last: 'Latest archive', lastError: 'Latest failure', connect: 'Connect OneDrive',
  reconnect: 'Reconnect OneDrive', pause: 'Pause automatic export', enable: 'Enable automatic export', run: 'Archive yesterday now',
  disconnect: 'Disconnect', confirmDisconnect: 'Confirm disconnect (keep files)', cancel: 'Cancel', retry: 'Retry',
  succeeded: 'Connection complete. Automatic export remains off.',
  advanced: 'Advanced: use your own app', clientId: 'Microsoft application (client) ID',
  clientHint: 'Leave blank to use the default app. A custom app needs personal accounts, public client flows, and delegated AppFolder permission. No client secret.',
  deviceHint: 'Only enter the code you just generated here on the official Microsoft page. Do not share it or use a code sent to you by someone else.',
  microsoft: 'Open Microsoft verification'
})
const details = {
  uploaded: ['已上传', 'Uploaded'], already_exists: ['同名文件已存在，未覆盖', 'Existing file kept'], busy: ['归档正在进行', 'Export already in progress'],
  day_closing: ['请在当地时间 00:20 后重试', 'Retry after 00:20 local time'], not_connected: ['请先连接 OneDrive', 'Connect OneDrive first'],
  authorization_declined: ['Microsoft 授权已取消', 'Microsoft consent declined'],
  expired_token: ['验证码已过期，请重新连接', 'Code expired; reconnect'],
  invalid_client_id: ['客户端 ID 格式不正确', 'Invalid Microsoft client ID'],
  device_start_failed: ['无法生成验证码，请检查应用的公用客户端设置', 'Could not start authorization; check the public client setting'],
  device_rate_limit: ['请稍后再生成验证码', 'Wait briefly before requesting a new code'],
  device_cancelled: ['授权已取消', 'Authorization cancelled'],
  no_pending_device: ['验证码已失效，请重新连接', 'Code no longer active; reconnect'],
  configured: ['已配置', 'Configured'], sign_in_required: ['请重新登录探针后再连接', 'Sign back in to the monitor and reconnect'],
  reconnect_required: ['Microsoft 授权失效，请重新连接', 'Microsoft authorization expired; reconnect'],
  credential_unavailable: ['加密凭据不可用，请重新连接', 'Encrypted credential unavailable; reconnect'],
  folder_permission: ['应用文件夹权限不足，请检查授权', 'Check OneDrive app folder permission'],
  no_servers: ['没有可归档的服务器', 'No servers to archive'],
  folder_failed: ['无法读取 OneDrive 应用文件夹', 'Could not access the OneDrive app folder'],
  network_error: ['连接 OneDrive 超时或网络不可用', 'OneDrive connection timed out or is unavailable'],
  token_failed: ['Microsoft 未颁发所需凭据，请检查应用设置', 'Microsoft did not issue the required credential; check the app configuration'],
  upload_failed: ['OneDrive 上传失败，未覆盖文件', 'OneDrive upload failed; no replacement was performed'],
  archive_failed: ['操作未完成，请重试', 'Could not complete the operation; retry']
}
function describe(value) {
  const pair = details[value] || details.archive_failed
  return pair[zh.value ? 0 : 1]
}
const notice = computed(() => code.value === 'connected' ? copy.value.succeeded : (code.value ? describe(code.value) : ''))
function clearDevice() {
  generation++
  clearTimeout(timer)
  device.value = null
}
const knownError = response => [response.data?.error, response.error]
  .find(value => typeof value === 'string' && Object.hasOwn(details, value)) || 'archive_failed'
function localExpiry() {
  clearDevice()
  code.value = 'expired_token'
  void adminApi({ action: 'onedrive_cancel' }, props.apiIndex)
}
function waitForPoll(seconds, currentGeneration) {
  if (disposed || currentGeneration !== generation || !device.value) return
  const remaining = device.value.until - Date.now()
  if (remaining <= 0) { localExpiry(); return }
  timer = setTimeout(async () => {
    if (Date.now() >= device.value.until) { localExpiry(); return }
    try {
      const result = await adminApi({ action: 'onedrive_poll' }, props.apiIndex)
      if (disposed || currentGeneration !== generation) return
      if (result.error || !result.data) {
        clearDevice()
        code.value = knownError(result)
      } else if (result.data.result === 'connected') {
        clearDevice()
        code.value = 'connected'
        await act('status')
      } else {
        waitForPoll(Math.max(5, Number(result.data.pollAfter) || 5), currentGeneration)
      }
    } catch (_) {
      if (!disposed && currentGeneration === generation) { clearDevice(); code.value = 'archive_failed' }
    }
  }, Math.min(remaining, seconds * 1000))
}
async function act(action) {
  const currentGeneration = generation
  busy.value = true
  if (action !== 'status') code.value = ''
  if (action === 'cancel') clearDevice()
  try {
    const data = { action: 'onedrive_' + action }
    if (action === 'connect') {
      starting = true
      if (customClient.value) data.client_id = customClient.value
    }
    const response = await adminApi(data, props.apiIndex)
    if (disposed) return
    if (response.error || !response.data) {
      code.value = knownError(response)
      if (action !== 'status') {
        const current = await adminApi({ action: 'onedrive_status' }, props.apiIndex)
        if (!current.error && current.data) state.value = current.data
      }
    } else if (action === 'connect') {
      if (currentGeneration !== generation) return
      const { userCode, expiresIn, pollAfter } = response.data
      if (!/^[A-Z0-9-]{4,16}$/.test(userCode || '') || !Number.isFinite(expiresIn) || expiresIn <= 0 ||
          response.data.verificationUrl !== 'https://www.microsoft.com/link') throw new Error('Unexpected verification response')
      device.value = { userCode, until: Date.now() + expiresIn * 1000 }
      waitForPoll(Math.max(5, Number(pollAfter) || 5), generation)
    } else {
      state.value = response.data
      if (action === 'status') customClient.value = response.data.clientId || ''
      if (response.data.result) code.value = response.data.result
    }
  } catch (_) { code.value = 'archive_failed' }
  finally { if (action === 'connect') starting = false; busy.value = false; confirmDisconnect.value = false }
}
onMounted(() => act('status'))
onBeforeUnmount(() => {
  disposed = true
  if (device.value || starting) void adminApi({ action: 'onedrive_cancel' }, props.apiIndex)
  clearDevice()
})
</script>

<style scoped>
.archive-advanced, .archive-device { margin-bottom: .75rem; }
.archive-advanced input { margin: .5rem 0; }
.archive-device strong { letter-spacing: .08em; }
.archive-device .btn { margin-inline-end: .5rem; }
.archive-actions { display: flex; flex-wrap: wrap; gap: .6rem; }
.archive-section p { margin: 0 0 .6rem; }
</style>
