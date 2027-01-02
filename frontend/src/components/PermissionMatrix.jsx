import { useMemo } from 'react';
import { Check, Minus, Ban, Sparkle } from 'lucide-react';

/**
 * The capability matrix: 14 modules down, 9 actions across.
 *
 * ── What this is not ──────────────────────────────────────────────────────
 *
 * It is not a grid of checkboxes. A checkbox answers "can she?", and that is
 * the question an administrator has already answered for themselves by the time
 * they open this screen. The question they actually have is "why?" — because
 * "she can approve purchase orders as a Purchase Manager" and "because somebody
 * granted it to her personally in March" are different facts with different
 * fixes, and a checkbox renders them identically.
 *
 * So every cell carries its provenance:
 *
 *   role       a filled cell in the module's own hue — comes with the job
 *   extra      the same hue, ringed — granted to this person specifically
 *   denied     struck through in rose — taken away from this person specifically
 *   none       quiet
 *
 * An exception is meant to catch the eye. If half the grid is ringed, the role
 * is wrong and somebody has been patching around it one grant at a time, which
 * is precisely the state of affairs this view exists to make visible.
 *
 * ── On the colour ─────────────────────────────────────────────────────────
 *
 * Aurora Plant already gives each domain a hue, and the rail already uses it so
 * a screen tells you where you are before you read a word. Here the same hues
 * do the same job on a grid: sales rows read commercial-cyan, production reads
 * live-teal, stock reads material-amber. It is the existing system carrying
 * information rather than a new palette carrying decoration.
 */

/**
 * Domain hue per module, following the scheme index.css already establishes:
 * iris plans and governs, cyan sells and buys, teal makes, amber holds stock,
 * rose catches problems, emerald settles.
 */
const MODULE_TONE = {
  admin: 'iris', approvals: 'iris', reports: 'iris', ai: 'iris', files: 'iris',
  sales: 'cyan', purchase: 'cyan', dispatch: 'cyan',
  production: 'teal', design: 'teal',
  inventory: 'amber',
  quality: 'rose', maintenance: 'rose',
  accounts: 'emer', finance: 'iris'
};

const TONE_VAR = {
  iris: 'var(--color-iris-500)',
  cyan: 'var(--color-cyan-500)',
  teal: 'var(--color-teal-500)',
  amber: 'var(--color-amber-500)',
  rose: 'var(--color-rose-500)',
  emer: 'var(--color-emer-500)'
};

const TONE_WASH = {
  iris: 'var(--color-iris-50)',
  cyan: 'var(--color-cyan-50)',
  teal: 'var(--color-teal-50)',
  amber: 'var(--color-amber-50)',
  rose: 'var(--color-rose-50)',
  emer: 'var(--color-emer-50)'
};

/**
 * Resolves one cell exactly the way the server does in
 * `loadUserWithPermissions`: roles expand, individual grants add, individual
 * denials win over everything. If this ever disagrees with the server, the
 * screen is lying, so the order here is deliberately the same order.
 */
export function resolveCell(key, { rolePermissions, extra, denied }) {
  if (denied.has(key)) return 'denied';
  if (extra.has(key)) return 'extra';
  if (rolePermissions.has(key)) return 'role';
  return 'none';
}

function Cell({ state, tone, label, disabled, onToggle }) {
  const hue = TONE_VAR[tone];
  const wash = TONE_WASH[tone];

  const visual = {
    role: { background: wash, borderColor: hue, color: hue },
    extra: { background: wash, borderColor: hue, color: hue, boxShadow: `0 0 0 2px ${wash}, 0 0 0 3px ${hue}` },
    denied: { background: 'var(--color-rose-50)', borderColor: 'var(--color-rose-200)', color: 'var(--color-rose-600)' },
    none: { background: 'transparent', borderColor: 'var(--line)', color: 'var(--text-3)' }
  }[state];

  const Icon = { role: Check, extra: Sparkle, denied: Ban, none: Minus }[state];

  return (
    <button
      type="button"
      className="perm-cell"
      style={visual}
      disabled={disabled}
      onClick={onToggle}
      aria-label={label}
      aria-pressed={state === 'role' || state === 'extra'}
      title={label}
    >
      <Icon size={13} strokeWidth={state === 'none' ? 2 : 2.5} aria-hidden="true" />
    </button>
  );
}

export default function PermissionMatrix({
  catalogue,
  rolePermissions,
  extra,
  denied,
  readOnly = false,
  onToggle
}) {
  const { modules = [], actions = [], moduleMeta = {}, actionMeta = {} } = catalogue || {};

  const rows = useMemo(
    () => modules.map((mod) => ({
      mod,
      tone: MODULE_TONE[mod] || 'iris',
      label: moduleMeta[mod]?.label || mod,
      hint: moduleMeta[mod]?.hint || ''
    })),
    [modules, moduleMeta]
  );

  /*
   * How each state was arrived at, in the interface's own words. This is the
   * text an administrator reads on hover when they are about to change
   * somebody's access, so it says where the grant came from rather than
   * restating the key they can already see in the row header.
   */
  const explain = (state, roleLabel, modLabel, actLabel) => ({
    role: `${actLabel} in ${modLabel} — comes with ${roleLabel}`,
    extra: `${actLabel} in ${modLabel} — granted to this person individually`,
    denied: `${actLabel} in ${modLabel} — taken away from this person individually`,
    none: `${actLabel} in ${modLabel} — not granted`
  }[state]);

  return (
    <div className="perm-matrix">
      <table className="perm-grid">
        <thead>
          <tr>
            <th scope="col" className="perm-grid__corner">Module</th>
            {actions.map((act) => (
              <th key={act} scope="col" title={actionMeta[act]?.hint || ''}>
                {actionMeta[act]?.label || act}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(({ mod, tone, label, hint }) => (
            <tr key={mod}>
              <th scope="row" className="perm-grid__row-head">
                <span className="perm-grid__rule" style={{ background: TONE_VAR[tone] }} aria-hidden="true" />
                <span className="perm-grid__name">{label}</span>
                {hint && <span className="perm-grid__hint">{hint}</span>}
              </th>
              {actions.map((act) => {
                const key = `${mod}.${act}`;
                const state = resolveCell(key, { rolePermissions, extra, denied });
                return (
                  <td key={act}>
                    <Cell
                      state={state}
                      tone={tone}
                      disabled={readOnly}
                      label={explain(state, 'their role', label, actionMeta[act]?.label || act)}
                      onToggle={() => onToggle?.(key, state)}
                    />
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>

      <dl className="perm-legend">
        <div><Check size={12} aria-hidden="true" /><dt>Comes with the role</dt></div>
        <div className="is-extra"><Sparkle size={12} aria-hidden="true" /><dt>Granted individually</dt></div>
        <div className="is-denied"><Ban size={12} aria-hidden="true" /><dt>Taken away individually</dt></div>
      </dl>
    </div>
  );
}
