import { useState } from 'react';

const messages = {
  unconfigured: 'Groq is not configured. Ask an administrator to set GROQ_API_KEY on the backend.',
  credentials: 'Groq rejected the backend credentials. Check the key and model permissions.',
  busy: 'Groq is busy or has reached a request limit.',
  noText: 'No readable PDF excerpts were available to send to Groq.',
  offline: 'Groq could not return a usable response.',
  incomplete: 'Groq returned an incomplete result.',
  model: 'Groq could not process the request. Check the project model and request limits.'
};

export function AssistantResult({ assistant }) {
  if (!assistant) return null;
  if (assistant.status !== 'complete') {
    return <div className="tp-note" role="status">
      <div><strong>Using local extraction</strong><p>{messages[assistant.status]} You can continue with this draft.</p></div>
    </div>;
  }
  const labels = {
    name: 'Project name', clientName: 'Client', tenderNo: 'Tender no.', awardNo: 'Award no.',
    poNo: 'PO no.', site: 'Site', awardTotal: 'Award value', awardDate: 'Award date', completionDate: 'Completion date'
  };
  return <div className="tp-scan-summary" role="status">
    <div><strong>Groq assisted review</strong>
      {assistant.filled.map(({key, page}) => <p key={key}>{labels[key] || key} · {page.replace('p', ' / page ')}</p>)}
      <p>{assistant.recovered ? assistant.recovered + ' lines read using suggested columns. Verify the printed layout.' :
        'BOQ amounts come from the original schedule.'}</p>
      {assistant.annexures > 0 && <small>{assistant.annexures} annexure reference(s) detected across the package.</small>}
      {!assistant.filled.length && !assistant.recovered && !assistant.annexures && <small>No additional source-backed fields were found.</small>}
    </div>
  </div>;
}

export function TenderChoice({ selection, onSelect, onCancel, busy }) {
  const { files, tenderChoices, unassigned } = selection;
  const [include, setInclude] = useState([]);
  return <section className="np-panel tp-choice" role="region" aria-label="Choose one tender">
    <h2>Which tender are you creating?</h2>
    <p>These files refer to different contracts. Select one tender to keep the other project’s documents separate.</p>
    {unassigned.length > 0 && <fieldset disabled={busy}>
      <legend>Include any of these files that belong to the chosen tender</legend>
      {unassigned.map(i => <label className="np-check" key={i}>
        <input type="checkbox" checked={include.includes(i)}
          onChange={e => setInclude(e.target.checked ? [...include, i] : include.filter(index => index !== i))}/>
        {files[i].name}
      </label>)}
    </fieldset>}
    {tenderChoices.map(({reference, indices}) => <div className="tp-rounding" key={reference}>
      <div><strong>{reference}</strong>{indices.map(i => <p key={i}>{files[i].name}</p>)}</div>
      <button className="np-btn np-btn-primary" type="button" disabled={busy}
        onClick={() => onSelect(files.filter((_, i) => indices.includes(i) || include.includes(i)))}>
        Use {reference}
      </button>
    </div>)}
    <button type="button" className="np-btn np-btn-secondary" disabled={busy} onClick={onCancel}>Cancel selection</button>
  </section>;
}

export function CoverageSummary({ plan, openFiles, viewSource, onConfirmManual }) {
  const awards = plan.groups.filter(c => c.role === 'AWARD');
  const terms = plan.groups.filter(c => c.role === 'SCHEDULE' && !c.tableDetected);
  const schedules = plan.groups.filter(c => c.role === 'SCHEDULE' && c.tableDetected && c.sectionEvidence?.length > 0);
  return <>
    {awards.length > 0 && <p>{awards.length} {awards.length===1?'award page is listed as a reference':'award pages are listed as references'}. Check that they contain no additional priced work.</p>}
    {terms.length > 0 && <p>{terms.length} non-BOQ cover/terms {terms.length===1?'page was':'pages were'} reconciled cleanly against the printed schedule subtotal.</p>}
    {schedules.length > 0 && <details className="tp-check-pages">
      <summary>Check headings and column layouts on {schedules.length} schedule page(s)</summary>
      {schedules.map(page => <section key={page.name}>
        <button type="button" className="tp-source-link" onClick={() => viewSource({source:page.name})}>{page.name}</button>
        {page.sectionEvidence.map((e, i) => <p key={i}>{e.point} · {e.description}
          {e.rate && ' · Rate ' + e.rate}{e.amount && ' · Amount ' + e.amount}</p>)}
      </section>)}
    </details>}
    {plan.manual.length > 0 && <div className="tp-rounding">
      <div><strong>{plan.manual.length} source page(s) need confirmation</strong>
        <p>{plan.manual.slice(0, 3).map(c => c.name).join(', ')}{plan.manual.length > 3 && '…'}</p>
      </div>
      <div className="np-row">
        {onConfirmManual && <button type="button" className="np-btn np-btn-primary" onClick={() => onConfirmManual(plan.manual)}>Confirm all {plan.manual.length} checked pages</button>}
        <button type="button" className="np-btn np-btn-secondary" onClick={openFiles}>Review source coverage</button>
      </div>
    </div>}
    {plan.unlinked > 0 && <p role="alert">{plan.unlinked} line(s) need a source page and row. Check Line details in the BOQ.</p>}
    {!plan.coverage.length && <p role="alert">No pages could be inspected. Re-read the documents before creating a project.</p>}
  </>;
}
