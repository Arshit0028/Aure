import { AlertTriangle } from 'lucide-react';
import { getWorkingPlant } from '../../api/client.js';
import { usePlantAccess } from '../../components/PlantSwitcher.jsx';
import { isNationalCode } from '../../lib/plantCodes.js';
import './projects.css';

/**
 * Lightweight plant gate for standalone National Enterprises modules
 * (National Hub, SS & Clean Room, SOP & Floor, Handovers & Trail) so they
 * load directly in their own small chunks without importing ProjectWorkspace.
 */
export default function NationalPageGate({ children, area = 'This workspace' }) {
  const access = usePlantAccess();
  const current = access?.plants?.find(p => String(p._id) === getWorkingPlant());
  if (!access) return <div className="np-workspace"><p role="status">Checking working plant…</p></div>;
  if (!isNationalCode(current?.code)) {
    return (
      <div className="np-workspace">
        <div className="np-notice np-error">
          <AlertTriangle size={17} />
          <span>{area} belongs to National Enterprises. Switch to your authorized National workspace.</span>
        </div>
      </div>
    );
  }
  return <div className="np-workspace" key={current._id}>{children}</div>;
}
