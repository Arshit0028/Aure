import { Link } from 'react-router-dom';
import { Gauge, FolderKanban, Factory, ClipboardCheck, BellRing } from 'lucide-react';

const LINKS = [
  { key: 'hub', to: '/projects/hub', label: 'National hub', icon: Gauge },
  { key: 'projects', to: '/projects', label: 'Tender projects', icon: FolderKanban },
  { key: 'equipment', to: '/projects/equipment', label: 'SS & Clean Room', icon: Factory },
  { key: 'sop', to: '/projects/sop', label: 'SOP & Supervisor', icon: ClipboardCheck },
  { key: 'trail', to: '/projects/trail', label: 'Handovers & trail', icon: BellRing },
];

export default function NationalNav({ active = 'projects' }) {
  return (
    <nav className="np-subnav" aria-label="National portal sections">
      {LINKS.map(({ key, to, label, icon: Icon }) => (
        <Link
          key={key}
          to={to}
          className={'np-subnav-link' + (active === key ? ' is-active' : '')}
          aria-current={active === key ? 'page' : undefined}
        >
          <Icon size={15} />
          <span>{label}</span>
        </Link>
      ))}
    </nav>
  );
}
