// Preserve missing days as gaps. A zero-height measured bar is not a missing one.
export function dailySeries({ month, today, rows }) {
  if (!month || !today) return []
  const [year, m] = month.split('-').map(Number)
  const count = new Date(Date.UTC(year, m, 0)).getUTCDate()
  const peak = Math.max(1, ...rows.map(row => row.total ?? 0))
  const byDay = new Map(rows.map(row => [row.day, row]))
  return Array.from({ length: count }, (_, i) => {
    const day = month + '-' + String(i + 1).padStart(2, '0')
    const row = byDay.get(day) || { day, total: null, rx: null, tx: null }
    return { ...row, rxHeight: (row.rx || 0) * 100 / peak, txHeight: (row.tx || 0) * 100 / peak }
  }).filter(row => row.day <= today)
}

export function splitProbeRows(rows, since, count) {
  const overseas = row => Object.hasOwn(since || {}, row.key)
  return {
    local: rows.filter(row => !overseas(row)).slice(0, count),
    international: count > 0 ? rows.filter(overseas) : []
  }
}

export function filterOldSlots(rows, since) {
  const changed = Object.entries(since || {})
  if (!changed.length) return rows
  return rows.map(row => {
    let result = row
    for (const [key, start] of changed) {
      if (Number(row.timestamp) >= start) continue
      if (result === row) result = { ...row }
      delete result['ping_' + key]
      delete result['loss_' + key]
    }
    return result
  })
}
