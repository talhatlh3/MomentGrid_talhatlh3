import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareStudioPlan, studioEditContext } from '../src/features/editor/studio-assistant-plan.js';
import { commitStudioHistory, redoStudioHistory, undoStudioHistory } from '../src/features/editor/studio-history.js';

const source = { id: 'source', name: 'gameplay.mp4', kind: 'video', duration: 60 };
const clips = [
  { id: 'first', assetId: source.id, start: 10, end: 20, speed: 2, rank: 1 },
  { id: 'second', assetId: source.id, start: 30, end: 40, rank: 2 }
];
const present = { clips, tracks: [], title: '', mode: 'AI Clipping' };

function plan(actions, base = present, result) {
  let id = 0;
  return prepareStudioPlan(base, studioEditContext(base, [source], 'first', result), actions, () => 'edit-' + ++id);
}

test('plans a cut and ranked titles as one undoable snapshot', () => {
  const before = { past: [], present, future: [] };
  const next = plan([
    { type: 'add', asset: 'A1', start: 42, end: 54, as: 'new1' },
    { type: 'label', clip: 'new1', text: 'The Last-Second Save' },
    { type: 'rank', clips: ['new1', 'C1', 'C2'] },
    { type: 'title', text: 'Three saves' },
    { type: 'overlay', start: 2, end: 3, text: 'Wait for it…' }
  ]).present;
  const history = commitStudioHistory(before, next);
  assert.equal(next.mode, 'Ranking Videos');
  assert.deepEqual(next.clips.map(({ id, rank }) => [id, rank]), [['edit-1', 1], ['first', 2], ['second', 3]]);
  assert.equal(next.clips[0].label, 'The Last-Second Save');
  assert.equal(next.tracks[0].kind, 'Overlay');
  const undone = undoStudioHistory(history);
  assert.deepEqual(undone.present, present);
  assert.deepEqual(redoStudioHistory(undone).present, next);
});

test('uses playback speed to map timeline split points and preserves linked captions', () => {
  const track = { id: 'caption', kind: 'Captions', text: 'hello', sourceClipId: 'first', sourceStart: 16, sourceEnd: 18, start: 3, end: 4 };
  const next = plan([{ type: 'split', at: 2, basis: 'timeline' }], { ...present, tracks: [track] }).present;
  assert.deepEqual(next.clips.slice(0, 2).map(clip => [clip.start, clip.end]), [[10, 14], [14, 20]]);
  assert.equal(next.tracks[0].sourceClipId, 'edit-1');
  assert.equal(next.tracks[0].start, 3);
});

test('mode switches preserve the timeline, while move changes playback position', () => {
  const switched = plan([{ type: 'mode', mode: 'Ranking Videos' }]).present;
  assert.deepEqual(switched.clips, clips);
  const moved = plan([{ type: 'move', clip: 'C2', position: 1 }]).present;
  assert.deepEqual(moved.clips.map(clip => clip.id), ['second', 'first']);
});

test('uses worker highlight ranges without applying a scan as a timeline edit', () => {
  assert.deepEqual(plan([{ type: 'scan', asset: 'A1', start: 0, end: 60 }]).scan,
    { sourceId: 'source', scanStart: 0, scanEnd: 60 });
  const result = { sourceId: 'source', candidates: [{ start: 24, end: 39, cropX: 40, cropY: 50 }] };
  const next = plan([{ type: 'moment', moment: 'M1', end: 36 }], present, result).present;
  assert.deepEqual(next.clips.at(-1), {
    id: 'edit-1', assetId: 'source', start: 24, end: 36, rank: 3, fit: 'cover', cropX: 40, cropY: 50
  });
});

test('rejects invalid proposals before applying any change', () => {
  assert.throws(() => plan([{ type: 'remove', clip: 'C1' }, { type: 'trim', clip: 'C2', end: 50 }]), /outside/);
  assert.equal(present.clips.length, 2);
  assert.throws(() => plan([{ type: 'rank', clips: ['C1', 'C1'] }]), /duplicate/);
  assert.throws(() => plan([{ type: 'scan', asset: 'A1', start: 0, end: 61 }]), /outside/);
});
