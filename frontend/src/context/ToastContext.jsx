/* =============================================================================
   Compatibility shim.

   The toast implementation now lives in components/ui.jsx, so there's one
   provider and one context rather than two that look identical and silently
   don't talk to each other. This file re-exports it so screens still importing
   from "../context/ToastContext.jsx" keep working.

   Migrate those imports to components/ui.jsx when convenient, then delete this
   file. Nothing else depends on it.
   ============================================================================= */

export { ToastProvider, useToast } from "../components/ui.jsx";
