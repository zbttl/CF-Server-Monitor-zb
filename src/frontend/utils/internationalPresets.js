// City-specific provider hosts, rather than globally steered website names.
// TCP/443 reached from Sydney and Frankfurt; see INTERNATIONAL-PROBES.md.
export const INTERNATIONAL_PRESETS = Object.freeze([
  { id: 'tokyo', label: 'Tokyo · Vultr', labelZh: '日本东京 · Vultr', address: 'nrt1.vultrobjects.com:443' },
  { id: 'singapore', label: 'Singapore · Vultr', labelZh: '新加坡 · Vultr', address: 'sgp1.vultrobjects.com:443' },
  { id: 'los-angeles', label: 'Los Angeles · Vultr', labelZh: '美国洛杉矶 · Vultr', address: 'lax1.vultrobjects.com:443' },
  { id: 'falkenstein', label: 'Falkenstein, DE · Hetzner', labelZh: '德国法尔肯施泰因 · Hetzner', address: 'fsn1-speed.hetzner.com:443' },
  { id: 'sydney', label: 'Sydney · Vultr', labelZh: '澳洲悉尼 · Vultr', address: 'syd1.vultrobjects.com:443' }
].map(Object.freeze))

export const resolveInternationalPreset = id => INTERNATIONAL_PRESETS.find(preset => preset.id === id) ?? null
