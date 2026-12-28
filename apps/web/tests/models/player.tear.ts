import { assert, choice, host, test } from '@anomaly/tear/mbt';
import reduce, { type AudioPlayerState } from '../../reducers/audioPlayerReducer';

type Action = { op: 'select'; title: string } | { op: 'clear' } | { op: 'seek' };

const player = host<{ value: AudioPlayerState }, Action, null, AudioPlayerState>({
  open: () => ({ value: { currentSermon: undefined, currentSermonSecond: 0, playing: false } }),
  act(app, action) {
    app.value = reduce(
      app.value,
      action.op === 'seek'
        ? { type: 'UPDATE_CURRENT_SECOND', payload: 3 }
        : {
            type: 'UPDATE_CURRENT_SERMON',
            payload: action.op === 'select' ? { id: 'a', title: action.title } : undefined,
          }
    );
    return null;
  },
  observe: (app) => app.value,
});

export default test<Action, undefined, { player: typeof player }>({
  id: 'player',
  maxSteps: 10,
  hosts: { player },
  choices(w) {
    return [
      choice<Action>({ op: 'select', title: 'First' }),
      choice<Action>({ op: 'clear' }),
      ...(w.snapshots.player.currentSermon ? [choice<Action>({ op: 'seek' })] : []),
    ];
  },
  act(w, action) {
    w.hosts.player.send(action);
  },
  check(w) {
    const { currentSermon, currentSermonSecond } = w.snapshots.player;
    assert((currentSermon?.currentSecond ?? 0) === currentSermonSecond, 'consistent-playhead');
  },
});
