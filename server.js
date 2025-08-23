// server.js
// YouTube → (subs if available) else audio → chunk ffmpeg → Whisper API → transcript
// Railway-ready (Dockerfile installs ffmpeg).
// Env: OPENAI_API_KEY (required), PORT (provided by Railway).

import express from 'express';
import cors from 'cors';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { spawn } from 'child_process';
import fetch from 'node-fetch';
import FormData from 'form-data';
import { v4 as uuidv4 } from 'uuid';
import youtubedl from 'yt-dlp-exec';
import 'dotenv/config';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TMP_DIR = "/tmp"; // Railway için güvenli dizin

const app = express();
app.use(cors());
app.use(express.json({ limit: '2mb' }));

const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const PORT = process.env.PORT || 3000;

if (!OPENAI_API_KEY) {
  console.warn('[WARN] OPENAI_API_KEY is not set. Set it in Railway Variables.');
}

// tmp dir
const TMP_DIR = path.join(__dirname, 'tmp');
if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR);

// subtitles
async function getSubtitles(videoId, langs = ['tr', 'en']) {
  for (const lang of langs) {
    try {
      const url = `https://video.google.com/timedtext?lang=${encodeURIComponent(lang)}&v=${encodeURIComponent(videoId)}`;
      const res = await fetch(url);
      const xml = await res.text();
      if (!xml || xml.trim() === '') continue;

      const entries = [...xml.matchAll(/<text[^>]*start="([^"]+)"[^>]*dur="([^"]+)"[^>]*>([\s\S]*?)<\/text>/g)].map(m => ({
        start: parseFloat(m[1]), dur: parseFloat(m[2]), text: decodeXML(m[3])
      }));
      if (entries.length === 0) continue;

      const fullText = entries.map(e => e.text).join(' ').replace(/\s+/g, ' ').trim();
      const segments = entries.map(e => ({ start: e.start, end: +(e.start + e.dur).toFixed(3), text: e.text }));
      return { text: fullText, segments, lang, source: 'subtitles' };
    } catch { /* try next lang */ }
  }
  return null;
}

function decodeXML(s) {
  if (!s) return '';
  return s
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/<\/?c>/g, '')
    .replace(/\n/g, ' ')
    .trim();
}

// --- Yeni downloadAudio ---

async function downloadAudio(videoUrl, outFile) {
  try {
    const outPath = path.join(TMP_DIR, outFile);

    await youtubedl(videoUrl, {
      output: outPath,
      extractAudio: true,
      audioFormat: "mp3",
      audioQuality: 0, // best
      noCheckCertificates: true,
      preferFreeFormats: true,
      noWarnings: true,
      quiet: true,
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    });

    return outPath;
  } catch (err) {
    console.error("[downloadAudio] error:", err);
    throw new Error("Audio download failed: " + err.message);
  }
}

// Audio chunking
function chunkAudioWav(inputPath, outDir, chunkSec = 300) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
    const outPattern = path.join(outDir, 'chunk_%03d.wav');

    const args = [
      '-hide_banner', '-y',
      '-i', inputPath,
      '-f', 'segment',
      '-segment_time', String(chunkSec),
      '-ar', '16000',
      '-ac', '1',
      outPattern
    ];

    const ff = spawn('ffmpeg', args);
    let stderr = '';
    ff.stderr.on('data', d => (stderr += d.toString()));
    ff.on('error', reject);
    ff.on('close', (code) => {
      if (code !== 0) return reject(new Error('ffmpeg failed: ' + stderr));
      const files = fs.readdirSync(outDir)
        .filter(f => f.startsWith('chunk_') && f.endsWith('.wav'))
        .map(f => path.join(outDir, f))
        .sort();
      resolve(files);
    });
  });
}

async function mapWithConcurrency(items, limit, mapper) {
  const results = new Array(items.length);
  let i = 0;
  const workers = new Array(Math.min(limit, items.length)).fill(0).map(async () => {
    while (true) {
      const idx = i++;
      if (idx >= items.length) break;
      results[idx] = await mapper(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

async function transcribeChunk(filePath, { prompt = '', language = undefined, maxRetries = 3, retryDelayMs = 1200 }) {
  let lastErr;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const fd = new FormData();
      fd.append('file', fs.createReadStream(filePath));
      fd.append('model', 'whisper-1');
      if (prompt) fd.append('prompt', prompt);
      if (language) fd.append('language', language);

      const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${OPENAI_API_KEY}` },
        body: fd
      });
      if (!res.ok) {
        const t = await res.text();
        throw new Error(`Whisper HTTP ${res.status}: ${t}`);
      }
      const json = await res.json();
      return json.text || '';
    } catch (e) {
      lastErr = e;
      await new Promise(r => setTimeout(r, retryDelayMs * Math.pow(2, attempt)));
    }
  }
  throw lastErr;
}

function mergeChunksToSegments(texts, chunkSec) {
  const segments = [];
  let full = '';
  for (let i = 0; i < texts.length; i++) {
    const start = i * chunkSec;
    const end = (i + 1) * chunkSec;
    const text = (texts[i] || '').trim();
    if (text) {
      segments.push({ start, end, text });
      full += (full ? ' ' : '') + text;
    }
  }
  return { text: full.trim(), segments };
}

// --- Routes ---
app.get('/health', (req, res) => res.json({ ok: true }));

app.post('/transcribe', async (req, res) => {
  try {
    const { videoUrl, lang = 'tr', chunkSec = 300, concurrency = 3, prompt = '' } = req.body || {};
    if (!videoUrl || !/^https?:\/\/(www\.)?youtube\.com\/watch/.test(videoUrl)) {
      return res.status(400).json({ error: 'Geçersiz veya eksik YouTube linki (videoUrl).' });
    }

    const videoId = videoUrl.split('v=')[1].split('&')[0];

    // 1) Subtitles first
    const subs = await getSubtitles(videoId, [lang, 'en']);
    if (subs && subs.text) {
      return res.json({ ...subs, source: 'subtitles' });
    }

    // 2) Download audio
    const jobId = uuidv4();
    const audioPath = path.join(TMP_DIR, `${jobId}.mp3`);
    await downloadAudio(videoUrl, audioPath);

    // 3) Chunk
    const safeChunk = Math.max(60, Math.min(900, +chunkSec || 300));
    const chunkDir = path.join(TMP_DIR, jobId);
    const files = await chunkAudioWav(audioPath, chunkDir, safeChunk);

    // 4) Transcribe chunks
    const safeConc = Math.max(1, Math.min(8, +concurrency || 3));
    const texts = await mapWithConcurrency(files, safeConc, async (f) => {
      return await transcribeChunk(f, { prompt, language: lang });
    });

    // 5) Merge & cleanup
    const merged = mergeChunksToSegments(texts, safeChunk);

    try { fs.unlinkSync(audioPath); } catch {}
    try { files.forEach(f => fs.unlinkSync(f)); fs.rmdirSync(chunkDir); } catch {}

    return res.json({ ...merged, lang, source: 'whisper', chunkSec: safeChunk });
  } catch (err) {
    console.error('[transcribe] error', err);
    return res.status(500).json({ error: 'Transkripsiyon başarısız', details: String(err?.message || err) });
  }
});

app.listen(PORT, () => {
  console.log(`YouTube→Text server listening on :${PORT}`);
});
