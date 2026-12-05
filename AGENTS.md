# AGENTS.md

Guidance for coding agents working in this repository.

## Project summary

Card Editor is a client-side React + TypeScript web app for designing card templates and editing card decks (tabletop/board/card games). It runs entirely in the browser (no backend). The UI is built with Konva/react-konva and exports PNG/PDF.

## Commands

- `npm install` — install dependencies
- `npm run dev` — start Vite dev server
- `npm run build` — type-check (`tsc`) and build production bundle
- `npm test` — run Vitest tests once
- `npm run test:watch` — run tests in watch mode
- `npm run lint` — ESLint (`eslint .`)
- `npm run format` — Prettier write (`src/**/*.{ts,tsx,css}` and `*.{json,ts,md}`)
- `npm run format:check` — Prettier check
- `npm run check` — full local gate: lint + format check + test + build (run before committing)

Node.js: README targets Node 24 LTS (or 22.12+).

## Tech / config notes

- **Stack:** React 19, TypeScript (strict), Vite 6, Konva/react-konva, jsPDF, DOMPurify, lucide-react.
- **Build:** Vite uses `vite-plugin-singlefile` and inlines assets (`build.assetsInlineLimit` large, `inlineDynamicImports: true`) to produce a single-file-friendly bundle.
- **TypeScript:** strict mode enabled (`tsconfig.json`), `noEmit`, `noUnusedLocals/Parameters` on.
- **Lint/format:** ESLint flat config (`eslint.config.js`) with JS + typescript-eslint recommended + react-hooks/react-refresh plugins; `@typescript-eslint/no-explicit-any` is off; Prettier (`.prettierrc.json`): semi, single quotes, trailing commas, print width 100.
- **Tests:** Vitest + jsdom + Testing Library (`src/test/setup.ts`). Tests are colocated as `*.test.ts(x)` next to source.
- **CI/deploy:** `.github/workflows/static.yml` builds on tag push (`npm ci && npm run build`) and deploys `dist/` to GitHub Pages.

## Code layout

- `src/main.tsx` — entry point; renders `App` wrapped in `ErrorBoundary`.
- `src/App.tsx` — main application state/orchestration (modes, selection, editing, import/export wiring). This is the central UI component.
- `src/components/` — UI components (canvas nodes, editor panels, cropper, color picker, deck/template IO controls, zoom/PDF/error UI). Most components have colocated tests.
- `src/types/template.ts` — core domain model: `TemplateField`, field types (`text|box|select|image|richtext|checkbox`), `CardStyleDefinition`, `CardTemplatePack`, `ResolvedCardStyle`, `CardData`.
- `src/data/` — built-in template packs (`*.json`) and loader (`index.ts`). All `src/data/*.json` files except `*.test.json` are auto-discovered as built-in templates (sorted by pack name). A JSON file may be a bare pack or a saved template session containing `pack`.
- `src/io/` — file/workspace persistence:
  - `templateIO.ts` / `deckIO.ts` — save/load portable template and deck JSON files (separate formats).
  - `workspaceStorage.ts` — autosave/restore full session to `localStorage` (`modern-geckos-workspace-v1`); validates on load.
  - `imageStore.ts` / `db.ts` — IndexedDB blob storage for local images (`idb:` refs during editing).
  - `imageEmbedding.ts` — embed/extract image data for portable JSON.
  - `formats.ts` / `fileIO.ts` — shared format helpers.
- `src/utils/` — domain/render logic:
  - `styleResolver.ts` — resolves `basedOn` style inheritance (field merge by `id`, `zOnly` overrides, cycle detection).
  - `scriptEvaluator.ts` / `scriptInterpreter.ts` — restricted evaluation of field render scripts; sanitizes overrides and blocks unsafe image sources.
  - `cardRenderer.ts` / `pdfExporter.ts` — detached Konva rendering for PNG/PDF export (exports must not mutate live editor state).
  - `templateValidation.ts` / `sanitize.ts` — import validation and rich-text sanitization.
  - `imageLinks.ts`, `imageLoader.ts`, `snapGuides.ts`, `duplicateField.ts`, `printSize.ts`, `paperFormats.ts`, `zoom.ts`, `FontLoader.ts`, etc.
- `src/hooks/` — `useUndoableDocument` (50-snapshot undo/redo session history), `useImage`.
- `src/i18n/strings.ts` — UI strings.

## Domain/conventions to preserve

- **Two modes:** Template Designer (edit styles/layers/layout) and Card Editor (edit card values/deck). Keep mode-specific behavior clear.
- **Template packs:** a pack contains named styles. Child styles inherit via `basedOn`; resolved styles are computed on demand (`resolveCardStyle`). Saved child styles are compacted to minimal diffs (do not accidentally materialize full inherited fields unless intended).
- **Field model:** field types are `text`, `box`, `select`, `image`, `richtext`, `checkbox`. Card values are stored as strings (`checkbox` uses `"true"`/`"false"`). Rich text is HTML and must be sanitized before rendering.
- **Scripts:** layer scripts are user-authored/untrusted input from imported packs. Keep evaluation sandboxed/restricted (`scriptInterpreter`) and keep override sanitization/safe-image-source checks in place.
- **Images:** during editing, local images are stored as IndexedDB blobs referenced by `idb:` IDs; workspace autosave keeps refs (not inlined data). Template/deck JSON export should embed available local images as `data:` URLs for portability; missing blobs may remain `idb:` refs. Linked image groups share a source (`imageLinks.ts`).
- **Portable files are separate:** template pack (`*-template.json`) and card deck (`*-deck.json`); there is no combined project file. Old combined project JSON is rejected. `Ctrl/Cmd+S` saves deck in Card mode, template in Template mode.
- **Exports:** PNG/PDF rendering uses a detached Konva stage (`cardRenderer`/`pdfExporter`); preview zoom must not affect output. jsPDF is loaded on demand.
- **Validation/safety:** validate imported packs/decks (duplicate IDs, inheritance cycles, bounds/sizes, etc.); sanitize rich text; keep error boundaries/fallback behavior intact.
- **UI language:** existing UI strings/messages are primarily French; follow existing wording style when touching user-facing text.

## Working style

- Follow existing code patterns and naming in the touched area (this codebase mixes a large central `App.tsx` with small utility modules).
- Prefer targeted fixes; avoid broad refactors unless requested.
- Add/update colocated tests for behavior changes when practical (`*.test.ts` / `*.test.tsx`).
- When changing persistence, import/export, style resolution, scripts, or rendering, verify with relevant tests and `npm run check`.
