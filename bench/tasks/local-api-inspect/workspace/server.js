// The shop's stock service. It starts from last week's export and applies
// what has happened since, so /api/items is the live state.
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')

const exported = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'items.json'), 'utf8'))
const changes = [
  { name: 'stove', stock: 0 },
  { name: 'headlamp', price: 47.5 },
]
const items = exported.items.map((item) => ({ ...item, ...changes.find((c) => c.name === item.name) }))

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost')
  if (url.pathname === '/api/items') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ items }))
  } else if (url.pathname.startsWith('/api/items/')) {
    const item = items.find((i) => String(i.id) === url.pathname.slice('/api/items/'.length))
    res.writeHead(item ? 200 : 404, { 'content-type': 'application/json' })
    res.end(JSON.stringify(item ?? { error: 'no such item' }))
  } else {
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('not found')
  }
})
server.listen(4319, () => console.log('stock service on http://localhost:4319'))
