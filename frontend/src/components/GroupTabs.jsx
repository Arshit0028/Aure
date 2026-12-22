import { motion } from 'framer-motion';
import { useResource } from '../api/hooks.js';

/**
 * Raw-material groups as tabs (like the Product Master's), with item counts.
 * "No group" lists items not yet in one. The underline slides between tabs.
 */
export function GroupTabs({ value, onChange }) {
  const { data } = useResource('/masters/material-groups/summary', null, { live: ['MaterialGroup', 'Item'] });
  const groups = data?.groups || [];
  if (!groups.length) return null;
  const total = groups.reduce((s, g) => s + g.items, 0) + (data?.ungrouped || 0);
  const tabs = [{ _id: '', code: '', name: 'All groups', items: total }, ...groups, ...(data?.ungrouped ? [{ _id: 'none', code: '', name: 'No group', items: data.ungrouped }] : [])];
  return (
    <div className="grp-tabs" role="tablist" aria-label="Material groups">
      {tabs.map((g) => {
        const on = (value || '') === g._id;
        return (
          <button key={g._id || 'all'} role="tab" aria-selected={on} className={`grp-tab${on ? ' is-on' : ''}`} onClick={() => onChange(g._id)}>
            {g.code && <b>{g.code}</b>}
            {g.name}
            <span className="grp-tab__n">{g.items}</span>
            {on && <motion.span layoutId="grp-tab-line" className="grp-tab__line" transition={{ type: 'spring', stiffness: 500, damping: 38 }} />}
          </button>
        );
      })}
    </div>
  );
}
