<template>
  <section class="daily-panel">
    <header>
      <strong>{{ trans.dailyTraffic }}</strong>
      <small>{{ data?.zone }}</small>
      <div class="controls">
        <input :aria-label="trans.month" type="month" :value="data?.month" :max="data?.today.slice(0,7)"
          :disabled="busy" @change="load($event.target.value)">
        <button type="button" :disabled="busy" @click="load(data?.month)">{{ trans.refresh }}</button>
      </div>
    </header>
    <p v-if="busy">{{ trans.loading }}</p>
    <p v-else-if="failed" role="alert">{{ trans.dailyError }}</p>
    <template v-else-if="data">
      <div class="daily-summary">
        <span>{{ focus?.day }}</span>
        <span class="rx">↓ RX {{ display(focus?.rx) }}</span>
        <span class="tx">↑ TX {{ display(focus?.tx) }}</span>
        <strong>Σ {{ display(focus?.total) }}</strong>
        <span>{{ status(focus) }}</span>
      </div>
      <div class="plot-scroll">
        <div class="bars" :aria-label="trans.dailyTraffic">
          <button v-for="(item, i) in series" :key="item.day" type="button"
            :class="{ active: focus?.day === item.day, partial: item.partial }"
            :aria-label="item.day + ': ' + display(item.total) + ' ' + status(item)"
            @pointerenter="selected = item.day" @focus="selected = item.day" @click="selected = item.day">
            <span class="stack">
              <span v-if="item.total == null">·</span>
              <span v-else-if="item.total === 0">0</span>
              <i class="up" :style="{height: item.txHeight + '%'}"></i>
              <i class="down" :style="{height: item.rxHeight + '%'}"></i>
            </span>
            <small>{{ series.length < 19 || i % 2 === 0 ? i + 1 : ' ' }}</small>
          </button>
        </div>
      </div>
      <p class="note">{{ trans.dailyNote }}</p>
      <details>
        <summary>{{ trans.dailyTable }}</summary>
        <div class="table-scroll">
          <table>
            <thead><tr><th>{{ trans.d1UsageDate }}</th><th>↓ RX</th><th>↑ TX</th><th>Σ {{ trans.totalTraffic }}</th><th>{{ trans.status }}</th></tr></thead>
            <tbody>
              <tr v-for="row in reversed" :key="row.day" :class="{ active: focus?.day === row.day }"
                @pointerenter="selected = row.day" @click="selected = row.day">
                <td :title="row.day">{{ row.day.slice(5) }}</td><td>{{ display(row.rx) }}</td><td>{{ display(row.tx) }}</td>
                <td>{{ display(row.total) }}</td><td>{{ status(row) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </details>
    </template>
  </section>
</template>

<script setup>
import { computed, ref, watch } from 'vue'
import { fetchDailyTraffic, formatBytes } from '../utils/api'
import { useTranslation } from '../utils/i18n'
import { dailySeries } from '../utils/monitorViews'

const props = defineProps({ id: String, apiIndex: Number })
const trans = useTranslation()
const busy = ref(false)
const failed = ref(false)
const data = ref(null)
const selected = ref('')
const series = computed(() => data.value ? dailySeries(data.value) : [])
const reversed = computed(() => series.value.slice().reverse())
const focus = computed(() => series.value.find(item => item.day === selected.value) || reversed.value[0])
const display = value => value == null ? '—' : formatBytes(value)
const status = row => {
  if (row?.total == null) return trans.value.noSamples
  const flags = []
  if (row.day === data.value.today) flags.push(trans.value.dailyToday)
  if (row.partial) flags.push(trans.value.dailyPartial)
  return flags.join(' · ') || '✓'
}

let request = 0
async function load(month) {
  const token = ++request
  busy.value = true
  failed.value = false
  try {
    const result = await fetchDailyTraffic(props.id, month, props.apiIndex)
    if (token !== request) return
    data.value = result
    selected.value = ''
  } catch {
    if (token === request) failed.value = true
  } finally {
    if (token === request) busy.value = false
  }
}

watch(() => [props.id, props.apiIndex], () => {
  data.value = null
  load()
}, { immediate: true })
</script>

<style scoped>
.daily-panel {
  margin: 1rem 0; padding: 1rem; background: var(--bg-card);
  border: 1px solid var(--border-color); border-radius: 12px;
  font-variant-numeric: tabular-nums; font-size: .85rem;
}
header, .daily-summary, .controls { display: flex; flex-wrap: wrap; align-items: center; gap: .7rem; }
.controls { margin-left: auto; }
.controls > * { font: inherit; background: var(--bg-secondary); border: 1px solid var(--border-color); border-radius: 6px; padding: .4rem; color: inherit; }
button, summary { cursor: pointer; }
.daily-summary { margin: .8rem 0; min-height: 1.5em; }
.rx { color: var(--accent-green); }
.tx { color: var(--accent-blue); }
.plot-scroll, .table-scroll { overflow: auto; }
.bars { display: flex; height: 155px; gap: 2px; min-width: 270px; }
.bars button { flex: 1; min-width: 0; max-width: 80px; display:flex; flex-direction:column; align-items:center; background: none; border: none; color: inherit; padding: 0; }
.bars small { font-size: 10px; line-height: 18px; height: 18px; }
.bars button.active, tr.active { background: var(--bg-hover); color: var(--accent-green); }
.stack { width: 78%; max-width: 48px; height: 135px; display: flex; flex-direction: column; justify-content: flex-end; border-bottom: 1px solid var(--border-color); }
.up { background: var(--accent-blue); }
.down { background: var(--accent-green); }
.partial i { opacity: .62; }
.note, header small { color: var(--text-muted); font-size: .76rem; }
.note { margin: .5rem 0; }
.table-scroll { max-height: 340px; }
table { border-collapse: collapse; width: 100%; white-space: nowrap; }
th,td { text-align: right; padding: .5rem; border-bottom: 1px solid var(--border-color); }
th:first-child,td:first-child { text-align: left; }
th { position: sticky; top: 0; background: var(--bg-primary); }
@media (max-width: 540px) {
  .daily-panel { padding: .7rem; }
  .table-scroll { font-size: .74rem; }
  th, td { padding: .45rem .22rem; }
  td:last-child { max-width: 6em; white-space: normal; }
}
</style>
