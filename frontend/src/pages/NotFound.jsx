import { Link } from 'react-router-dom';
import { PageHeader, Panel } from '../components/primitives.jsx';

export default function NotFound() {
  return (
    <>
      <PageHeader eyebrow="404" title="That screen does not exist" />
      <Panel>
        <p>The address you followed is not part of Factory ERP. It may have been renamed, or you may not have access to it.</p>
        <Link to="/" className="btn btn-signal" style={{ marginTop: 8 }}>Back to the dashboard</Link>
      </Panel>
    </>
  );
}
