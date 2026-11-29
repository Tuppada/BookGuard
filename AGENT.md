# BookGuard Agent

## Agent purpose

BookGuard is an autonomous travel-life-admin agent that can collect trip requirements, compare curated sample options, create demo booking holds, present irreversible payment confirmation, and compensate failed booking steps.

## Runtime

- Backend: Fastify and TypeScript
- Frontend: React and Vite
- Database: PostgreSQL or PGlite fallback
- AI: optional Gemini-compatible LLM; deterministic demo extractor is used by default or as fallback
- Payment: mock/demo only

## Tools

- `POST /api/chat` - conversational trip planning
- `POST /api/chat/action` - structured hotel, transport, place and booking actions
- `POST /api/bookings/hold` - create an inventory hold
- `POST /api/bookings/confirm` - confirm a demo hold
- `POST /api/bookings/:id/release` - release a hold
- `POST /api/control/stop` - stop active agent execution
- `POST /api/control/resume` - resume after a stop
- `/api/events` - live SSE monitoring

## Required environment

Copy `backend/.env.example` to `backend/.env`. Secrets are optional for demo mode.

```text
PORT=3001
NODE_ENV=development
DATABASE_URL=
REDIS_URL=
AUTH_SECRET=
CHAT_AI_MODE=demo
ANTHROPIC_API_KEY=
ANTHROPIC_MODEL=
ANTHROPIC_MAX_TOKENS=
GEMINI_API_KEY=
GEMINI_MODEL=
GEMINI_MAX_TOKENS=
```

An Anthropic or Gemini key is optional. Without a key, the deterministic demo extractor runs and no external model is contacted.

## Run

```bash
npm run setup
npm run dev
```

Open `http://localhost:3002` when the frontend uses that port. The backend is `http://localhost:3001`.
