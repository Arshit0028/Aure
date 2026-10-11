# What changed — Aurora premium pass

Your logic is untouched: no page, hook, resource config, auth flow or API call
was modified, except the notification hooks listed below. The upgrade works by
styling the class vocabulary your screens already use.

## Files changed

| File | Change |
|---|---|
| `src/index.css` | +480 lines: every legacy class (`panel`, `grid-table`, `cell-num`, `btn-signal`, `pill`, `kpi tone-*`, `drawer-*`, `modal-*`, `timeline-*`, `kv`, `spread`, `pager`…) now styled in the Aurora palette, light + dark. Old CSS variables (`--alert`, `--ok`, `--signal`, `--accent`, `--radius-sm`, `--shadow-2`…) aliased to theme tokens so inline styles keep working. Smooth scrolling enabled. |
| `src/styles.css` | **deleted** — fully superseded |
| `src/main.jsx` | imports `index.css` instead |
| `index.html` | theme set before first paint (no white flash for dark-mode users) |
| `src/lib/format.js` | added `fmt.dateTime` alias — three screens call it and would have crashed |
| `src/lib/notify.js` | **new** — notification bus |
| `src/api/client.js` | publishes notifications (see below) |
| `src/components/ui.jsx` | ToastProvider subscribes to the bus, with 2.5s dedupe |

## Notifications — now app-wide

- **Errors** → red toast, globally. 5xx says "The server had a problem" with
  the detail underneath; 4xx shows the server's message. Errors stay until
  dismissed.
- **Mutations** (POST/PATCH/DELETE) → green toast: "Saved" / "Updated" /
  "Deleted" by default. **Uploads** → "File uploaded".
- **Session expiry** → amber "Signed out" toast before the redirect.
- Identical toasts within 2.5s collapse to one, so a failing poll doesn't
  stack twenty copies.

Per-call control from any screen, no imports needed:

```js
post('/work-orders/release', body, { notify: 'Work order released' }) // custom text
post('/telemetry', body, { silent: true })                            // no toast
```

`useToast()` still works everywhere for hand-rolled messages.

## Install

```bash
cd frontend
npm install
npm run dev
```

## Verified

`npm install` + `vite build` before packaging: 2,035 modules, clean. Every
legacy class emits into the production CSS (checked individually). Dev server
smoke-tested.

## Notes

- The JS bundle is one 627 kB chunk — pre-existing; code-split before production.
- `components/motion.jsx`, `theme/motion.js` and `config/navigation.js` look
  unused by current imports; left in place rather than guessing.
