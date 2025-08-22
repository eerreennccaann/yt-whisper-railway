# yt-whisper-railway

YouTube → (subs if available) else audio → chunk (ffmpeg) → Whisper API → transcript.  
Ready for **Railway** or **Render** deployment (Dockerfile includes ffmpeg).

## Endpoints
- `GET /health` → `{ ok: true }`
- `POST /transcribe` → body:
```json
{
  "videoUrl": "https://www.youtube.com/watch?v=...",
  "lang": "tr",
  "chunkSec": 300,
  "concurrency": 3,
  "prompt": ""
}
```
Response:
```json
{
  "text": "full transcript ...",
  "segments": [{ "start": 0, "end": 300, "text": "..." }],
  "source": "subtitles|whisper"
}
```

## Local run
```bash
cp .env.example .env   # fill OPENAI_API_KEY
docker build -t yt-whisper .
docker run -p 3000:3000 --env-file .env yt-whisper
curl http://localhost:3000/health
```

## Deploy to Railway
1. Push this folder to a **public GitHub repo**.
2. Railway Dashboard → **New Project → Deploy from GitHub** → select repo.
3. Railway auto-detects Dockerfile and builds.
4. **Variables**: add `OPENAI_API_KEY` with your key.
5. After deploy, open the public URL; test `/health`.
6. Use `POST /transcribe` from your Swift app.

## Deploy to Render
1. New → **Web Service** → Connect repo.
2. **Environment**: Docker.
3. Add env var `OPENAI_API_KEY`.
4. Deploy, then test `/health`.

## Notes
- Respect YouTube ToS; only process content you have rights to.
- ffmpeg is required and included via Dockerfile.
- For long videos, tweak `chunkSec` (e.g., 180–300) and `concurrency` (2–4).
