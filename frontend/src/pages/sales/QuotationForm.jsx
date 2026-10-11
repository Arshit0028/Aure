import { useState, useEffect } from 'react';
import { useParams, useNavigate, useSearchParams } from 'react-router-dom';
import { quotationsApi } from '../../api/salesApi.js';
import DocumentForm from '../../components/sales/DocumentForm.jsx';

/**
 * Quotation create and edit.
 *
 * A locked quotation never reaches the editor — the loader detects it and DocumentForm shows
 * the reason instead of a form the server would refuse to accept.
 */
export default function QuotationForm() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [search] = useSearchParams();
  const isEdit = Boolean(id);

  const [initial, setInitial] = useState(null);
  const [loading, setLoading] = useState(isEdit);
  const [locked, setLocked] = useState(null);

  useEffect(() => {
    if (!isEdit) {
      const lead = search.get('lead');
      if (lead) setInitial({ lead });
      return;
    }
    quotationsApi.get(id)
      .then((res) => {
        const q = res.data.quotation;
        if (q.isLocked) {
          setLocked(
            `${q.number} was ${String(q.lockReason || 'approved').toLowerCase()} and is frozen. ` +
            'Create a revision from the quotation screen to change anything on it.'
          );
        }
        setInitial(q);
      })
      .finally(() => setLoading(false));
  }, [id, isEdit, search]);

  const save = async (payload, { submit }) => {
    const res = isEdit
      ? await quotationsApi.update(id, payload)
      : await quotationsApi.create(payload);
    const savedId = res.data._id;

    /*
     * The document is saved at this point. If submission then fails — an approval policy
     * with no eligible approver, a validation the create path did not catch — the worst
     * outcome is leaving the user on a form that still says "New quotation" beside a draft
     * that already exists, which is how duplicates get made. Go to the document either way
     * and let its own screen report what went wrong.
     */
    navigate(`/sales/quotations/${savedId}`, {
      state: { flash: { tone: 'good', message: submit ? 'Saved. Send it when you are ready.' : 'Saved.' } }
    });
  };

  return (
    <DocumentForm
      kind="QUOTATION"
      title={isEdit ? `Edit ${initial?.number || 'quotation'}` : 'New quotation'}
      initial={initial}
      loading={loading}
      lockedMessage={locked}
      onSave={save}
      onCancel={() => navigate(-1)}
    />
  );
}
