import { useRef, useState } from 'react';
import { requestStudioEdit } from '../../api/studio.js';
import { prepareStudioPlan, studioEditContext } from './studio-assistant-plan.js';
import './studio-edit-assistant.css';

export default function StudioEditAssistant({ present, assets, selectedId, jobs, busy, onApply, onScan }) {
  const [request, setRequest] = useState('');
  const [messages, setMessages] = useState([]);
  const [proposal, setProposal] = useState(null);
  const [scan, setScan] = useState(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const [rights, setRights] = useState(false);
  const lock = useRef(false);
  const analysis = jobs.find(job => job.id === scan?.id);
  const result = analysis?.state === 'completed' && analysis.result?.sourceId === scan?.sourceId
    ? analysis.result : undefined;
  const stale = proposal && (proposal.base !== present || proposal.contextKey !==
    JSON.stringify(studioEditContext(present, assets, selectedId, proposal.usesMoments ? result : undefined).context));
  const scanInProgress = scan && !['completed', 'failed', 'cancelled'].includes(analysis?.state);

  function addMessage(role, text) {
    setMessages(previous => [...previous, { role, text }].slice(-12));
  }

  async function ask(text, followUp = false) {
    if (!text.trim() || lock.current || busy) return;
    lock.current = true;
    setWorking(true);
    setError('');
    setProposal(null);
    setRights(false);
    if (!followUp) {
      addMessage('user', text);
      setRequest('');
    }
    try {
      const references = studioEditContext(present, assets, selectedId, followUp ? result : undefined);
      const contextKey = JSON.stringify(references.context);
      const recent = messages.slice(-4).map(item => ({ ...item, text: item.text.slice(0, 240) }));
      const plan = await requestStudioEdit({ message: text, context: references.context, recent });
      const prepared = plan.actions.length ? prepareStudioPlan(present, references, plan.actions) : null;
      addMessage('assistant', plan.message);
      if (prepared) setProposal({ ...prepared, base: present, contextKey, request: text, usesMoments: followUp });
    } catch (caught) {
      if (!followUp) setRequest(current => current || text);
      setError(caught.message || 'Could not plan the edit.');
    } finally {
      lock.current = false;
      setWorking(false);
    }
  }

  async function approve() {
    if (!proposal || stale || busy || lock.current) return;
    if (!proposal.scan) {
      onApply(proposal.present);
      setProposal(null);
      addMessage('assistant', 'Applied to the timeline. Use Undo to revert this edit.');
      return;
    }
    if (!rights) return;
    lock.current = true;
    setWorking(true);
    setError('');
    try {
      const id = await onScan({ ...proposal.scan, rightsConfirmed: true });
      if (id) {
        setScan({ id, sourceId: proposal.scan.sourceId, request: proposal.request });
        setProposal(null);
        addMessage('assistant', 'Highlight scan queued.');
      }
    } finally {
      lock.current = false;
      setWorking(false);
    }
  }

  return <details className="studio-notification studio-edit-assistant">
    <summary>Edit with AI</summary>
    <div className="studio-edit-assistant-content studio-tool-stack">
      <p className="studio-muted">Ask for cuts, ranking titles, a Studio mode switch, or highlights. The configured free AI models receive your request and timeline metadata.</p>
      {messages.length > 0 && <div className="studio-edit-assistant-messages" role="log" aria-label="Studio edit chat">
        {messages.map((item, index) => <p key={index}><strong>{item.role === 'user' ? 'You' : 'Studio'}</strong> {item.text}</p>)}
      </div>}
      {error && <p className="studio-error" role="alert">{error}</p>}
      {scanInProgress && <p role="status">Finding speech highlights… {analysis?.progress || 0}%</p>}
      {analysis?.state === 'failed' && <p role="alert">{analysis.result?.diagnostic?.detail || 'Highlight scan failed.'}</p>}
      {analysis?.state === 'cancelled' && <p role="status">Highlight scan cancelled.</p>}
      {result && <div className="studio-tool-stack">
        <p>{result.candidates?.length || 0} highlights found.</p>
        {!!result.candidates?.length && <button className="studio-button" disabled={working || busy}
          onClick={() => ask(scan.request, true)}>Plan edits from highlights</button>}
        {!!result.candidates?.length && <small>This sends candidate ranges and short descriptions to the configured AI models.</small>}
      </div>}
      {proposal && <section className="studio-tool-stack" aria-label="Proposed Studio edit">
        <ul>{proposal.changes.map((change, index) => <li key={index}>{change}</li>)}</ul>
        {proposal.independentTracks && <p>Unlinked audio and overlays keep their timeline positions. Review their timing after applying.</p>}
        {stale && <p role="status">Studio changed. Request an updated proposal before applying.</p>}
        {proposal.scan && <label className="studio-check">
          <input type="checkbox" checked={rights} onChange={event => setRights(event.target.checked)}/>
          I have permission to analyze this footage.
        </label>}
        <div className="studio-tool-actions">
          <button className="studio-button studio-primary" disabled={working || busy || stale || (proposal.scan && !rights)} onClick={approve}>
            {proposal.scan ? 'Run highlight scan' : 'Apply edits'}
          </button>
          <button className="studio-button" disabled={working} onClick={() => setProposal(null)}>Dismiss</button>
        </div>
      </section>}
      <form className="studio-tool-stack" onSubmit={event => { event.preventDefault(); ask(request); }}>
        <label>Editing instruction
          <textarea className="studio-input" rows={3} maxLength={1000} value={request} onChange={event => setRequest(event.target.value)}
            placeholder="Trim the first two seconds from #3 and call it The Last-Second Save." />
        </label>
        <button className="studio-button" disabled={!request.trim() || working || busy}>{working ? 'Working…' : 'Plan edit'}</button>
      </form>
    </div>
  </details>;
}
