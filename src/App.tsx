import { useState } from 'react'

function App() {
  const [value, setValue] = useState('')
  const [uploading, setUploading] = useState(false)
  const [status, setStatus] = useState<string | null>(null)
  const [answer, setAnswer] = useState<string | null>(null)
  const [asking, setAsking] = useState(false)
  const [hits, setHits] = useState<any[] | null>(null)

  async function onUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    setUploading(true)
    setStatus(null)
    try {
      const form = new FormData()
      form.append('file', file)
      const res = await fetch('/ingest/excel', { method: 'POST', body: form })
      const ct = res.headers.get('content-type') || ''
      const raw = await res.text()
      const data = ct.includes('application/json') ? JSON.parse(raw) : null
      if (!res.ok) throw new Error(data?.error || 'Upload failed: backend not reachable')
      setStatus(`Ingested ${data.count} rows`)
    } catch (err: any) {
      setStatus(err.message || 'Upload failed')
    } finally {
      setUploading(false)
      e.target.value = ''
    }
  }

  async function onAsk() {
    const q = value.trim()
    if (!q) return
    setAsking(true)
    setAnswer(null)
    setHits(null)
    try {
      const res = await fetch('/rag/answer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: q, k: 5 }),
      })
      const ct = res.headers.get('content-type') || ''
      const raw = await res.text()
      const data = ct.includes('application/json') ? JSON.parse(raw) : null
      if (!res.ok || !data) throw new Error(data?.error || 'Backend not reachable')
      setAnswer(data.answer)
      setHits(data.hits)
    } catch (err: any) {
      setAnswer(err.message || 'Request failed')
    } finally {
      setAsking(false)
    }
  }

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-900 via-slate-800 to-slate-900 text-slate-100 flex items-center justify-center px-4">
      <div className="w-full max-w-xl">
        <div className="backdrop-blur-xl bg-white/5 border border-white/10 rounded-2xl shadow-2xl p-8 space-y-5">
          <div className="flex items-center justify-between">
            <label className="inline-flex items-center gap-3 cursor-pointer">
              <span className="rounded-lg bg-indigo-500/20 text-indigo-200 px-3 py-2 text-sm font-medium hover:bg-indigo-500/30 transition">{uploading ? 'Uploading…' : 'Upload Excel'}</span>
              <input type="file" accept=".xlsx,.xls" className="hidden" onChange={onUpload} disabled={uploading} />
            </label>
            {status && <span className="text-xs text-slate-300/80">{status}</span>}
          </div>

          <h1 className="text-2xl font-semibold tracking-tight">Enter text</h1>
          <div className="relative">
            <input
              type="text"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder="Type something..."
              className="w-full rounded-xl bg-white/10 border border-white/10 text-slate-100 placeholder:text-slate-300/50 focus:outline-none focus:ring-4 focus:ring-indigo-500/30 focus:border-indigo-400/60 py-4 px-5 text-lg shadow-lg transition duration-200"
            />
            <div className="absolute inset-y-0 right-3 flex items-center">
              <span className="text-slate-300/60 text-sm">{value.length}</span>
            </div>
          </div>
          <div className="flex justify-end">
            <button
              onClick={onAsk}
              disabled={asking || !value.trim()}
              className="rounded-lg bg-indigo-500/90 hover:bg-indigo-500 text-white px-4 py-2 text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed transition"
            >
              {asking ? 'Thinking…' : 'Ask'}
            </button>
          </div>
          {answer && (
            <div className="mt-4 space-y-2">
              <h2 className="text-lg font-semibold">Answer</h2>
              <p className="text-slate-100/90 whitespace-pre-wrap">{answer}</p>
            </div>
          )}
          {hits && hits.length > 0 && (
            <div className="mt-4 space-y-2">
              <h3 className="text-sm font-medium text-slate-200/90">Top matches</h3>
              <ul className="list-disc pl-5 space-y-1 text-slate-300/80">
                {hits.slice(0, 5).map((h, i) => (
                  <li key={i}>
                    <span className="text-slate-100/90">[{h.index ?? i + 1}]</span>{' '}
                    {h?.metadata?.text || `${h?.metadata?.sheet ?? ''} row ${h?.metadata?.row_number ?? ''}`}
                    {h?.similarity !== undefined && (
                      <span className="ml-2 text-xs text-slate-400">sim {h.similarity}</span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <p className="text-slate-300/70 text-sm">Upload an Excel file to ingest, then ask a question.</p>
        </div>
      </div>
    </div>
  )
}

export default App
