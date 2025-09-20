import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { pool, migrate } from './pg.js';
import { PgVector } from '@mastra/pg';
import { embedMany, embed, generateText } from 'ai';
import { openai } from '@ai-sdk/openai';
import multer from 'multer';
import xlsx from 'xlsx';

dotenv.config();

const app = express();
app.use(cors());
app.use(express.json());
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

app.get('/health', async (req, res) => {
  try {
    const r = await pool.query('SELECT 1 as ok');
    res.json({ ok: true, db: r.rows[0].ok === 1 });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e) });
  }
});

// Simple items table CRUD
app.get('/items', async (req, res) => {
  try {
    const r = await pool.query('SELECT id, text FROM items ORDER BY id DESC');
    res.json(r.rows);
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

app.post('/items', async (req, res) => {
  try {
    const { text } = req.body ?? {};
    if (!text || typeof text !== 'string') {
      return res.status(400).json({ error: 'text is required' });
    }
    const r = await pool.query('INSERT INTO items(text) VALUES ($1) RETURNING id, text', [text]);
    res.status(201).json(r.rows[0]);
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

app.delete('/items/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'invalid id' });
    await pool.query('DELETE FROM items WHERE id=$1', [id]);
    res.status(204).end();
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

// --- RAG endpoints ---
const vectorIndexBaseName = 'embeddings';
const vectorStore = new PgVector({
  connectionString: process.env.DATABASE_URL,
  schemaName: 'public',
});

// --- Retrieval configuration ---
const DEFAULT_EMBEDDING_MODEL = process.env.EMBEDDING_MODEL || 'text-embedding-3-small';
const GENERATION_MODEL = process.env.GENERATION_MODEL || 'gpt-4o-mini';
const SIMILARITY_THRESHOLD = Number(process.env.SIMILARITY_THRESHOLD || 0.55); // cosine similarity
const MMR_LAMBDA = Number(process.env.MMR_LAMBDA || 0.3); // 0 (diversity) .. 1 (relevance)
const MAX_CONTEXT_CHARS = Number(process.env.MAX_CONTEXT_CHARS || 4000);

function getEmbeddingModel() {
  return openai.embedding(DEFAULT_EMBEDDING_MODEL);
}

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function norm(a) {
  return Math.sqrt(dot(a, a));
}

function cosineSimilarity(a, b) {
  const denom = norm(a) * norm(b) || 1e-12;
  return dot(a, b) / denom;
}

// Maximal Marginal Relevance selection to reduce redundancy
function mmrSelect(queryVec, candidateVecs, k, lambda) {
  const selected = [];
  const remaining = new Set(candidateVecs.map((_, i) => i));

  // Precompute similarities to query
  const simToQuery = candidateVecs.map((v) => cosineSimilarity(queryVec, v));

  while (selected.length < Math.min(k, candidateVecs.length) && remaining.size > 0) {
    let bestIdx = -1;
    let bestScore = -Infinity;
    for (const i of remaining) {
      const relevance = simToQuery[i];
      let diversityPenalty = 0;
      if (selected.length > 0) {
        let maxSimToSelected = -Infinity;
        for (const j of selected) {
          const sim = cosineSimilarity(candidateVecs[i], candidateVecs[j]);
          if (sim > maxSimToSelected) maxSimToSelected = sim;
        }
        diversityPenalty = maxSimToSelected;
      }
      const score = lambda * relevance - (1 - lambda) * diversityPenalty;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    if (bestIdx === -1) break;
    selected.push(bestIdx);
    remaining.delete(bestIdx);
  }
  return selected;
}

function getIndexNameForDimension(dimension) {
  return `${vectorIndexBaseName}_${dimension}`;
}

async function ensureIndex(dimension) {
  const indexName = getIndexNameForDimension(dimension);
  const existing = await vectorStore.listIndexes();
  if (!existing.includes(indexName)) {
    await vectorStore.createIndex({ indexName, dimension, metric: 'cosine' });
  }
  return indexName;
}

app.post('/rag/upsert', async (req, res) => {
  try {
    const { texts } = req.body ?? {};
    if (!Array.isArray(texts) || texts.length === 0) {
      return res.status(400).json({ error: 'texts: string[] is required' });
    }

    const { embeddings } = await embedMany({ values: texts, model: getEmbeddingModel() });
    const dimension = embeddings[0]?.length ?? 1536;
    const indexName = await ensureIndex(dimension);

    await vectorStore.upsert({
      indexName,
      vectors: embeddings,
      metadata: texts.map((text) => ({ text })),
    });

    res.json({ count: embeddings.length });
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

app.post('/rag/search', async (req, res) => {
  try {
    const { query, k } = req.body ?? {};
    if (!query || typeof query !== 'string') return res.status(400).json({ error: 'query is required' });
    const topK = Number.isFinite(k) ? Math.max(1, Math.min(50, Number(k))) : 3;

    // Compute query embedding first, then ensure index with correct dimension
    const { embedding: queryEmbedding } = await embed({ value: query, model: getEmbeddingModel() });
    const indexName = await ensureIndex(queryEmbedding.length);
    const initial = await vectorStore.query({ indexName, queryVector: queryEmbedding, topK: Math.max(topK, 8) });

    // Build texts for consistent similarity scoring
    const texts = [];
    const metas = [];
    for (const h of initial) {
      const md = h.metadata || {};
      if (md.text) {
        texts.push(String(md.text));
        metas.push(md);
      } else if (md.sheet && md.row_number) {
        const r = await pool.query(
          'SELECT json_data FROM documents WHERE sheet=$1 AND row_number=$2 ORDER BY id ASC LIMIT 1',
          [md.sheet, md.row_number]
        );
        const row = r.rows[0]?.json_data;
        const txt = row ? Object.entries(row).map(([k, v]) => `${k}: ${String(v)}`).join('\n') : '';
        texts.push(txt);
        metas.push(md);
      }
    }

    const { embeddings: candVecs } = texts.length > 0 ? await embedMany({ values: texts, model: getEmbeddingModel() }) : { embeddings: [] };
    const withScores = texts.map((t, i) => ({
      text: t,
      metadata: metas[i],
      similarity: candVecs[i] ? cosineSimilarity(queryEmbedding, candVecs[i]) : 0,
      vec: candVecs[i],
    }));
    const filtered = withScores.filter((x) => x.similarity >= SIMILARITY_THRESHOLD);
    const poolForRerank = (filtered.length > 0 ? filtered : withScores).slice(0, Math.max(topK, 8));
    const poolVecs = poolForRerank.map((x) => x.vec);
    const selectedIdxs = mmrSelect(queryEmbedding, poolVecs, topK, MMR_LAMBDA);
    const reranked = selectedIdxs.map((i) => poolForRerank[i]).sort((a, b) => b.similarity - a.similarity);

    res.json({ results: reranked });
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

// RAG: answer a prompt using retrieved context
app.post('/rag/answer', async (req, res) => {
  try {
    const { query, k } = req.body ?? {};
    if (!query || typeof query !== 'string') return res.status(400).json({ error: 'query is required' });
    const topK = Number.isFinite(k) ? Math.max(1, Math.min(10, Number(k))) : 5;

    // Compute query embedding then ensure index
    const { embedding: queryEmbedding } = await embed({ value: query, model: getEmbeddingModel() });
    const indexName = await ensureIndex(queryEmbedding.length);

    // Retrieve a larger pool for better reranking
    const initial = await vectorStore.query({ indexName, queryVector: queryEmbedding, topK: Math.max(topK, 10) });

    // Build candidate texts and metadata
    const candidateTexts = [];
    const candidateMetas = [];
    for (const h of initial) {
      const md = h.metadata || {};
      if (md.text) {
        candidateTexts.push(String(md.text));
        candidateMetas.push(md);
      } else if (md.sheet && md.row_number) {
        const r = await pool.query(
          'SELECT json_data FROM documents WHERE sheet=$1 AND row_number=$2 ORDER BY id ASC LIMIT 1',
          [md.sheet, md.row_number]
        );
        const row = r.rows[0]?.json_data;
        const txt = row ? Object.entries(row).map(([k, v]) => `${k}: ${String(v)}`).join('\n') : '';
        candidateTexts.push(txt);
        candidateMetas.push(md);
      }
    }

    // Score with consistent cosine similarity
    const { embeddings: candVecs } = candidateTexts.length > 0 ? await embedMany({ values: candidateTexts, model: getEmbeddingModel() }) : { embeddings: [] };
    const scored = candidateTexts.map((t, i) => ({
      text: t,
      metadata: candidateMetas[i],
      similarity: candVecs[i] ? cosineSimilarity(queryEmbedding, candVecs[i]) : 0,
      vec: candVecs[i],
    }));

    const filtered = scored.filter((x) => x.similarity >= SIMILARITY_THRESHOLD);
    const poolForRerank = (filtered.length > 0 ? filtered : scored).slice(0, Math.max(topK, 10));

    const selectedIdxs = mmrSelect(queryEmbedding, poolForRerank.map((x) => x.vec), topK, MMR_LAMBDA);
    const selected = selectedIdxs.map((i) => poolForRerank[i]).sort((a, b) => b.similarity - a.similarity);

    // Build numbered context with character limit
    const parts = [];
    let used = 0;
    for (let i = 0; i < selected.length; i++) {
      const head = `[${i + 1}]`;
      const content = `${head} ${selected[i].text}`;
      if (used + content.length > MAX_CONTEXT_CHARS) break;
      parts.push(content);
      used += content.length + 1;
    }
    const context = parts.join('\n\n');

    const systemPrompt = 'You are a precise assistant. Use ONLY the provided context. If the answer is not in the context, say "I don\'t know based on the provided context." Keep answers concise and cite sources like [1], [2].';
    const userPrompt = `Context passages:\n${context}\n\nQuestion: ${query}\n\nInstructions:\n- Answer using only the context above.\n- Include citation markers [n] for each fact.\n- If missing, say you don\'t know.`;

    const { text } = await generateText({
      model: openai(GENERATION_MODEL),
      system: systemPrompt,
      prompt: userPrompt,
      maxTokens: 500,
    });

    const hits = selected.map((s, i) => ({ index: i + 1, metadata: s.metadata, text: s.text, similarity: Number(s.similarity.toFixed(3)) }));
    res.json({ answer: text, hits });
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

// Upload Excel -> parse rows -> embed and upsert
app.post('/ingest/excel', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'file is required' });
    const workbook = xlsx.read(req.file.buffer, { type: 'buffer' });
    const allTexts = [];
    const metadata = [];
    const docRows = [];

    for (const sheetName of workbook.SheetNames) {
      const sheet = workbook.Sheets[sheetName];
      const rows = xlsx.utils.sheet_to_json(sheet, { defval: '' });
      rows.forEach((row, idx) => {
        // Normalize: drop empty values, newline-separated key: value for better signal
        const kv = Object.entries(row)
          .filter(([, v]) => String(v).trim().length > 0)
          .map(([k, v]) => `${k}: ${String(v).trim()}`);
        const text = kv.join('\n');
        allTexts.push(text);
        metadata.push({ sheet: sheetName, row_number: idx + 1 });
        docRows.push({ source: req.file.originalname, sheet: sheetName, row_number: idx + 1, json_data: row });
      });
    }

    if (allTexts.length === 0) return res.json({ count: 0 });

    // store original rows
    const insertText = 'INSERT INTO documents(source, sheet, row_number, json_data) VALUES ($1, $2, $3, $4)';
    for (const r of docRows) {
      await pool.query(insertText, [r.source, r.sheet, r.row_number, r.json_data]);
    }

    // embeddings + upsert
    const { embeddings } = await embedMany({ values: allTexts, model: getEmbeddingModel() });
    const dimension = embeddings[0]?.length ?? 1536;
    const indexName = await ensureIndex(dimension);
    await vectorStore.upsert({ indexName, vectors: embeddings, metadata });

    res.json({ count: allTexts.length });
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

const port = Number(process.env.PORT || 5174);
migrate().then(() => {
  // Clear all embedding indexes on boot for a clean slate
  vectorStore.listIndexes().then(async (indexes) => {
    await Promise.all(
      indexes
        .filter((name) => name.startsWith(`${vectorIndexBaseName}_`))
        .map((name) => vectorStore.truncateIndex({ indexName: name }).catch(() => {}))
    );
  }).catch(() => {});

  app.listen(port, () => {
    console.log(`API listening on http://localhost:${port}`);
  });
}).catch((e) => {
  console.error('Migration failed', e);
  process.exit(1);
});


