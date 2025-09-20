# JobRAG

A minimal React + TypeScript app (Vite) with Tailwind CSS providing a centered, polished textbox UI.

## Scripts

- `npm run dev` – start the dev server
- `npm run build` – production build
- `npm run preview` – preview the production build

## Development

1. Install dependencies: `npm install`
2. Start dev: `npm run dev`

Tailwind v4 is configured via `@tailwindcss/postcss`; global styles are in `src/index.css`.

## Backend (Express + PostgreSQL)

1. Copy `.env.example` to `.env` and set `DATABASE_URL`.
2. Start the API: `npm run server` (or `npm run server:dev`).
3. Endpoints:
   - `GET /health`
   - `GET /items`
   - `POST /items` with `{ text: string }`
   - `DELETE /items/:id`
