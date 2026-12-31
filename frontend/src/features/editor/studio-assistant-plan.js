import { syncCaptions } from './caption-timing.js';
import { clipDuration, locateTimelinePosition, MAX_RANKS, MAX_TIMELINE_SECONDS, normalizeRanks, splitVideoClip, timelineDuration } from './studio-tools.js';

const MODES = ['AI Clipping', 'Ranking Videos', 'Faceless Content', 'Manual Editing'];
const round = time => Math.round(time * 1000) / 1000;
const fail = message => { throw new Error(message); };

export function studioEditContext(present, assets, selectedId, result) {
  const sources = new Map(assets.map((asset, index) => ['A' + (index + 1), asset]));
  const clips = new Map(present.clips.map((clip, index) => ['C' + (index + 1), clip.id]));
  const moments = new Map((result?.candidates || []).slice(0, 20).map((candidate, index) =>
    ['M' + (index + 1), { ...candidate, assetId: result.sourceId }]));
  const sourceRefs = new Map([...sources].map(([ref, asset]) => [asset.id, ref]));
  let time = 0;
  const context = {
    mode: present.mode, title: present.title,
    selected: [...clips].find(([, id]) => id === selectedId)?.[0],
    sourceColumns: ['ref', 'filename', 'kind', 'duration'],
    sources: [...sources].map(([ref, asset]) => [ref, asset.name.slice(0, 60), asset.kind, round(asset.duration)]),
    clipColumns: ['ref', 'source', 'sourceIn', 'sourceOut', 'timelineIn', 'timelineOut', 'rank', 'role', 'label'],
    clips: present.clips.map((clip, index) => {
      const start = time;
      time += clipDuration(clip);
      return ['C' + (index + 1), sourceRefs.get(clip.assetId), round(clip.start), round(clip.end),
        round(start), round(time), clip.rank, clip.role, clip.label?.slice(0, 60)];
    }),
    momentColumns: ['ref', 'source', 'sourceIn', 'sourceOut', 'description'],
    moments: [...moments].map(([ref, item]) =>
      [ref, sourceRefs.get(item.assetId), round(item.start), round(item.end), (item.reason || item.text || '').slice(0, 90)])
  };
  // Preserve all clip references on long timelines. Shorten display text first.
  if (JSON.stringify(context).length > 7500) {
    context.clips = context.clips.map(row => [...row.slice(0, 8), row[8]?.slice(0, 18)]);
    context.moments = context.moments.map(row => [...row.slice(0, 4), row[4].slice(0, 36)]);
  }
  return { context, sources, clips, moments, assets };
}

function range(start, end, min, max, length = 0.01) {
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < min - 0.0005 || end > max + 0.0005 ||
      Math.min(max, end) - Math.max(min, start) < length - 1e-9) {
    fail('A proposed time range falls outside the clip or source. Check the timestamps and try again.');
  }
  return { start: Math.max(min, start), end: Math.min(max, end) };
}

function editText(value, max) {
  if (typeof value !== 'string' || value.length > max) fail('A proposed title or caption is too long.');
  return value.trim();
}

export function prepareStudioPlan(present, references, actions, makeId = () => crypto.randomUUID()) {
  if (!Array.isArray(actions) || !actions.length || actions.length > 20) fail('There are no valid edits to review.');
  const { assets, sources, moments } = references;
  const refs = new Map(references.clips);
  let { clips, tracks, title, mode } = present;
  const changes = [];
  const overlays = [];
  let timingChanged = false;

  function findClip(ref) {
    const clip = clips.find(item => item.id === refs.get(ref));
    if (!clip) fail('A proposed edit refers to a clip that is no longer available.');
    return clip;
  }

  function alias(ref, id) {
    if (ref === undefined) return;
    if (typeof ref !== 'string' || !/^new\d+$/.test(ref) || refs.has(ref)) fail('A proposed clip reference is invalid.');
    refs.set(ref, id);
  }

  function changeClips(next, split) {
    clips = normalizeRanks(next);
    tracks = syncCaptions(tracks, clips, split);
    timingChanged = true;
  }

  for (const action of actions) {
    switch (action?.type) {
      case 'scan': {
        const source = sources.get(action.asset);
        if (actions.length !== 1 || source?.kind !== 'video') fail('Choose a source video to scan.');
        const { start, end } = range(action.start, action.end, 0, source.duration, 1);
        if (end - start > 600) fail('A highlight scan can cover up to 10 minutes.');
        return { scan: { sourceId: source.id, scanStart: start, scanEnd: end },
          changes: ['Scan ' + source.name + ' from ' + round(start) + ' to ' + round(end) + ' source seconds.'] };
      }
      case 'mode':
        if (!MODES.includes(action.mode)) fail('The proposed Studio mode is invalid.');
        mode = action.mode;
        changes.push('Switch to ' + ({ 'AI Clipping': 'Clipping Studio', 'Ranking Videos': 'Ranking Studio' }[mode] || mode) + '.');
        break;
      case 'add':
      case 'moment': {
        const item = moments.get(action.moment);
        if (action.type === 'moment' && !item) fail('That suggested moment is no longer available.');
        const source = item ? assets.find(asset => asset.id === item.assetId) : sources.get(action.asset);
        if (source?.kind !== 'video') fail('Select a video source for the proposed cut.');
        const times = range(action.start ?? item?.start, action.end ?? item?.end, item?.start ?? 0, item?.end ?? source.duration);
        const id = makeId();
        alias(action.as, id);
        const label = editText(action.label ?? '', 60);
        const crop = item && [item.cropX, item.cropY].every(value => Number.isFinite(value) && value >= 0 && value <= 100)
          ? { fit: 'cover', cropX: item.cropX, cropY: item.cropY } : {};
        changeClips([...clips, { id, assetId: source.id, ...times, ...crop, ...(label ? { label } : {}) }]);
        changes.push('Add ' + (label || source.name) + ' from ' + round(times.start) + ' to ' + round(times.end) + ' source seconds.');
        break;
      }
      case 'trim': {
        const clip = findClip(action.clip);
        const times = range(action.start ?? clip.start, action.end ?? clip.end, clip.start, clip.end);
        changeClips(clips.map(item => item.id === clip.id ? { ...item, ...times } : item));
        changes.push('Trim ' + (clip.label || action.clip) + ' to ' + round(times.start) + '–' + round(times.end) + ' source seconds.');
        break;
      }
      case 'split': {
        if (!Number.isFinite(action.at) || !['timeline', 'source'].includes(action.basis)) fail('A split needs a timestamp and time basis.');
        const timeline = action.basis === 'timeline';
        if (timeline && (action.at <= 0 || action.at >= timelineDuration(clips))) fail('The split is outside the timeline.');
        const location = timeline ? locateTimelinePosition(clips, action.at) : null;
        const clip = action.clip ? findClip(action.clip) : clips.find(item => item.id === location?.id);
        if (!clip || (timeline && clip.id !== location?.id) || assets.find(asset => asset.id === clip.assetId)?.kind !== 'video') {
          fail('The proposed split does not land on the referenced video clip.');
        }
        const pair = splitVideoClip(clip, timeline ? location.position : action.at - clip.start, makeId());
        if (!pair) fail('Move the split point further inside the clip.');
        alias(action.as, pair[1].id);
        changeClips(clips.flatMap(item => item.id === clip.id ? pair : [item]), pair);
        changes.push('Split at ' + action.at + ' ' + action.basis + ' seconds.');
        break;
      }
      case 'remove': {
        const clip = findClip(action.clip);
        changeClips(clips.filter(item => item.id !== clip.id));
        changes.push('Remove ' + (clip.label || action.clip) + ' from the timeline.');
        break;
      }
      case 'move': {
        const clip = findClip(action.clip);
        if (!Number.isInteger(action.position) || action.position < 1 || action.position > clips.length) fail('The proposed timeline position is invalid.');
        const next = clips.filter(item => item.id !== clip.id);
        next.splice(action.position - 1, 0, clip);
        changeClips(next);
        changes.push('Move ' + (clip.label || action.clip) + ' to timeline position ' + action.position + '.');
        break;
      }
      case 'label': {
        const clip = findClip(action.clip);
        const label = editText(action.text, 60);
        clips = clips.map(item => item.id === clip.id ? { ...item, label } : item);
        changes.push('Set the label for ' + (clip.label || action.clip) + ' to “' + label + '”.');
        break;
      }
      case 'title':
        title = editText(action.text, 100);
        changes.push('Set the video title to “' + title + '”.');
        break;
      case 'rank': {
        const ranked = clips.filter(item => !item.role || item.role === 'rank');
        if (!Array.isArray(action.clips) || !ranked.length || action.clips.length !== ranked.length) fail('The ranking must include every clip you want to keep.');
        const ordered = action.clips.map(findClip);
        if (new Set(ordered.map(item => item.id)).size !== ranked.length || ordered.some(item => item.role && item.role !== 'rank')) {
          fail('The proposed ranking contains duplicate clips, an intro, or an outro.');
        }
        mode = 'Ranking Videos';
        changeClips([...clips.filter(item => item.role === 'intro'),
          ...ordered.map((item, index) => ({ ...item, role: 'rank', rank: index + 1 })),
          ...clips.filter(item => item.role === 'outro')]);
        changes.push('Rank in this order: ' + ordered.map((item, index) => '#' + (index + 1) + ' ' + (item.label || action.clips[index])).join(', ') + '.');
        break;
      }
      case 'overlay': {
        const text = editText(action.text, 180);
        if (!text) fail('Enter text for the proposed overlay.');
        overlays.push({ id: makeId(), kind: 'Overlay', text, start: action.start, end: action.end });
        changes.push('Show “' + text + '” at ' + action.start + '–' + action.end + ' timeline seconds.');
        break;
      }
      default:
        fail('The model suggested an unsupported Studio operation.');
    }
  }
  const duration = timelineDuration(clips);
  if (clips.length > (mode === 'Ranking Videos' ? MAX_RANKS : 100) || duration > MAX_TIMELINE_SECONDS) {
    fail('The proposed edit exceeds the clip count or 10-minute Studio limit.');
  }
  for (const overlay of overlays) Object.assign(overlay, range(overlay.start, overlay.end, 0, duration));
  tracks = [...tracks, ...overlays];
  if (tracks.length > 1000) fail('The proposed edit would exceed the 1,000 track limit.');
  return { present: { clips, tracks, title, mode }, changes,
    independentTracks: timingChanged && present.tracks.some(track => !track.sourceClipId) };
}
