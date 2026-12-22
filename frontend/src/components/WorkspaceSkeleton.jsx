/** Public chrome only. Do not reveal employee data or links before the gates resolve. */
export default function WorkspaceSkeleton({ reconnecting = false }) {
  return (
    <div className="workspace-start" role="status" aria-label="Opening workspace" aria-busy="true">
      <header>NEMR ERP</header>
      <aside aria-hidden="true"><i /><i /><i /><i /><i /></aside>
      <main>
        {reconnecting && <p>Connecting to the server. Your session is saved and will retry automatically.</p>}
        <i /><i /><i />
      </main>
    </div>
  );
}
