import { useState, useEffect } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { proformaApi } from '../../api/salesApi.js';
import DocumentForm from '../../components/sales/DocumentForm.jsx';

const EDITABLE = ['DRAFT'];

export default function ProformaForm() {
  const { id } = useParams();
  const navigate = useNavigate();
  const isEdit = Boolean(id);

  const [initial, setInitial] = useState(null);
  const [loading, setLoading] = useState(isEdit);
  const [locked, setLocked] = useState(null);

  useEffect(() => {
    if (!isEdit) return;
    proformaApi.get(id)
      .then((res) => {
        const p = res.data.proforma;
        if (!EDITABLE.includes(p.status)) {
          setLocked(`${p.number} is ${p.status.toLowerCase().replace(/_/g, ' ')} and can no longer be edited.`);
        }
        setInitial(p);
      })
      .finally(() => setLoading(false));
  }, [id, isEdit]);

  const save = async (payload) => {
    const res = isEdit
      ? await proformaApi.update(id, payload)
      : await proformaApi.create(payload);
    const savedId = res.data._id;
    navigate(`/sales/proforma/${savedId}`);
  };

  return (
    <DocumentForm
      kind="PROFORMA"
      title={isEdit ? `Edit ${initial?.number || 'proforma'}` : 'New proforma invoice'}
      initial={initial}
      loading={loading}
      lockedMessage={locked}
      onSave={save}
      onCancel={() => navigate(-1)}
      extraHeaderFields={({ form, set }) => (
        <label className="s-field">
          <span>Advance percentage</span>
          <input
            type="number"
            value={form.advancePercent ?? ''}
            onChange={set('advancePercent')}
            placeholder="e.g. 30"
          />
        </label>
      )}
    />
  );
}
