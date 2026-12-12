// Formatting helpers shared by the report pages and the CSV export.
// Every function is pure; none reads the clock or the locale.

const pad2 = (n) => String(n).padStart(2, "0")

/** "3 items", "1 item". */
export function plural(count, word, many = `${word}s`) {
  return `${count} ${count === 1 ? word : many}`
}

/** A duration in milliseconds as "4m 05s", or "12s" under a minute. */
export function formatDuration(ms) {
  const total = Math.max(0, Math.round(ms / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  if (hours > 0) return `${hours}h ${pad2(minutes)}m ${pad2(seconds)}s`
  if (minutes === 0) return `${seconds}s`
  return `${minutes}m ${pad2(seconds)}s`
}

/** A byte count as "512 B", "3 KB", "12 MB" (1024-based, whole numbers). */
export function formatBytes(bytes) {
  const units = ["B", "KB", "MB", "GB", "TB"]
  let value = Math.max(0, bytes)
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${unit >= 2 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
}

/** A ratio (0..1) as a percentage with `digits` decimals. */
export function formatPercent(ratio, digits = 0) {
  if (!Number.isFinite(ratio)) return "–"
  return `${(ratio * 100).toFixed(digits)}%`
}

/** An ISO date (YYYY-MM-DD) from a Date, in UTC. */
export function isoDate(date) {
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`
}

/** "a, b and c". */
export function joinList(items, last = "and") {
  if (items.length <= 1) return items.join("")
  return `${items.slice(0, -1).join(", ")} ${last} ${items[items.length - 1]}`
}

/** Cut text to `max` characters, ending in an ellipsis when cut. */
export function truncate(text, max) {
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(0, max - 1))}…`
}

/** A CSV cell: quoted when it holds a comma, a quote or a line break. */
export function csvCell(value) {
  const text = value == null ? "" : String(value)
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

/** One CSV row. */
export function csvRow(values) {
  return values.map(csvCell).join(",")
}

/** A whole-number amount of cents as money: "$12.50", "-$3.00". */
export function formatMoney(cents, currency = "USD") {
  const symbol = CURRENCIES[currency]?.symbol ?? `${currency} `
  const sign = cents < 0 ? "-" : ""
  const abs = Math.abs(Math.round(cents))
  const whole = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ",")
  return `${sign}${symbol}${whole}.${pad2(abs % 100)}`
}

/** Currencies the export knows, by ISO code. */
export const CURRENCIES = {
  USD: { symbol: "$", name: "US dollar" },
  EUR: { symbol: "€", name: "Euro" },
  GBP: { symbol: "£", name: "Pound sterling" },
  JPY: { symbol: "¥", name: "Yen" },
  CAD: { symbol: "CA$", name: "Canadian dollar" },
  AUD: { symbol: "A$", name: "Australian dollar" },
  NZD: { symbol: "NZ$", name: "New Zealand dollar" },
  CHF: { symbol: "CHF ", name: "Swiss franc" },
  SEK: { symbol: "kr ", name: "Swedish krona" },
  NOK: { symbol: "kr ", name: "Norwegian krone" },
  DKK: { symbol: "kr ", name: "Danish krone" },
  PLN: { symbol: "zł ", name: "Złoty" },
  CZK: { symbol: "Kč ", name: "Czech koruna" },
  HUF: { symbol: "Ft ", name: "Forint" },
  INR: { symbol: "₹", name: "Indian rupee" },
  BRL: { symbol: "R$", name: "Real" },
  MXN: { symbol: "MX$", name: "Mexican peso" },
  ZAR: { symbol: "R ", name: "Rand" },
  SGD: { symbol: "S$", name: "Singapore dollar" },
  HKD: { symbol: "HK$", name: "Hong Kong dollar" },
  KRW: { symbol: "₩", name: "Won" },
  TRY: { symbol: "₺", name: "Lira" },
  ILS: { symbol: "₪", name: "Shekel" },
  THB: { symbol: "฿", name: "Baht" },
}

/** Units the report can show a measurement in, by key. `toBase` converts to the family's base unit. */
export const UNITS = {
  // length
  "mm": { family: "length", toBase: 0.001 },
  "cm": { family: "length", toBase: 0.01 },
  "m": { family: "length", toBase: 1 },
  "km": { family: "length", toBase: 1000 },
  "in": { family: "length", toBase: 0.0254 },
  "ft": { family: "length", toBase: 0.3048 },
  "yd": { family: "length", toBase: 0.9144 },
  "mi": { family: "length", toBase: 1609.344 },
  "nmi": { family: "length", toBase: 1852 },
  // mass
  "mg": { family: "mass", toBase: 0.000001 },
  "g": { family: "mass", toBase: 0.001 },
  "kg": { family: "mass", toBase: 1 },
  "t": { family: "mass", toBase: 1000 },
  "oz": { family: "mass", toBase: 0.028349523125 },
  "lb": { family: "mass", toBase: 0.45359237 },
  "st": { family: "mass", toBase: 6.35029318 },
  // volume
  "ml": { family: "volume", toBase: 0.001 },
  "cl": { family: "volume", toBase: 0.01 },
  "dl": { family: "volume", toBase: 0.1 },
  "l": { family: "volume", toBase: 1 },
  "m3": { family: "volume", toBase: 1000 },
  "tsp": { family: "volume", toBase: 0.00492892 },
  "tbsp": { family: "volume", toBase: 0.0147868 },
  "floz": { family: "volume", toBase: 0.0295735 },
  "cup": { family: "volume", toBase: 0.236588 },
  "pt": { family: "volume", toBase: 0.473176 },
  "qt": { family: "volume", toBase: 0.946353 },
  "gal": { family: "volume", toBase: 3.78541 },
  // area
  "mm2": { family: "area", toBase: 0.000001 },
  "cm2": { family: "area", toBase: 0.0001 },
  "m2": { family: "area", toBase: 1 },
  "ha": { family: "area", toBase: 10000 },
  "km2": { family: "area", toBase: 1000000 },
  "in2": { family: "area", toBase: 0.00064516 },
  "ft2": { family: "area", toBase: 0.09290304 },
  "yd2": { family: "area", toBase: 0.83612736 },
  "ac": { family: "area", toBase: 4046.8564224 },
  "mi2": { family: "area", toBase: 2589988.110336 },
  // time
  "ms": { family: "time", toBase: 0.001 },
  "s": { family: "time", toBase: 1 },
  "min": { family: "time", toBase: 60 },
  "h": { family: "time", toBase: 3600 },
  "d": { family: "time", toBase: 86400 },
  "wk": { family: "time", toBase: 604800 },
  // speed
  "m/s": { family: "speed", toBase: 1 },
  "km/h": { family: "speed", toBase: 0.2777777777777778 },
  "mph": { family: "speed", toBase: 0.44704 },
  "kn": { family: "speed", toBase: 0.514444 },
  "ft/s": { family: "speed", toBase: 0.3048 },
  // pressure
  "Pa": { family: "pressure", toBase: 1 },
  "kPa": { family: "pressure", toBase: 1000 },
  "bar": { family: "pressure", toBase: 100000 },
  "psi": { family: "pressure", toBase: 6894.757 },
  "atm": { family: "pressure", toBase: 101325 },
  "mmHg": { family: "pressure", toBase: 133.322 },
  // energy
  "J": { family: "energy", toBase: 1 },
  "kJ": { family: "energy", toBase: 1000 },
  "cal": { family: "energy", toBase: 4.184 },
  "kcal": { family: "energy", toBase: 4184 },
  "Wh": { family: "energy", toBase: 3600 },
  "kWh": { family: "energy", toBase: 3600000 },
  // data
  "bit": { family: "data", toBase: 0.125 },
  "B": { family: "data", toBase: 1 },
  "KiB": { family: "data", toBase: 1024 },
  "MiB": { family: "data", toBase: 1048576 },
  "GiB": { family: "data", toBase: 1073741824 },
  "kB": { family: "data", toBase: 1000 },
  "MB": { family: "data", toBase: 1000000 },
  "GB": { family: "data", toBase: 1000000000 },
}

/** Convert `value` from one unit to another of the same family. */
export function convert(value, from, to) {
  const a = UNITS[from]
  const b = UNITS[to]
  if (!a || !b) throw new Error(`unknown unit: ${!a ? from : to}`)
  if (a.family !== b.family) throw new Error(`cannot convert ${a.family} to ${b.family}`)
  return (value * a.toBase) / b.toBase
}

/** A measurement with its unit, rounded to `digits` decimals: "2.5 km". */
export function formatMeasure(value, unit, digits = 1) {
  if (!UNITS[unit]) throw new Error(`unknown unit: ${unit}`)
  const rounded = Number(value.toFixed(digits))
  return `${rounded} ${unit}`
}

/** Month names for the report headers. */
export const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]

/** "March 2026" from a Date, in UTC. */
export function monthTitle(date) {
  return `${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`
}

/** Status labels shown in the report's status column. */
export const STATUS_LABELS = {
  "draft": "Draft",
  "queued": "Queued",
  "running": "Running",
  "paused": "Paused",
  "blocked": "Blocked",
  "review": "Review",
  "approved": "Approved",
  "rejected": "Rejected",
  "shipped": "Shipped",
  "returned": "Returned",
  "refunded": "Refunded",
  "cancelled": "Cancelled",
  "archived": "Archived",
  "failed": "Failed",
  "retrying": "Retrying",
  "scheduled": "Scheduled",
  "expired": "Expired",
  "on-hold": "On hold",
  "partial": "Partial",
  "complete": "Complete",
}

/** A status key as its label, or the key itself when unknown. */
export function statusLabel(status) {
  return STATUS_LABELS[status] ?? status
}

/** Initials for an avatar: "Ada Lovelace" → "AL", at most two letters. */
export function initials(name) {
  return name.trim().split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join("")
}

/** A number with thousands separators: 1234567 → "1,234,567". */
export function formatCount(n) {
  return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",")
}

/** A relative day: "today", "yesterday", "3 days ago", "in 2 days". */
export function relativeDay(days) {
  if (days === 0) return "today"
  if (days === -1) return "yesterday"
  if (days === 1) return "tomorrow"
  return days < 0 ? `${plural(-days, "day")} ago` : `in ${plural(days, "day")}`
}
