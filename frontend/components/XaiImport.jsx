import { useId, useLayoutEffect, useRef, useState } from 'react';
import { FileSpreadsheet, FileUp, X } from 'lucide-react';
import { fmtBytes, fmtCost, fmtInt } from '@/lib/format';
import { dayKey } from '@/lib/period';
import { xaiSelection } from '@/lib/xaiImport';
import { Button, IconButton, Stat } from './ui';
import { coded } from './Coded';

const productNames = { cursor: 'Cursor', 'grok-chat': 'Grok Chat', 'grok-bot': 'Grok Bot', 'grok-build': 'Grok Build' };

function Preview({ preview, selected, setSelected, totals, busy, timezone, tx }) {
  const { requests, totalTokens, costUsd, pricedRequests, unpricedModels, duplicates } = totals;
  const { products, skipped } = preview;
  const first = requests && dayKey(new Date(totals.firstAt), timezone);
  const last = requests && dayKey(new Date(totals.latestAt), timezone);
  const notes = [
    duplicates && tx('xaiDuplicates', { n: fmtInt(duplicates) }),
    skipped.empty && tx('xaiEmpty', { n: fmtInt(skipped.empty) }),
    skipped.invalid && tx('xaiInvalidRows', { n: fmtInt(skipped.invalid) }),
    skipped.unsupported && tx('xaiUnsupported', { n: fmtInt(skipped.unsupported) }),
  ].filter(Boolean);
  return <>
    {products.length > 1 ? <details className="xai-scope">
      <summary>{tx('xaiScope', { n: selected.length, total: products.length })}</summary>
      <div className="xai-options">{products.map(({ id }) =>
        <label key={id}><input type="checkbox" checked={selected.includes(id)} disabled={busy}
          onChange={(event) => setSelected(event.target.checked ? [...selected, id] : selected.filter((key) => key !== id))} />
          {productNames[id]}</label>)}</div>
    </details> : null}
    <div aria-live="polite">
      {requests ? <>
        <dl className="readouts xai-stats">
          <Stat size="sm" label={tx('xaiNew')} value={fmtInt(requests)} />
          <Stat size="sm" label={tx('colTokens')} value={fmtInt(totalTokens)} />
          <Stat size="sm" label={tx('kpiCost')} textValue={!pricedRequests}
            value={pricedRequests ? fmtCost(costUsd) : tx('rowUnpriced')} />
        </dl>
        <div className="label">{first === last ? first : first + ' – ' + last} · {timezone}</div>
        {unpricedModels.length ? <p className="xai-unpriced">{tx('xaiUnpriced', {
          n: fmtInt(requests - pricedRequests), models: unpricedModels.join(', '),
        })}</p> : null}
      </> : <p>{tx(!products.length ? 'xaiNoUsage' : !selected.length ? 'xaiChooseScope' : 'xaiNoNew')}</p>}
      {notes.length ? <p className="dialog-note">{tx('xaiSkipped', { reasons: notes.join(' · ') })}</p> : null}
    </div>
    {requests && (selected.includes('grok-bot') || selected.includes('grok-build')) ? <p className="dialog-note">
      {selected.includes('grok-bot') ? coded(tx('xaiBotRate')) : null}{' '}
      {selected.includes('grok-build') ? coded(tx('xaiBuildRate')) : null}
    </p> : null}
  </>;
}

export default function XaiImport({ tx, timezone, onClose, onImported }) {
  const dialog = useRef(null), input = useRef(null), request = useRef(null);
  const title = useId(), description = useId();
  const [file, setFile] = useState(null);
  const [preview, setPreview] = useState(null);
  const [selected, setSelected] = useState([]);
  const [phase, setPhase] = useState(null);
  const [error, setError] = useState(null);
  const saving = phase === 'import';
  const totals = xaiSelection(preview?.products ?? [], selected);
  // Close while the dialog is still attached so the browser restores focus
  // to the button that opened it on Escape or cancellation.
  useLayoutEffect(() => {
    const node = dialog.current;
    node.showModal();
    return () => { request.current?.abort(); node.close(); };
  }, []);

  async function submit(csv, previewOnly) {
    if (!csv || phase) return;
    setError(null);
    if (previewOnly) {
      setFile(csv);
      setPreview(null);
      setSelected([]);
      if (csv.size > 32 * 1024 * 1024) { setError('xaiTooLarge'); return; }
    }
    setPhase(previewOnly ? 'preview' : 'import');
    const controller = new AbortController();
    request.current = controller;
    try {
      const query = new URLSearchParams(previewOnly ? { preview: '1' } : { products: selected.join(',') });
      const res = await fetch('/api/import/xai?' + query, {
        method: 'POST', body: csv, headers: { 'content-type': 'text/csv' }, cache: 'no-store', signal: controller.signal,
      });
      const result = await res.json();
      if (!res.ok) {
        setError(result.code === 'BAD_XAI_CSV' ? 'xaiInvalidFile' : result.code === 'XAI_TOO_LARGE' ? 'xaiTooLarge' : 'xaiFailed');
      } else if (previewOnly) {
        setSelected(result.products.map(({ id }) => id));
        setPreview(result);
      } else onImported(result);
    } catch {
      if (!controller.signal.aborted) setError('xaiFailed');
    } finally {
      setPhase(null);
    }
  }

  return <dialog ref={dialog} className="dialog plate xai-dialog" aria-labelledby={title} aria-describedby={description}
    aria-busy={Boolean(phase)} onCancel={(event) => { event.preventDefault(); if (!saving) onClose(); }}>
    <div className="dialog-head">
      <FileUp size={20} aria-hidden="true" /><h2 id={title}>{tx('importXai')}</h2>
      <IconButton label={tx('databaseCancel')} disabled={saving} onClick={onClose}><X /></IconButton>
    </div>
    <p id={description}>{tx('xaiDescription')}</p>
    <input hidden ref={input} type="file" accept=".csv,text/csv" onChange={(event) => {
      const csv = event.target.files?.[0];
      event.target.value = '';
      void submit(csv, true);
    }} />
    <div className="xai-file">
      <FileSpreadsheet size={22} aria-hidden="true" />
      <div><strong className={file ? 'is-mono' : undefined}>{file ? file.name : tx('xaiFormat')}</strong>
        <span className="label">{file ? fmtBytes(file.size) : 'UTF-8 · ≤ 32 MB'}</span></div>
      <Button size="sm" disabled={saving} loading={phase === 'preview'} onClick={() => input.current.click()}>
        {tx(phase === 'preview' ? 'xaiPreviewing' : file ? 'xaiReplace' : 'xaiChooseFile')}
      </Button>
    </div>
    {preview ? <Preview preview={preview} selected={selected} setSelected={setSelected}
      totals={totals} busy={saving} timezone={timezone} tx={tx} /> : null}
    {error ? <p className="error-text" role="alert">{tx(error)}</p> : null}
    {!preview ? <p className="dialog-note">{tx('xaiPrivacy')}</p> : null}
    <div className="dialog-actions">
      <Button disabled={saving} onClick={onClose}>{tx('databaseCancel')}</Button>
      <Button variant="primary" loading={saving} disabled={!totals.requests} onClick={() => void submit(file, false)}>
        {tx(saving ? 'xaiImporting' : 'xaiConfirm')}
      </Button>
    </div>
  </dialog>;
}
