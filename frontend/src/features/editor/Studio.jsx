import { syncCaptions, detachRetimed } from './caption-timing.js';
import { useEffect, useMemo, useRef, useState } from 'react';
import StudioLayout from '../../layouts/StudioLayout.jsx';
import { useSearchParams, useLocation } from 'react-router-dom';
import StudioToolbar, { MODES } from './StudioToolbar.jsx';
import MediaPanel from './MediaPanel.jsx';
import VideoPreview from './VideoPreview.jsx';
import InspectorPanel from './InspectorPanel.jsx';
import Timeline from './Timeline.jsx';
import ClipDialog from './ClipDialog.jsx';
import ProjectDetailsDialog from '../projects/ProjectDetailsDialog.jsx';
import './studio.css';
import { createProject, loadProject, saveProject, uploadAsset, startJob, getJob, cancelJob, downloadVoiceover } from '../../api/studio.js';
import ClippingTools from './ClippingTools.jsx';
import RankingTools from './RankingTools.jsx';
import StudioEditAssistant from './StudioEditAssistant.jsx';
import { commitStudioHistory, undoStudioHistory, redoStudioHistory } from './studio-history.js';
import { applyRankingRecommendations } from './ranking-recommendations.js';
import { MAX_SOURCE_SECONDS, MAX_SOURCE_BYTES, MAX_TIMELINE_SECONDS, MAX_RANKS, clipDuration, timelineDuration, normalizeRanks, assignRank, orderRanks, locateTimelinePosition, splitBoundary, splitVideoClip } from './studio-tools.js';

const initialDesign = {
  ratio: '9:16', fit: 'contain', background: '#10151d', title: '', caption: '',
  fontSize: 48, textColor: '#ffffff', watermark: '', volume: 100, muted: false
};

function getDuration(url, kind) {
  return new Promise((resolve, reject) => {
    const media = document.createElement(kind === 'audio' ? 'audio' : 'video');
    function finish(error) {
      clearTimeout(timer);
      const duration = media.duration;
      media.onloadedmetadata = null;
      media.onerror = null;
      media.removeAttribute('src');
      media.load();
      if (error || !Number.isFinite(duration) || duration <= 0) reject(new Error('Unsupported video'));
      else resolve(duration);
    }
    const timer = setTimeout(() => finish(true), 10000);
    media.preload = 'metadata';
    media.onloadedmetadata = () => finish(false);
    media.onerror = () => finish(true);
    media.src = url;
  });
}

function newClip(asset) {
  return { id: crypto.randomUUID(), assetId: asset.id, start: 0, end: asset.duration };
}

export default function Studio() {
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const initialPlan = !params.get('project') ? location.state : null;
  const [name, setName] = useState(initialPlan?.name?.slice(0,80) || 'Untitled project');
  const [folder, setFolder] = useState('');
  const [projectDetailsDialog, setProjectDetailsDialog] = useState(null);
  const detailsResolver = useRef(null);
  const [projectId, setProjectId] = useState(params.get('project'));
  const [loading, setLoading] = useState(Boolean(params.get('project')));
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedSnapshot, setSavedSnapshot] = useState('');
  const [job, setJob] = useState(null);
  const [resolution, setResolution] = useState(1080);
  const [jobs, setJobs] = useState([]);
  const [dialog, setDialog] = useState(null);
  const [notice, setNotice] = useState('');
  const downloaded = useRef(null);
  const voiceoverImportJob = useRef(null);
  const rankingVoiceoverPending = useRef(false);
  const saveLock = useRef(false);
  const [processing, setProcessing] = useState(false);
  const [initialMode] = useState(() => MODES.includes(params.get('mode')) ? params.get('mode') : MODES[0]);
  const [assets, setAssets] = useState([]);
  const [history, setHistory] = useState({ past: [], present: { clips: [], tracks: [], title: initialDesign.title, mode: initialMode }, future: [] });
  const [selectedId, setSelectedId] = useState(null);
  const [position, setPosition] = useState(0);
  const [seekRequest, setSeekRequest] = useState(null);
  const [researchBrief, setResearchBrief] = useState(initialPlan?.researchBrief?.slice(0, 20000) || '');
  const [script, setScript] = useState(initialPlan?.script?.slice(0,20000) || '');
  const [designSettings, setDesignSettings] = useState(initialDesign);
  const design = useMemo(() => ({ ...designSettings, title: history.present.title }), [designSettings, history.present.title]);
  const designRef = useRef(design);
  designRef.current = design;
  // Title participates in the existing edit history; other design controls keep
  // their current behavior, so undoing a clip edit does not reset styling.
  function setDesign(update) {
    const previous = designRef.current;
    const next = typeof update === 'function' ? update(previous) : update;
    designRef.current = next;
    setDesignSettings(next);
    if (next.title !== previous.title) {
      setHistory(old => commitStudioHistory(old, { title: next.title }));
    }
  }
  const [error, setError] = useState('');
  const [importing, setImporting] = useState(false);
  const urls = useRef(new Set());
  const { clips, tracks, mode } = history.present;
  function setTracks(update) {
    setHistory(previous => {
      const current = previous.present;
      const next = update(current.tracks);
      const tracks = detachRetimed(current.tracks, next);
      return { past: [...previous.past, current].slice(-50),
        present: { ...current, tracks }, future: [] };
    });
  }
  const selected = clips.find(clip => clip.id === selectedId) || clips[0];
  const asset = assets.find(item => item.id === selected?.assetId);
  const selectedIndex = clips.findIndex(clip => clip.id === selected?.id);
  const duration = timelineDuration(clips);
  const absolutePosition = timelineDuration(clips.slice(0, Math.max(0, selectedIndex))) + position / (selected?.speed || 1);
  const snapshot = { name, folder, mode, script, researchBrief, design, clips, tracks, assets: assets.map(({ id, name, kind, duration, license, sourceNote }) => ({ id, name, kind, duration, license, sourceNote })) };
  const serialized = JSON.stringify(snapshot);
  const hasDraft = savedSnapshot ? serialized !== savedSnapshot : tracks.length > 0 || assets.length > 0 || script !== '' || researchBrief !== '' || name !== 'Untitled project' || folder !== '' ||
    mode !== initialMode || Object.keys(initialDesign).some(key => design[key] !== initialDesign[key]);

  useEffect(() => {
    if (!projectId) return;
    let active = true;
    loadProject(projectId).then(doc => {
      if (!active) return;
      const { assets: loaded, jobs, ...data } = doc;
      setName(data.name); setFolder(data.folder || ''); setScript(data.script); setResearchBrief(data.researchBrief || ''); setDesignSettings(data.design);
      const loadedClips = normalizeRanks(data.clips);
      setHistory({ past: [], present: { clips: loadedClips, tracks: data.tracks, title: data.design.title, mode: data.mode }, future: [] });
      setAssets(loaded);
      setSavedSnapshot(JSON.stringify({ name: data.name, folder: data.folder || '', mode: data.mode, script: data.script, researchBrief: data.researchBrief || '',
        design: data.design, clips: loadedClips, tracks: data.tracks,
        assets: loaded.map(({ id, name, kind, duration, license, sourceNote }) => ({ id, name, kind, duration, license, sourceNote })) }));
      if (jobs?.length) { setJobs(jobs); setJob(jobs.find(j => ['waiting','active'].includes(j.state)) || jobs[0]); }
    }).catch(e => { if (active) { setError(e.message); setLoadFailed(true); } }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
    // Only load the project identified when Studio first opens.
  }, []);
  useEffect(() => {
    if (!job?.id || !projectId) return;
    let stopped = false;
    let timer;
    async function poll() {
      try {
        const next = await getJob(projectId, job.id);
        if (stopped) return;
        setJob(next);
        setJobs(previous => [next, ...previous.filter(j => j.id !== next.id)].slice(0,20));
        if (!['completed', 'failed', 'cancelled'].includes(next.state)) timer = setTimeout(poll, 3000);
      } catch (e) { if (!stopped) { setError(e.message); timer = setTimeout(poll, 5000); } }
    }
    poll();
    return () => { stopped = true; clearTimeout(timer); };
  }, [job?.id, projectId]);

  useEffect(() => {
    if(job?.kind!=='proxy'||job.state!=='completed'||!projectId)return;
    loadProject(projectId).then(data=>setAssets(previous=>previous.map(a=>({...a,proxyUrl:data.assets.find(item=>item.id===a.id)?.proxyUrl||a.proxyUrl})))).catch(e=>setError(e.message));
  },[job?.id,job?.state,projectId]);

  useEffect(() => {
    if (job?.kind === 'voiceover' && ['failed', 'cancelled'].includes(job.state)) {
      rankingVoiceoverPending.current = false;
      return;
    }
    if (job?.kind !== 'voiceover' || job.state !== 'completed' || !projectId ||
        voiceoverImportJob.current === job.id) return;
    voiceoverImportJob.current = job.id;
    (async () => {
      const audio = await downloadVoiceover(projectId, job.id);
      const file = new File([audio], 'momentgrid-voiceover.wav', { type: 'audio/wav' });
      const imported = await importFiles([file]);
      if (!imported?.added || !imported.assets?.[0]) throw new Error('The generated voiceover could not be added. Check the media library limit.');
      if (rankingVoiceoverPending.current) {
        const voiceAsset = imported.assets[0];
        if (duration <= 0 || tracks.length >= 1000) throw new Error('No available timeline space for the generated voiceover.');
        const voiceTrack = {
          id: crypto.randomUUID(), kind: 'Voiceover', assetId: voiceAsset.id,
          start: 0, end: Math.min(duration, voiceAsset.duration), offset: 0, volume: 100
        };
        const words = (job.result?.segments || []).flatMap(segment => segment.words || []);
        const timedWords = words.filter(word => typeof word.text === 'string' && word.text.trim() &&
          Number.isFinite(word.start) && Number.isFinite(word.end) && word.end > word.start && word.start < duration);
        const captionLimit = Math.max(0, 999 - tracks.length);
        const captionTracks = timedWords.slice(0, captionLimit)
          .map(word => ({
            id: crypto.randomUUID(), kind: 'Captions', sourceJob: job.id,
            text: word.text.trim().slice(0, 180), start: Math.max(0, word.start),
            end: Math.min(duration, word.end)
          }))
          .filter(track => track.end > track.start);
        setTracks(previous => [...previous, voiceTrack, ...captionTracks]);
        rankingVoiceoverPending.current = false;
        const overrun = voiceAsset.duration > duration + 0.1;
        const captionNotice = job.result?.captionWarning
          ? ' ' + job.result.captionWarning
          : !captionTracks.length
            ? ' No word-level captions were added; check the local Whisper model.'
            : captionTracks.length < timedWords.length
              ? ' Captions were added up to the Studio track limit.'
              : ' Word-by-word captions were added from local Whisper timestamps.';
        setNotice('Piper voiceover and captions were added to the editable timeline.' +
          (overrun ? ' Narration is longer than the video timeline and will be cut off; extend the video or shorten the script before export.' : '') +
          captionNotice);
      } else {
        setNotice('English voiceover generated and added to your media library.');
      }
    })().catch(e => {
      rankingVoiceoverPending.current = false;
      voiceoverImportJob.current = null;
      setError(e.message);
    });
  }, [job?.id, job?.kind, job?.state, projectId]);

  useEffect(() => {
    if (!projectId || loadFailed) return;
    const timer = setInterval(() => {
      loadProject(projectId).then(data => {
        setAssets(previous => previous.map(a => a.file ? a : { ...a, url: data.assets.find(item => item.id === a.id)?.url || a.url, proxyUrl:data.assets.find(item=>item.id===a.id)?.proxyUrl||a.proxyUrl }));
      }).catch(e => setError(e.message));
    }, 12 * 60 * 1000);
    return () => clearInterval(timer);
  }, [projectId, loadFailed]);

  function finishProjectDetails(details) {
    const resolve = detailsResolver.current;
    detailsResolver.current = null;
    setProjectDetailsDialog(null);
    resolve?.(details);
  }

  function askProjectDetails() {
    return new Promise(resolve => {
      detailsResolver.current = resolve;
      setProjectDetailsDialog({ name, folder });
    });
  }

  useEffect(() => () => { detailsResolver.current?.(null); detailsResolver.current = null; }, []);

  async function persist(explicitSave = false) {
    if (loadFailed) throw new Error('Reload the project before saving.');
    if (loading || saving || importing || saveLock.current) throw new Error('Wait for the current operation.');
    saveLock.current = true;
    setSaving(true);
    setError('');
    try {
      let id = projectId;
      let nextSnapshot = snapshot;
      if (explicitSave || !id) {
        const details = await askProjectDetails();
        if (!details) return null;
        nextSnapshot = { ...snapshot, ...details };
        setName(details.name);
        setFolder(details.folder);
      }
      if (!id) {
        const created = await createProject({ ...nextSnapshot, assets: [], clips: [], tracks: [] });
        id = created.id;
        setProjectId(id);
        setParams(previous => { const next = new URLSearchParams(previous); next.set('project', id); return next; }, { replace: true });
      }
      for (const asset of assets) if (asset.file && !asset.uploaded) {
        await uploadAsset(id, asset);
        setAssets(previous => previous.map(a => a.id === asset.id ? { ...a, uploaded: true } : a));
      }
      await saveProject(id, nextSnapshot);
      setSavedSnapshot(JSON.stringify(nextSnapshot));
      if (explicitSave) setNotice('Project saved in Projects' + (nextSnapshot.folder ? ' / ' + nextSnapshot.folder : '') + '.');
      return id;
    } finally { saveLock.current = false; setSaving(false); }
  }

  useEffect(() => {
    // Autosave metadata only after the first explicit save; new media needs explicit Save.
    if (!savedSnapshot || !hasDraft || loading || loadFailed || saving || importing ||
        assets.some(a => a.file && !a.uploaded)) return;
    const timer = setTimeout(() => {
      if (saveLock.current) return;
      saveLock.current = true;
      setSaving(true);
      saveProject(projectId, snapshot).then(() => setSavedSnapshot(serialized)).catch(e => { setError(e.message); setSavedSnapshot(''); }).finally(() => { saveLock.current = false; setSaving(false); });
    }, 1600);
    return () => clearTimeout(timer);
  }, [serialized, savedSnapshot, saving, loading, importing, projectId]);

  async function cancel() {
    try {
      await cancelJob(projectId, job.id);
      setJob(previous => ({ ...previous, state: 'cancelled' }));
    } catch (e) { setError(e.message); }
  }

  async function submit(kind, settings = {}) {
    if (processing) return;
    setProcessing(true);
    try {
      const id = await persist();
      if (!id) return;
      const result = await startJob(id, { kind, clipId: selected?.id, resolution, ...settings });
      const next = { id: result.id, kind, state: 'waiting', progress: 0 };
      setJob(next); setJobs(previous => [next, ...previous]);
      return next.id;
    } catch (e) { setError(e.message); }
    finally { setProcessing(false); }
  }

  function applyTranscript() {
    const original = job?.result?.clip;
    const index = clips.findIndex(c => c.id === original?.id && c.start === original.start && c.end === original.end);
    if (index === -1) { setError('The transcribed clip has changed. Transcribe it again.'); return; }
    const words = job.result.segments.flatMap(segment => segment.words);
    const linked = words.filter(w => w.text && Number.isFinite(w.start) && Number.isFinite(w.end))
      .map(w => ({ id: crypto.randomUUID(), kind: 'Captions', text: w.text, sourceJob: job.id,
        sourceClipId: original.id, sourceStart: original.start + Math.max(0, w.start),
        sourceEnd: Math.min(original.end, original.start + w.end) }));
    const mapped = syncCaptions(linked, clips);
    if (!mapped.length) { setError('No timed speech was found.'); return; }
    const kept = tracks.filter(t => t.sourceClipId !== original.id && (t.sourceClipId || t.sourceJob !== job.id));
    commitEdit({ clips, tracks: [...kept, ...mapped] });
  }

  useEffect(() => () => {
    urls.current.forEach(url => URL.revokeObjectURL(url));
    urls.current.clear();
  }, []);

  useEffect(() => {
    if (!hasDraft) return;
    const warn = event => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [hasDraft]);

  useEffect(() => {
    if (!selected) setPosition(0);
    else setPosition(value => Math.min(value, selected.end - selected.start));
  }, [selected?.id, selected?.start, selected?.end]);

  function commitEdit(present) {
    if (present.tracks.length > 1000) {
      setError('This edit exceeds the 1,000 track limit.');
      return;
    }
    setHistory(previous => commitStudioHistory(previous, present));
  }

  function editClips(transform, split) {
    const next = normalizeRanks(transform(normalizeRanks(clips)));
    commitEdit({ clips: next, tracks: syncCaptions(tracks, next, split) });
  }

  function undo() {
    setHistory(previous => {
      return undoStudioHistory(previous);
    });
  }

  function redo() {
    setHistory(previous => {
      return redoStudioHistory(previous);
    });
  }

  async function importFiles(files) {
    if (importing || loading || saving || loadFailed) return;
    setImporting(true);
    setError('');
    setNotice('');
    const added = [];
    const rejected = [];
    for (const file of files) {
      if (!file.type.startsWith('video/') && !file.type.startsWith('image/') && !file.type.startsWith('audio/')) {
        rejected.push(file.name);
        continue;
      }
      if (assets.length + added.length >= 30) { rejected.push(file.name); continue; }
      const url = URL.createObjectURL(file);
      urls.current.add(url);
      try {
        const kind = file.type.split('/')[0];
        const duration = kind === 'image' ? 5 : await getDuration(url, kind);
        if (file.size > MAX_SOURCE_BYTES || duration > MAX_SOURCE_SECONDS || file.type === 'image/svg+xml') throw new Error('Media exceeds limits');
        added.push({ id: crypto.randomUUID(), name: file.name, kind, url, duration, file });
      } catch {
        URL.revokeObjectURL(url);
        urls.current.delete(url);
        rejected.push(file.name);
      }
    }
    setAssets(previous => [...previous, ...added]);
    if (added.length) {
      const imported = [];
      let remaining = MAX_TIMELINE_SECONDS - duration;
      for (const a of added.filter(a => a.kind !== 'audio')) {
        if (clips.length + imported.length >= 100 || a.duration > remaining || (mode === 'Ranking Videos' && clips.length + imported.length >= MAX_RANKS)) continue;
        imported.push(newClip(a)); remaining -= a.duration;
      }
      if (imported.length) {
        setHistory(previous => ({
          past: [...previous.past, previous.present].slice(-50),
          present: { ...previous.present, clips: normalizeRanks([...previous.present.clips, ...imported]) },
          future: []
        }));
      }
      if (imported.length) selectClip(imported[0].id);
      if (imported.length < added.filter(a => a.kind !== 'audio').length) {
        setNotice('Media imported. For sources that exceed available timeline space, use Clipping to select a shorter range.');
      }
    }
    if (rejected.length) setError('Could not import (supported media, 400 MB and 4-hour source limits): ' + rejected.join(', '));
    setImporting(false);
    return { added: added.length, rejected, assets: added };
  }

  function addVoiceoverAsset(id, sourceOverride = null, startAtZero = false) {
    const source = sourceOverride || assets.find(item => item.id === id && item.kind === 'audio');
    if (!source || source.kind !== 'audio') return;
    if (duration <= 0) {
      setError('Add a video or image to the timeline before adding a voiceover.');
      return;
    }
    const start = startAtZero ? 0 : Math.min(absolutePosition, Math.max(0, duration - 0.01));
    const end = Math.min(duration, start + source.duration);
    if (end - start < 0.01) {
      setError('There is no available timeline space for this voiceover.');
      return;
    }
    setTracks(previous => [...previous, {
      id: crypto.randomUUID(), kind: 'Voiceover', assetId: source.id,
      start, end, offset: 0, volume: 100
    }]);
    setError('');
  }

  function addClip(id) {
    const source = assets.find(item => item.id === id);
    if (!source) return;
    if (source.kind === 'audio') {
      if (duration <= 0) { setError('Add a video or image before adding audio.'); return; }
      setTracks(previous => [...previous, { id: crypto.randomUUID(), kind: 'Audio', assetId: source.id, start: 0, end: Math.min(source.duration, duration), offset: 0, volume: 100 }]);
      return;
    }
    if (clips.length >= 100 || source.duration + duration > MAX_TIMELINE_SECONDS || (mode === 'Ranking Videos' && clips.length >= MAX_RANKS)) { setError('Choose a shorter source range in Clipping, or free timeline space.'); return; }
    const clip = newClip(source);
    editClips(previous => [...previous, clip]);
    selectClip(clip.id);
  }

  function selectClip(id) {
    setSelectedId(id);
    setPosition(0);
    setSeekRequest({ id, position: 0 });
  }

  function moveClip(direction) {
    const nextIndex = selectedIndex + direction;
    if (nextIndex < 0 || nextIndex >= clips.length || !selected) return;
    editClips(previous => {
      const next = [...previous];
      [next[selectedIndex], next[nextIndex]] = [next[nextIndex], next[selectedIndex]];
      return next;
    });
  }

  function removeClip() {
    if (!selected) return;
    editClips(previous => previous.filter(clip => clip.id !== selected.id));
    selectClip(clips[selectedIndex + 1]?.id || clips[selectedIndex - 1]?.id || null);
  }

  function updateClip(key, value) {
    if (!selected || !asset || !Number.isFinite(value)) return;
    const start = key === 'start' ? Math.max(0, Math.min(selected.end - 0.1, value)) : selected.start;
    const end = key === 'end' ? Math.min(asset.duration, Math.max(start + 0.1, value)) : selected.end;
    if (start < 0 || end <= start) return;
    if (duration - clipDuration(selected) + (end-start)/(selected.speed || 1) > MAX_TIMELINE_SECONDS) { setError('Timeline limit is 10 minutes.'); return; }
    editClips(previous => previous.map(clip => clip.id === selected.id ? { ...clip, start, end } : clip));
    setPosition(Math.min(position, end - start));
  }

  const canSplit = asset?.kind === 'video' && selected && selected.end - selected.start >= 0.02 &&
    clips.length < (mode === 'Ranking Videos' ? MAX_RANKS : 100);
  function splitClip(at = position) {
    if (!canSplit) return;
    const pair = splitVideoClip(selected, at, crypto.randomUUID());
    if (!pair) {
      setDialog({ kind: 'split', clipId: selected.id, position: (selected.end - selected.start) / 2 });
      return;
    }
    editClips(previous => previous.flatMap(clip => clip.id === selected.id ? pair : [clip]), pair);
    selectClip(pair[1].id);
    setDialog(null);
  }

  function seekTimeline(time) {
    const target = locateTimelinePosition(clips, time);
    if (!target) return;
    setSelectedId(target.id);
    setPosition(target.position);
    setSeekRequest({ ...target, scrub: true });
  }

  function openDownload() {
    if (selected && !busy) setDialog({ kind: 'download', clipId: selected.id, resolution, format: 'mp4' });
  }

  async function downloadSelected() {
    if (!dialog || busy || !clips.some(c => c.id === dialog.clipId)) return;
    const id = await submit('extract', { clipIds: [dialog.clipId], resolution: dialog.resolution, format: dialog.format });
    if (id) setDialog(previous => previous ? { ...previous, jobId: id } : previous);
  }

  useEffect(() => {
    if (!dialog?.jobId || job?.id !== dialog.jobId || job.state !== 'completed' || downloaded.current === job.id) return;
    const file = job.downloads?.find(item => item.id === dialog.clipId);
    if (!file?.url) return;
    downloaded.current = job.id;
    const link = document.createElement('a');
    link.href = file.url;
    link.download = 'momentgrid-clip.' + (file.format || 'mp4');
    document.body.appendChild(link);
    link.click();
    link.remove();
  }, [dialog, job]);

  function onLeave(event) {
    if (hasDraft && !window.confirm('Your changes are not saved. Leave Studio and discard them?')) event.preventDefault();
  }

  function patchClip(id, patch) {
    const item = clips.find(c => c.id === id);
    if (!item) return;
    if (duration - clipDuration(item) + clipDuration({ ...item, ...patch }) > MAX_TIMELINE_SECONDS) { setError('Timeline limit is 10 minutes.'); return; }
    editClips(previous => previous.map(c => c.id === id ? { ...c, ...patch } : c));
  }

  function setCreationMode(next) {
    if (next === 'Ranking Videos' && clips.length > MAX_RANKS) { setError('Ranking Studio supports up to 20 clips.'); return false; }
    if (next !== mode) commitEdit({ clips, tracks, mode: next });
    return true;
  }

  function addRanges(id, ranges, label) {
    const source = assets.find(a => a.id === id && a.kind === 'video');
    if (!source || !ranges.length || ranges.some(r => !Number.isFinite(r.start) || !Number.isFinite(r.end) || r.start < 0 || r.end > source.duration + 0.001 || r.end-r.start < 0.1)) { setError('Invalid source range.'); return false; }
    const added = ranges.map((range, i) => ({ ...newClip(source), start: range.start, end: Math.min(range.end, source.duration), ...(Number.isFinite(range.cropX) && Number.isFinite(range.cropY) ? { fit: 'cover', cropX: range.cropX, cropY: range.cropY } : {}), label: label ? (ranges.length === 1 ? label : label.slice(0, 55) + ' ' + (i+1)) : 'Clip ' + (clips.length+i+1) }));
    if (mode === 'Ranking Videos' && clips.length + added.length > MAX_RANKS) { setError('Ranking Studio supports up to 20 clips.'); return false; }
    if (clips.length + added.length > 100 || duration + timelineDuration(added) > MAX_TIMELINE_SECONDS) { setError('Timeline limit: 100 clips and 10 minutes. Select shorter ranges.'); return false; }
    editClips(previous => [...previous, ...added]);
    selectClip(added[0].id);
    setError('');
    return true;
  }

  function reorder(fromId, toId) {
    editClips(previous => {
      const next = [...previous];
      const from = next.findIndex(c => c.id === fromId);
      const to = next.findIndex(c => c.id === toId);
      if (from < 0 || to < 0) return next;
      const [item] = next.splice(from, 1);
      next.splice(to, 0, item);
      return next;
    });
  }

  function rankSelected(ids) {
    if (ids.length !== clips.length && !window.confirm('Use only the selected clips in this ranking? Other clips remain in the media library. Undo can restore the previous timeline.')) return;
    if (tracks.some(t => !t.sourceClipId) && !window.confirm('Independent timed tracks are project-relative. Review their positions after changing playback order. Continue?')) return;
    const next = normalizeRanks(clips.filter(c => ids.includes(c.id)).map(c => ({ ...c, role: 'rank' })));
    if (next.length > MAX_RANKS) { setError('Ranking Studio supports up to 20 clips.'); return; }
    commitEdit({ clips: next, tracks: syncCaptions(tracks, next), mode: 'Ranking Videos' });
    selectClip(ids[0]);
  }

  async function refreshJob() {
    if (!job || !projectId) return;
    try { setJob(await getJob(projectId, job.id)); } catch (e) { setError(e.message); }
  }

  function applyRecommendations(result, selection) {
    try {
      const { timingChanged, independentTracks, outsideTimeline, ...next } =
        applyRankingRecommendations(history.present, result, selection);
      if (independentTracks && !window.confirm('Independent audio and text tracks stay at their current project times.' +
          (outsideTimeline ? ' Some extend past the new timeline.' : '') + ' Review their timing after applying. Continue?')) return false;
      commitEdit(next);
      if (timingChanged) {
        setPosition(0);
        if (selected) setSeekRequest({ id: selected.id, position: 0 });
      }
      setNotice('Ranking recommendations applied. Undo or edit them before export.');
      setError('');
      return true;
    } catch (error) { setError(error.message); return false; }
  }

  function applyRankingCommentary(result) {
    const commentary = new Map((result?.clips || []).map(item => [item.clipId, item.commentary]));
    editClips(previous => previous.map(clip => commentary.has(clip.id)
      ? { ...clip, commentary: commentary.get(clip.id) }
      : clip));
    const narration = typeof result?.narrationText === 'string'
      ? result.narrationText.slice(0, 5000)
      : [result?.hook, ...(result?.clips || []).map(item => 'At number ' + item.rank + '. ' + item.commentary)].filter(Boolean).join(' ').slice(0, 5000);
    setScript(narration);
    setDesign(previous => {
      const next = {
        ...previous,
        requireNarration: true,
        title: previous.title?.trim() ? previous.title : (result?.hook || '').slice(0, 100)
      };
      if (previous.captions) next.captions = { ...previous.captions, enabled: true, grouping: 'word' };
      return next;
    });
    setNotice('Generated hook and per-clip commentary applied. Review the narration script before creating the voiceover.');
  }

  async function generateRankingVoiceover(text) {
    rankingVoiceoverPending.current = true;
    const id = await submit('voiceover', { text, transcribeCaptions: true });
    if (!id) rankingVoiceoverPending.current = false;
    return id;
  }

  function exportClips(ids) { submit('extract', { clipIds: ids }); }
  function exportCurrent() { if (mode === 'AI Clipping') openDownload(); else submit('render'); }
  const activeJob = job && !['completed', 'failed', 'cancelled'].includes(job.state);
  const busy = loadFailed || saving || loading || importing || processing || activeJob;
  useEffect(()=>{
    function shortcuts(event){
      if(event.target.closest?.('input,textarea,select,button,[contenteditable]') || event.altKey)return;
      if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='z'){
        event.preventDefault();if(event.shiftKey)redo();else undo();
      }
      if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='s'){
        event.preventDefault();if(!busy)persist(true).catch(e=>setError(e.message));
      }
      if(!event.ctrlKey&&!event.metaKey&&event.key.toLowerCase()==='s'&&canSplit){event.preventDefault();splitClip();}
    }
    window.addEventListener('keydown',shortcuts);
    return()=>window.removeEventListener('keydown',shortcuts);
  });
  return (
    <StudioLayout
      toolbar={<><StudioToolbar name={name} setName={setName} mode={mode} setMode={setCreationMode} clipCount={clips.length} duration={duration}
        canUndo={history.past.length > 0} canRedo={history.future.length > 0} onUndo={undo} onRedo={redo} onLeave={onLeave} saving={saving || loading || importing || loadFailed} saved={!hasDraft && Boolean(projectId)} onSave={() => persist(true).catch(e => setError(e.message))} onExport={exportCurrent} exportDisabled={!clips.length || busy}/>
        <StudioEditAssistant present={history.present} assets={assets} selectedId={selected?.id} jobs={jobs} busy={busy}
          onApply={next => {
            commitEdit(next);
            if (selected && !next.clips.some(clip => clip.id === selected.id)) selectClip(next.clips[0]?.id || null);
          }} onScan={settings => submit('moments', settings)}/>
        {researchBrief && <details className="studio-notification" style={{ display: 'block' }}>
          <summary>Research brief</summary>
          <p>Reference only. Review originality and rights before importing media. This is not narration.</p>
          <textarea className="studio-input" rows={5} maxLength={20000} value={researchBrief} onChange={event => setResearchBrief(event.target.value)} aria-label="Research brief"/>
        </details>}
        {(error || notice || importing || loading) && <div className="studio-notification" role={error ? 'alert' : 'status'}>{error || (loading ? 'Loading project…' : importing ? 'Reading local media…' : notice)}{(error || notice) && <button className="studio-button studio-icon-button" onClick={() => { setError(''); setNotice(''); }} aria-label="Dismiss message">×</button>}</div>}</>}
      library={tool => <MediaPanel requestedTool={tool} assets={assets} onProxy={sourceId=>submit('proxy',{sourceId})} proxyBusy={busy} onAssetMetadata={(id,patch)=>setAssets(previous=>previous.map(asset=>asset.id===id?{...asset,...patch}:asset))} onImport={importFiles} onAdd={addClip} mode={mode} script={script} setScript={setScript} onError={setError}
        onGenerateVoiceover={() => submit('voiceover', { text: script })} onAddVoiceover={addVoiceoverAsset} voiceoverBusy={busy} voiceoverJob={job?.kind === 'voiceover' ? job : null}
        openClipping={() => setCreationMode('AI Clipping')} openRanking={() => setCreationMode('Ranking Videos')}
        clippingTools={<ClippingTools assets={assets} clips={clips} selectedId={selected?.id} onSelect={selectClip} onAddRanges={addRanges} onExport={exportClips} onRankSelected={rankSelected} onScenes={settings => submit('scenes', settings)} onMoments={settings => submit('moments', settings)} busy={busy} job={job} jobs={jobs} onCancel={cancel} onError={setError}/>}
        rankingTools={<RankingTools clips={clips} assets={assets} selectedId={selected?.id} onSelect={selectClip} onPatch={patchClip} onRank={(id, rank) => editClips(previous => assignRank(previous,id,rank))} onReorder={reorder} onOrder={direction => editClips(previous => orderRanks(previous,direction))} design={design} setDesign={setDesign} duration={duration} job={job} busy={busy} voiceoverBusy={busy} script={script} setScript={setScript} onGenerateCommentary={settings => submit('ranking-commentary', settings)} analysisJob={jobs.find(item => item.kind === 'ranking-analysis')} onAnalyze={settings => submit('ranking-analysis', settings)} onApplyRecommendations={applyRecommendations} onApplyCommentary={applyRankingCommentary} onGenerateVoiceover={generateRankingVoiceover}/>}/>}
      preview={<VideoPreview patchClip={patchClip} clips={clips} tracks={tracks} assets={assets} absolutePosition={absolutePosition} asset={asset} clip={selected} position={position} onPosition={setPosition} seekRequest={seekRequest} design={design} setDesign={setDesign} mode={mode} rank={selectedIndex} count={clips.length}
        onPrevious={() => clips[selectedIndex - 1] && selectClip(clips[selectedIndex - 1].id)}
        onNext={() => clips[selectedIndex + 1] && selectClip(clips[selectedIndex + 1].id)}/>}
      inspector={property => <InspectorPanel requestedProperty={property} projectId={projectId} asset={asset} clip={selected} updateClip={updateClip} patchClip={patchClip} mode={mode} design={design} setDesign={setDesign}
        resolution={resolution} setResolution={setResolution} onExport={exportCurrent} onDownload={openDownload} onTranscribe={() => submit('transcription')}
        busy={busy} job={job} jobs={jobs} onJobSelect={setJob} onRefreshJob={refreshJob} onApply={applyTranscript} onCancel={cancel}/>}
      timeline={<div className="studio-timeline-area"><Timeline clips={clips} assets={assets} selectedId={selected?.id} onSelect={id => { if (id !== selected?.id) selectClip(id); }} onMove={moveClip} onReorder={reorder} onRemove={removeClip} onSplit={() => splitClip()} canSplit={canSplit} onDownload={openDownload} downloadDisabled={busy} position={absolutePosition} onSeek={seekTimeline} caption={design.caption} ranking={mode === "Ranking Videos"} tracks={tracks} setTracks={setTracks} design={design} setDesign={setDesign} onUndo={undo} onRedo={redo} canUndo={history.past.length>0} canRedo={history.future.length>0}/>
        {projectDetailsDialog && <ProjectDetailsDialog initial={projectDetailsDialog}
          onConfirm={finishProjectDetails} onCancel={() => finishProjectDetails(null)}/>}
        {dialog && <ClipDialog dialog={dialog} setDialog={setDialog} clip={clips.find(c => c.id === dialog.clipId)}
          asset={assets.find(a => a.id === clips.find(c => c.id === dialog.clipId)?.assetId)}
          job={job?.id === dialog.jobId ? job : null} busy={processing || saving} error={error}
          onSplit={() => { if (selected?.id === dialog.clipId && splitBoundary(selected, dialog.position) !== null) splitClip(dialog.position); }}
          onDownload={downloadSelected} onRefresh={refreshJob} onCancel={cancel}/>}
      </div>}
    />
  );
}
