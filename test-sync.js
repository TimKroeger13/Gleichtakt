/* Integration test: boots the server, connects two fake clients ("Tim" and
   "Diane"), and verifies join/peer events, clock-sync pongs, play relay with
   executeAt, pause relay, late-join room state, and peer-left. */
const { spawn } = require('child_process');
const WebSocket = require('ws');

const PORT = 8123;
const srv = spawn('node', ['server.js'], { env: { ...process.env, PORT }, stdio: 'pipe' });

const results = [];
const check = (name, ok) => { results.push([name, ok]); console.log((ok ? 'PASS' : 'FAIL') + '  ' + name); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function client(name) {
  const ws = new WebSocket(`ws://localhost:${PORT}/ws`);
  ws.inbox = [];
  ws.on('message', (d) => ws.inbox.push(JSON.parse(d)));
  ws.jsend = (o) => ws.send(JSON.stringify(o));
  ws.take = (type) => ws.inbox.find((m) => m.type === type);
  ws.cname = name;
  return new Promise((res) => ws.on('open', () => res(ws)));
}

(async () => {
  await sleep(400); // let server boot

  const tim = await client('Tim');
  tim.jsend({ type: 'join', room: 'testroom', name: 'Tim' });
  await sleep(150);
  const joinedTim = tim.take('joined');
  check('Tim receives joined with selfId', !!joinedTim && typeof joinedTim.selfId === 'number');
  check('Tim sees empty peer list', joinedTim.peers.length === 0);
  check('Room state initially null', joinedTim.state === null);
  check('Room audio track initially null', joinedTim.audio === null);

  // clock sync
  tim.jsend({ type: 'ping', t0: Date.now() });
  await sleep(100);
  const pong = tim.take('pong');
  check('Pong echoes t0 and carries serverTime', !!pong && !!pong.t0 && !!pong.serverTime);

  const diane = await client('Diane');
  diane.jsend({ type: 'join', room: 'testroom', name: 'Diane' });
  await sleep(150);
  const joinedDiane = diane.take('joined');
  check('Diane sees Tim as peer', joinedDiane.peers.length === 1 && joinedDiane.peers[0].name === 'Tim');
  check('Tim notified of Diane joining', !!tim.take('peer-joined'));

  // play relay
  const executeAt = Date.now() + 500;
  tim.jsend({ type: 'play', mediaTime: 42.5, executeAt });
  await sleep(150);
  const play = diane.take('play');
  check('Diane receives play with mediaTime + executeAt + sender name',
    !!play && play.mediaTime === 42.5 && play.executeAt === executeAt && play.from.name === 'Tim');
  check('Play is not echoed back to Tim', !tim.take('play'));

  // pause relay
  diane.jsend({ type: 'pause', mediaTime: 44.1 });
  await sleep(150);
  const pause = tim.take('pause');
  check('Tim receives pause at exact mediaTime', !!pause && pause.mediaTime === 44.1 && pause.from.name === 'Diane');

  // alternate audio track: broadcast to peers already in the room
  tim.jsend({ type: 'audio', url: 'https://example.com/dub.m3u8' });
  await sleep(150);
  const audioMsg = diane.take('audio');
  check('Diane receives the alternate audio track from Tim',
    !!audioMsg && audioMsg.url === 'https://example.com/dub.m3u8' && audioMsg.from.name === 'Tim');
  check('Audio broadcast is not echoed back to Tim', !tim.take('audio'));

  // late joiner gets room state AND the room's alternate audio track
  const late = await client('Late');
  late.jsend({ type: 'join', room: 'testroom', name: 'Late' });
  await sleep(150);
  const joinedLate = late.take('joined');
  check('Late joiner receives room state (paused at 44.1)',
    !!joinedLate.state && joinedLate.state.paused === true && joinedLate.state.mediaTime === 44.1);
  check('Late joiner receives the room\'s alternate audio track',
    joinedLate.audio === 'https://example.com/dub.m3u8');
  late.close();
  await sleep(150);

  // report relay
  tim.jsend({ type: 'report', mediaTime: 50, atServer: Date.now(), playing: true });
  await sleep(150);
  check('Diane receives drift report', !!diane.take('report'));

  // leave
  tim.close();
  await sleep(200);
  check('Diane notified when Tim leaves', !!diane.take('peer-left'));

  diane.close();
  srv.kill();
  const failed = results.filter(([, ok]) => !ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
