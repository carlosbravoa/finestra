// The wayland service: desktop-entry scanning, the compositor session, and
// the things the UI cannot show you — that a refused appId is really refused,
// that frames carry the pixels they claim, that a resize reaches the
// application, and above all that closing the channel reaps the whole process
// group rather than leaving a compositor and an application behind.
//
// Skips itself when the compositor is not built, or when the host has no
// desktop application to run — a server usually has neither.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import WebSocket from 'ws';

const PORT = Number(process.argv[3] || 7099);
const TOKEN = process.argv[2];
const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
};

const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?t=${TOKEN}`);
let nextId = 1;
const pending = new Map();
const channels = new Map();

const call = (svc, m, a) =>
  new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ t: 'req', id, svc, m, a }));
  });

const open = (svc, m, a) => {
  const id = nextId++;
  const state = { id, info: null, data: [], frames: [], pieces: [], closed: false, error: undefined };
  channels.set(id, state);
  ws.send(JSON.stringify({ t: 'open', id, svc, m, a }));
  return state;
};

const ctl = (channel, m, a) =>
  ws.send(JSON.stringify({ t: 'ctl', id: channel.id, m, a }));

const hello = await new Promise((resolve, reject) => {
  ws.on('error', reject);
  ws.on('message', (raw, isBinary) => {
    if (isBinary) {
      const buf = Buffer.from(raw);
      const channel = channels.get(buf.readUInt32BE(1));
      if (!channel) return;
      // A frame larger than a slice arrives in pieces (opcode 0x02, byte 5
      // set on the last) so that other channels get a word in between; it
      // is one frame once the last piece has landed.
      if (buf[0] === 0x02) {
        channel.pieces.push(buf.subarray(6));
        if (buf[5] === 0) return;
        channel.frames.push(Buffer.concat(channel.pieces));
        channel.pieces = [];
        return;
      }
      channel.frames.push(buf.subarray(5));
      return;
    }
    const msg = JSON.parse(raw.toString());
    if (msg.t === 'hello') resolve(msg);
    else if (msg.t === 'res') {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      msg.ok ? p.resolve(msg.d) : p.reject(new Error(`${msg.e?.code}: ${msg.e?.message}`));
    } else if (msg.t === 'opened') {
      const c = channels.get(msg.id);
      if (c) c.info = msg.d ?? {};
    } else if (msg.t === 'data') {
      const c = channels.get(msg.id);
      if (c) c.data.push(msg.d);
    } else if (msg.t === 'close') {
      const c = channels.get(msg.id);
      if (c) {
        c.closed = true;
        c.error = msg.e;
      }
    }
  });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const named = (name) => hello.services.find((s) => s.name === name);

/** Waits for a predicate, polling, up to `ms`. */
const until = async (fn, ms = 15000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await sleep(100);
  }
  return false;
};

/** Processes matching a command-line fragment, via pgrep. */
const matching = (pattern) => {
  try {
    return execFileSync('pgrep', ['-f', pattern], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .filter(Boolean);
  } catch {
    return [];
  }
};

const decodeFrame = (buf) => {
  const header = {
    id: buf.readUInt32BE(0),
    x: buf.readUInt32BE(4),
    y: buf.readUInt32BE(8),
    width: buf.readUInt32BE(12),
    height: buf.readUInt32BE(16),
    fullWidth: buf.readUInt32BE(20),
    fullHeight: buf.readUInt32BE(24),
    deflated: (buf.readUInt8(28) & 1) !== 0,
    scale: buf.readUInt8(29),
  };
  const payload = buf.subarray(30);
  header.wire = payload.length;
  header.pixels = header.deflated ? zlib.inflateSync(payload) : payload;
  return header;
};

/* ------------------------------------------------------------------ */
/* Handshake and availability                                          */
/* ------------------------------------------------------------------ */

check('wayland is advertised', Boolean(named('wayland')));
check('it offers the session channel', named('wayland')?.channels.includes('session'));

const status = await call('wayland', 'available');
check('available answers', typeof status.available === 'boolean',
  status.available ? 'built' : status.reason);

if (!status.available) {
  console.log(`\nSKIP — ${status.reason}`);
  ws.close();
  process.exit(results.every(Boolean) ? 0 : 1);
}

/* ------------------------------------------------------------------ */
/* Desktop entries                                                     */
/* ------------------------------------------------------------------ */

const apps = await call('wayland', 'apps');
check('apps returns a list', Array.isArray(apps), `${apps.length} found`);
check('entries carry an id and a name',
  apps.length === 0 || apps.every((a) => a.id && a.name));
// argv is what makes this safe: the browser names an id, never a command.
check('the command line is not exposed to the browser',
  apps.every((a) => a.argv === undefined));

/* ------------------------------------------------------------------ */
/* Entries meant for another desktop                                   */
/* ------------------------------------------------------------------ */

// Offering an entry that cannot work here makes its failure look like ours:
// the Chromium snap ships one whose whole body is OnlyShowIn=UbuntuFrame and
// Exec=/usr/bin/false. run.sh writes the fixtures these ask about.
const fixtureDir = process.env.XDG_DATA_HOME
  ? path.join(process.env.XDG_DATA_HOME, 'applications')
  : null;
// Whether this machine offered an X display, as the compositor's own log said
// in the birth session below; the X11 checks further down are skipped without.
let xOffered = false;

if (fixtureDir && fs.existsSync(path.join(fixtureDir, 'wd-test-hidden.desktop'))) {
  const ids = new Set(apps.map((a) => a.id));
  check('an entry for a desktop environment we are not is skipped',
    !ids.has('wd-test-hidden'), 'OnlyShowIn=NoSuchDesktop');
  // The mirror image, so the filter cannot pass by hiding everything.
  check('an entry that only excludes some other desktop is kept',
    ids.has('wd-test-shown'), 'NotShowIn=NoSuchDesktop');

  // Snap and flatpak export entries into trees that reach XDG_DATA_DIRS only
  // through a login shell's profile.d. This server is a systemd service and has
  // no such shell, so for a while every snap on the machine was invisible here:
  // installed, exported, and never looked at. The fixture sits in the same kind
  // of export directory, one no XDG variable points at on its own.
  check('an application exported outside the applications directory is offered',
    ids.has('wd-test-exported'), 'flatpak/exports/share/applications');

  /* ---------------------------------------------------------------- */
  /* An application that draws nothing says why                        */
  /* ---------------------------------------------------------------- */

  // Exiting at once without a window is the shape of a single-instance
  // handoff — the application handed the job to a copy of itself in the
  // host's own login session. "It exited normally" is true and useless, and
  // was all the browser used to be told.
  const silent = open('wayland', 'session', { appId: 'wd-test-silent' });
  await until(() => silent.closed, 12000);
  check('a session that never opens a window closes with a reason',
    silent.closed && /without opening a window/.test(silent.error ?? ''),
    silent.error ?? 'never closed');
  // The compositor exits 1 for "no frame streamed" whatever the cause, so
  // quoting that number at the user describes the wrong process.
  check('and does not quote the compositor\'s exit code as the application\'s',
    !/exited \(\d+\)/.test(silent.error ?? ''), silent.error ?? '');
  // This one had a private bus of its own, so the handoff is not the
  // explanation and must not be offered as one.
  check('the handoff is only blamed when the machine\'s own bus was shared',
    !/session bus/.test(silent.error ?? ''), silent.error ?? '');

  // When the same application *is* running on this machine — on the screen,
  // in the owner's own session — that is a fact in /proc, and the message
  // names it by pid. Firefox open on the desktop used to get the sentence
  // above and nothing more, and the person went looking for a bug.
  if (process.env.WD_TEST_BIN) {
    const holder = spawn(path.join(process.env.WD_TEST_BIN, 'wd-test-twin'), ['hold'], {
      stdio: 'ignore',
    });
    await until(() => fs.existsSync(`/proc/${holder.pid}/stat`), 2000);
    const twin = open('wayland', 'session', { appId: 'wd-test-twin' });
    await until(() => twin.closed, 12000);
    check('a copy already running outside the desktop is named by pid',
      new RegExp(`already running on this machine.*\\(pid ${holder.pid}\\)`).test(twin.error ?? ''),
      twin.error ?? 'never closed');
    holder.kill('SIGKILL');
  }

  // The application usually says why it went, and for an afternoon the shell
  // answered Chrome's "Aborting now to avoid profile corruption" with a guess
  // about desktop services — which is the wrong place to look. The tail was
  // already being kept, and then dropped unless WD_DEV was set.
  const loud = open('wayland', 'session', { appId: 'wd-test-complains' });
  await until(() => loud.closed, 12000);
  check('a session that dies quotes what the application said',
    /profile lock is not mine/.test(loud.error ?? ''), loud.error ?? 'never closed');
  // Its own words replace the guess rather than trailing after it.
  check('and stops guessing at desktop services once it has been told',
    !/desktop service this session does not provide/.test(loud.error ?? ''),
    loud.error ?? '');
  // Chromium stamps every line with [pid:tid:date:LEVEL:file(line)], which is
  // noise to everyone who is not debugging Chromium.
  check('and strips the log prefix the application wrote it with',
    !/ERROR:chrome\/app/.test(loud.error ?? ''), loud.error ?? '');
  // Crashpad complains about its own bookkeeping *after* the reason, so taking
  // the newest line told a user whose browser would not start about a missing
  // crash-report directory. Seen on a real machine, not imagined.
  check('and does not mistake crashpad\'s grumbling for the reason',
    !/crashpad|Crash Reports/.test(loud.error ?? ''), loud.error ?? '');

  /* ---------------------------------------------------------------- */
  /* Launch quirks: argv only, and only for what needs them            */
  /* ---------------------------------------------------------------- */

  // Chromium defaults to the X11 Ozone platform, which on a machine with no
  // display is an abort and not a fallback: it is gone in under a second
  // without the compositor ever seeing a client. There is no environment
  // variable for it, so the flag has to be argv — and argv is the only place
  // it may go, because a .desktop file would put a duplicate in the menu of
  // anyone who also has a real desktop session.
  const argvOf = (file) => {
    try {
      return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    } catch {
      return null;
    }
  };

  const chromium = open('wayland', 'session', { appId: 'wd-test-chromium' });
  await until(() => chromium.closed, 12000);
  const chromiumArgv = argvOf(process.env.WD_TEST_CHROMIUM_ARGV);
  check('a Chromium browser is told which platform to use',
    chromiumArgv?.includes('--ozone-platform=wayland') === true,
    chromiumArgv ? chromiumArgv.join(' ') : 'never ran');
  // %U and friends are the launcher's job to strip, and adding a flag must not
  // put them back or leave the command it was added to unrecognisable.
  check('and the entry\'s own command survives the addition',
    chromiumArgv !== null && !chromiumArgv.some((a) => /^%[fFuUdDnNickvm]$/.test(a)),
    chromiumArgv ? chromiumArgv.join(' ') : 'never ran');

  const plain = open('wayland', 'session', { appId: 'wd-test-plain' });
  await until(() => plain.closed, 12000);
  const plainArgv = argvOf(process.env.WD_TEST_PLAIN_ARGV);
  check('and everything else is launched exactly as its entry wrote it',
    plainArgv !== null && plainArgv.length === 0,
    plainArgv ? plainArgv.join(' ') : 'never ran');

  /* ---------------------------------------------------------------- */
  /* What a child is born with, and how it dies                        */
  /* ---------------------------------------------------------------- */

  // Node blocks the signals it handles around fork, and the mask survives
  // exec: every application used to be born deaf to SIGTERM, so the 4-second
  // grace before SIGKILL had never once been a grace. Node also leaks
  // non-CLOEXEC fds — a terminal's PTY master reached a launched browser.
  // The compositor scrubs both before exec; a launched process reports.
  const birth = open('wayland', 'session', { appId: 'wd-test-birth' });
  await until(() => birth.closed, 12000);
  const readReport = (file) => {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return null;
    }
  };
  const birthReport = readReport(process.env.WD_TEST_BIRTH);
  check('a launched application is born with a clean signal mask',
    /SigBlk:\s*0000000000000000/.test(birthReport ?? ''),
    birthReport?.split('\n')[0] ?? 'no report written');
  // /proc/self/fd shows 0-3 plus the fd of the listing itself.
  const fds = (birthReport ?? '').split('\n').filter((l) => /^\d+$/.test(l)).map(Number);
  check('and with no file descriptors that are not its own',
    fds.length > 0 && fds.every((fd) => fd <= 4), fds.join(',') || 'none listed');
  // Electron's door to Wayland. Argv only opens it for browsers we can name;
  // the environment covers every Electron app without naming any — VS Code
  // died of its absence, X11-aborting before the compositor saw a client.
  check('and holding the hint Electron needs to pick Wayland',
    /ELECTRON_OZONE_PLATFORM_HINT=auto/.test(birthReport ?? ''),
    birthReport?.split('\n').find((l) => l.includes('ELECTRON')) ?? 'not in the environment');
  // An X display of the session's own exists before the application does,
  // and the X server behind it is started by the first X client — so a
  // Wayland application pays nothing for it, and a Qt build without the
  // wayland plugin has somewhere to fall back to. A machine without
  // Xwayland says so once and offers no display.
  const birthLogs = birth.data.filter((d) => d.t === 'log').map((d) => d.message);
  xOffered = birthLogs.some((l) => /X clients may connect to DISPLAY=/.test(l));
  const xMissing = birthLogs.some((l) => /Xwayland is not installed/.test(l));
  check('a session offers an X display, or says which package would provide one',
    xOffered !== xMissing, birthLogs.filter((l) => /Xwayland|DISPLAY/.test(l)).join(' | ') || 'neither said');
  check('a Wayland application starts no X server',
    !birthLogs.some((l) => /started Xwayland/.test(l)));
  if (xOffered) {
    check('and was born with DISPLAY set, and Qt told to fall back to it',
      /^DISPLAY=:\d+$/m.test(birthReport ?? '') && /^QT_QPA_PLATFORM=wayland;xcb$/m.test(birthReport ?? ''),
      (birthReport ?? '').split('\n').filter((l) => /^(DISPLAY|QT_QPA)/.test(l)).join(' ') || 'neither in the environment');
  }

  // Closing a session must reach the application as a request it can act on,
  // not as an unannounced SIGKILL four seconds later.
  const life = open('wayland', 'session', { appId: 'wd-test-longrun' });
  await until(() => life.info !== null, 8000);
  await new Promise((resolve) => setTimeout(resolve, 500));
  // Close and relaunch back to back — the same race a tab reload runs, where
  // session restore used to hand the new window to a dying twin.
  ws.send(JSON.stringify({ t: 'close', id: life.id }));
  const again = open('wayland', 'session', { appId: 'wd-test-longrun' });
  await until(() => again.info !== null, 12000);
  await until(() => /term /.test(readReport(process.env.WD_TEST_LIFE) ?? ''), 8000);
  const lifeLog = (readReport(process.env.WD_TEST_LIFE) ?? '').trim();
  check('closing a session is a request the application hears',
    /term /.test(lifeLog), lifeLog.split('\n')[1] ?? 'the TERM trap never ran');
  const stamps = lifeLog.split('\n').map((line) => line.split(' '));
  const termAt = Number(stamps.find((s) => s[0] === 'term')?.[1] ?? NaN);
  const secondStart = Number(stamps.filter((s) => s[0] === 'start')[1]?.[1] ?? NaN);
  check('and a relaunch waits for the dying instance to be gone',
    Number.isFinite(termAt) && Number.isFinite(secondStart) && secondStart > termAt,
    lifeLog.replace(/\n/g, ' | '));
  ws.send(JSON.stringify({ t: 'close', id: again.id }));
  await until(() => again.closed, 8000);

  /* ---------------------------------------------------------------- */
  /* Which bus a snap gets, and which one everything else gets         */
  /* ---------------------------------------------------------------- */

  // snap-confine asks systemd --user for a tracking scope over the session
  // bus, so a private bus is fatal to a snap and to nothing else. A packaged
  // install has no DBUS_SESSION_BUS_ADDRESS — only XDG_RUNTIME_DIR — so the
  // address has to be worked out from the runtime directory, and for a long
  // time it was not: every snap on a normal install died before drawing.
  //
  // Two things have to be true for there to be anything to check: `snap` on
  // PATH, or the entry is not offered at all, and a user bus, or there is no
  // choice to make.
  // The machine's bus is a private dbus-daemon run.sh hands the server as
  // WD_SNAP_BUS, and `snap` is a fake on its PATH, so this runs everywhere
  // and nobody's login session is involved.
  const hostBus = process.env.WD_TEST_HOST_BUS;
  const portalDir = process.env.WD_TEST_PORTAL_DIR;
  if (ids.has('wd-test-snap') && hostBus && status.sessionBus) {
    const snapA = open('wayland', 'session', { appId: 'wd-test-snap', width: 320, height: 240 });
    await until(() => snapA.info !== null, 8000);
    check('a snap is given this machine\'s session bus',
      snapA.info?.sessionBus === false, hostBus);
    // The half that protects a machine with a real desktop on it: sharing the
    // bus is what lets a single-instance application hand its window to the
    // copy in someone's login session, so only a snap may pay that price.
    check('and an ordinary application still gets a private one',
      silent.info?.sessionBus === true, String(silent.info?.sessionBus));

    /* The portal, for a snap. The snap reaches the machine's bus through a
     * socket of the server's in its runtime directory, and that is where
     * the file chooser is answered — on the machine's bus the name belongs
     * to whoever got it first, a real portal on a workstation, and a dialog
     * cannot be taken from it there. Two sessions at once is the shape that
     * tells a proxy per session from luck: each application asks, each
     * window must get its own request, and each application must get back
     * what its window chose. */
    const builtClient = apps.some((a) => a.id === 'wd-test-subsurface');
    if (builtClient && portalDir) {
      const snapB = open('wayland', 'session', { appId: 'wd-test-snap', width: 320, height: 240 });
      const asked = (s) => s.data.find((d) => d.t === 'portal');
      await until(() => asked(snapA) && asked(snapB), 20000);
      check('a snap\'s request reaches the window its application was launched from',
        !!asked(snapA) && !!asked(snapB) && asked(snapA).id !== asked(snapB).id,
        `${asked(snapA)?.id ?? 'nothing in A'} / ${asked(snapB)?.id ?? 'nothing in B'}`);
      if (asked(snapA) && asked(snapB)) {
        ctl(snapA, 'portal', { id: asked(snapA).id, uris: ['file:///chosen/in/a'] });
        ctl(snapB, 'portal', { id: asked(snapB).id, uris: ['file:///chosen/in/b'] });
        const resultOf = (s) => {
          try {
            return JSON.parse(fs.readFileSync(path.join(portalDir, `${asked(s).id.split('/').pop()}.json`), 'utf8'));
          } catch {
            return null;
          }
        };
        await until(() => resultOf(snapA) && resultOf(snapB), 10000);
        check('and each application gets the answer its own window gave, not the other one\'s',
          resultOf(snapA)?.uris?.[0] === 'file:///chosen/in/a' && resultOf(snapB)?.uris?.[0] === 'file:///chosen/in/b',
          JSON.stringify([resultOf(snapA)?.uris, resultOf(snapB)?.uris]));
        check('delivered to it without a match rule, the way GTK waits for it',
          resultOf(snapA)?.code === 0 && resultOf(snapB)?.code === 0,
          `codes ${resultOf(snapA)?.code} ${resultOf(snapB)?.code}`);
        // Everything but the chooser goes through: the name list is the
        // machine's bus's, and the portal name on it is owned, by the server.
        check('what a snap says to its bus reaches the machine\'s bus',
          resultOf(snapA)?.onMachineBus === true && resultOf(snapB)?.onMachineBus === true,
          JSON.stringify([resultOf(snapA)?.onMachineBus, resultOf(snapB)?.onMachineBus]));
        // GDBus checks a Response against the owner of the portal name, so
        // the one written into the stream has to be signed with that name.
        check('and the Response carries the portal owner\'s name, as GTK checks',
          typeof resultOf(snapA)?.owner === 'string' && resultOf(snapA)?.sender === resultOf(snapA)?.owner,
          `${resultOf(snapA)?.sender} vs owner ${resultOf(snapA)?.owner}`);
      }
      ws.send(JSON.stringify({ t: 'close', id: snapB.id }));
    } else {
      console.log('SKIP  the portal for a snap — compositor/build/subsurface-client is not built');
    }
    ws.send(JSON.stringify({ t: 'close', id: snapA.id }));
    await sleep(300);
  } else {
    console.log(`SKIP  which bus a snap gets — ${
      ids.has('wd-test-snap') ? (hostBus ? 'no dbus-run-session' : 'no dbus-daemon for a test bus') : 'no snap on PATH'}`);
  }
}

/* ------------------------------------------------------------------ */
/* Icons and pinning                                                   */
/* ------------------------------------------------------------------ */

if (apps.length > 0) {
  const withIcon = [];
  for (const app of apps.slice(0, 12)) {
    const icon = await call('wayland', 'icon', { id: app.id });
    if (icon) withIcon.push({ app, icon });
  }
  check('icons resolve from the host theme', withIcon.length > 0,
    `${withIcon.length}/${Math.min(12, apps.length)} of the first entries`);
  check('an icon carries a browser-renderable type',
    withIcon.every(({ icon }) => ['image/png', 'image/svg+xml'].includes(icon.mime)),
    withIcon.map(({ icon }) => icon.mime).join(','));
  check('icon payloads are base64',
    withIcon.every(({ icon }) => /^[A-Za-z0-9+/=]+$/.test(icon.data)));

  await call('wayland', 'icon', { id: 'no-such-application' }).then(
    () => check('an unknown icon id is refused', false, 'it answered'),
    (err) => check('an unknown icon id is refused', /ENOAPP/.test(err.message)),
  );

  // Pinning: the promotion from "in the list" to "an app of this desktop".
  const target = apps[0];
  const before = await call('wayland', 'pins');
  check('pins starts as a list', Array.isArray(before.pinned));

  const afterPin = await call('wayland', 'setPinned', { id: target.id, pinned: true });
  check('pinning adds the application',
    afterPin.pinned.some((p) => p.id === target.id), target.id);
  const pinnedRecord = afterPin.pinned.find((p) => p.id === target.id);
  check('a pinned record carries what a manifest needs',
    Boolean(pinnedRecord?.name) && 'icon' in pinnedRecord,
    `${pinnedRecord?.name}, icon=${pinnedRecord?.icon ? pinnedRecord.icon.mime : 'none'}`);

  const relisted = await call('wayland', 'apps');
  check('the listing reflects the pin',
    relisted.find((a) => a.id === target.id)?.pinned === true);

  // It must survive a restart, which is the whole point of persisting it.
  const stateFile = `${process.env.XDG_STATE_HOME || `${process.env.HOME}/.local/state`}/finestra/pinned-applications.json`;
  const persisted = await import('node:fs').then((fs) => {
    try {
      return JSON.parse(fs.readFileSync(stateFile, 'utf8')).pinned ?? [];
    } catch {
      return [];
    }
  });
  check('the pin is persisted to disk', persisted.includes(target.id),
    `${stateFile}: ${JSON.stringify(persisted)}`);

  await call('wayland', 'setPinned', { id: 'no-such-application', pinned: true }).then(
    () => check('an unknown application cannot be pinned', false, 'it agreed'),
    (err) => check('an unknown application cannot be pinned', /ENOAPP/.test(err.message)),
  );

  const afterUnpin = await call('wayland', 'setPinned', { id: target.id, pinned: false });
  check('unpinning removes it', !afterUnpin.pinned.some((p) => p.id === target.id));
  // Unpinning something unknown must work, or a stale entry could never be cleared.
  await call('wayland', 'setPinned', { id: 'no-such-application', pinned: false }).then(
    () => check('a stale pin can always be cleared', true),
    (err) => check('a stale pin can always be cleared', false, err.message),
  );
}

/* An unknown id must be refused, not passed to a shell. */
let refused = null;
await open('wayland', 'session', { appId: '../../bin/sh' });
await sleep(400);
refused = [...channels.values()].find((c) => c.closed && c.error);
check('an unknown application is refused', Boolean(refused), refused?.error ?? 'not refused');

if (apps.length === 0) {
  console.log('\nSKIP — no desktop applications installed to run');
  ws.close();
  process.exit(results.every(Boolean) ? 0 : 1);
}

/* ------------------------------------------------------------------ */
/* A real session                                                      */
/* ------------------------------------------------------------------ */

// Prefer an application that is *static* when idle: "a frame arrived after
// input" only means something if nothing else is animating.
const preferred = ['org.gnome.Calculator', 'org.gnome.FontViewer',
  'org.gnome.DiskUtility', 'gnome-disks', 'org.gnome.baobab'];
const target =
  preferred.map((id) => apps.find((a) => a.id === id)).find(Boolean) ?? apps[0];

console.log(`\n-- running ${target.name} (${target.id}) --`);

/* ------------------------------------------------------------------ */
/* An application with no size given chooses its own                   */
/* ------------------------------------------------------------------ */

// A window configured at 0x0 is xdg-shell asking the application how big it
// would like to be — which is how the shell avoids squeezing, say, a
// calculator into a generic 900-pixel frame it will not fit in.
{
  const own = open('wayland', 'session', { appId: target.id });
  const opened = await until(() => own.data.some((d) => d.t === 'window') && own.frames.length > 0);
  const windowed = own.data.find((d) => d.t === 'window');
  const frame = own.frames.length ? decodeFrame(own.frames[0]) : null;

  check('an application launched with no size opens a window', opened,
    opened ? '' : (own.error ?? 'no window and frame arrived'));
  check('the window carries the size the application chose',
    Boolean(windowed) && windowed.width > 0 && windowed.height > 0,
    windowed ? `${windowed.width}x${windowed.height}` : 'no window message');
  check('the size announced is the size it drew at',
    Boolean(frame) && frame.fullWidth === windowed?.width &&
      frame.fullHeight === windowed?.height,
    frame ? `announced ${windowed?.width}x${windowed?.height}, drew ${frame.fullWidth}x${frame.fullHeight}` : 'no frame');

  ws.send(JSON.stringify({ t: 'close', id: own.id }));
  await sleep(300);
}

const session = open('wayland', 'session', { appId: target.id, width: 640, height: 480 });

const gotWindow = await until(() => session.data.some((d) => d.t === 'window'));
check('the application opened a window', gotWindow,
  session.error ?? session.data.filter((d) => d.t === 'log').slice(-2).map((d) => d.message).join(' | '));

if (!gotWindow) {
  ws.close();
  process.exit(1);
}

const windowMessage = session.data.find((d) => d.t === 'window');
check('the window carries a title', typeof windowMessage.title === 'string' && windowMessage.title.length > 0,
  windowMessage.title);
check('the window carries an app id', typeof windowMessage.appId === 'string');

const gotFrame = await until(() => session.frames.length > 0);
check('a frame arrived', gotFrame);

const first = decodeFrame(session.frames[0]);
check('the frame is for that window', first.id === windowMessage.id);
check('the frame carries exactly the pixels it claims',
  first.pixels.length === first.width * first.height * 4,
  `${first.pixels.length} vs ${first.width * first.height * 4}`);
check('the first frame covers the whole window',
  first.x === 0 && first.y === 0 &&
    first.width === first.fullWidth && first.height === first.fullHeight,
  `${first.width}x${first.height} of ${first.fullWidth}x${first.fullHeight}`);
check('the window is close to the size we asked for',
  Math.abs(first.fullWidth - 640) <= 64,
  `${first.fullWidth}x${first.fullHeight}`);
check('frames are compressed', first.deflated,
  `${first.wire} bytes on the wire vs ${first.pixels.length} raw`);

/* Acknowledge everything so the application keeps drawing. */
const ackAll = () => {
  for (const frame of session.frames) ctl(session, 'ack', { id: frame.readUInt32BE(0) });
};
ackAll();

/* ------------------------------------------------------------------ */
/* Resize reaches the application                                      */
/* ------------------------------------------------------------------ */

const before = session.frames.length;
ctl(session, 'configure', { id: windowMessage.id, width: 500, height: 380 });

const resized = await until(() => {
  ackAll();
  return session.frames
    .slice(before)
    .some((f) => decodeFrame(f).fullWidth === 500);
}, 10000);
check('a resize reconfigures the application, not the canvas', resized,
  resized ? '' : 'no frame came back at the new width');

if (resized) {
  const after = session.frames.slice(before).map(decodeFrame).find((f) => f.fullWidth === 500);
  check('the resized frame is full, not partial',
    after.x === 0 && after.y === 0 && after.width === 500);
}

/* ------------------------------------------------------------------ */
/* Frames are paced by the browser, not by the application             */
/* ------------------------------------------------------------------ */

// On a link that takes fifteen seconds to carry one frame, every commit the
// application made meanwhile used to be a further frame queued behind it —
// a page load was dozens of frames, each showing a state already gone by the
// time it arrived. Now one frame is out per surface until the browser
// acknowledges it; what the application draws meanwhile lands on the
// compositor's canvas and goes out once, as whatever is newest.
{
  ackAll();
  await sleep(500);
  ackAll();
  const start = session.frames.length;
  ctl(session, 'configure', { id: windowMessage.id, width: 460, height: 340 });
  const one = await until(() => session.frames.length > start, 5000);
  // Not acknowledged. Two more redraws, which the application gets to make:
  // its frame callbacks are released after two seconds regardless.
  ctl(session, 'configure', { id: windowMessage.id, width: 480, height: 350 });
  await sleep(2500);
  ctl(session, 'configure', { id: windowMessage.id, width: 520, height: 360 });
  await sleep(3000);
  check('while a frame is unacknowledged, nothing more is sent for that window',
    one && session.frames.length === start + 1, `${session.frames.length - start} frames`);
  ackAll();
  const flushed = await until(
    () => session.frames.slice(start + 1).some((f) => decodeFrame(f).fullWidth === 520), 8000);
  await sleep(1000);
  const since = session.frames.slice(start + 1).map(decodeFrame);
  check('the acknowledgement brings one frame, with the newest drawing',
    flushed && since.length === 1,
    since.map((f) => `${f.fullWidth}x${f.fullHeight}`).join(', ') || 'none');
  ackAll();
}

/* ------------------------------------------------------------------ */
/* Subsurfaces: a surface drawn inside another, shown as its own canvas */
/* ------------------------------------------------------------------ */

// Firefox draws its entire interface in one wl_subsurface over an empty
// toplevel, so a compositor that drops subsurface commits shows a blank
// browser with the right title. The fixture is that shape without the
// browser: a red window, a green rectangle committed *synchronized* over it,
// with an empty input region, moved on the next configure.
const subApp = apps.find((a) => a.id === 'wd-test-subsurface');
if (subApp) {
  const sub = open('wayland', 'session', { appId: subApp.id, width: 320, height: 240 });
  const announced = await until(() =>
    sub.data.some((d) => d.t === 'subsurface') && sub.frames.length >= 2);
  const win = sub.data.find((d) => d.t === 'window');
  const placed = sub.data.find((d) => d.t === 'subsurface');
  check('a subsurface is announced, with its parent and position', announced && placed?.parent === win?.id,
    placed ? `w${placed.id} in w${placed.parent} at ${placed.x},${placed.y}` : (sub.error ?? 'nothing arrived'));
  check('where the application put it, stacked above the parent',
    placed?.x === 40 && placed?.y === 30 && placed?.z === 1, placed ? `${placed.x},${placed.y} z${placed.z}` : '');
  check('and the empty input region is passed on, so the pointer falls through',
    placed?.input === false, `input ${placed?.input}`);

  const decoded = sub.frames.map(decodeFrame);
  const parentAt = decoded.findIndex((f) => f.id === win?.id);
  const childAt = decoded.findIndex((f) => f.id === placed?.id);
  const childFrame = decoded[childAt];
  check('its frame arrives under its own id, at its own size',
    childAt >= 0 && childFrame.fullWidth === 120 && childFrame.fullHeight === 80,
    childFrame ? `${childFrame.fullWidth}x${childFrame.fullHeight}` : 'no frame for it');
  check('carrying its own pixels, not the parent\'s',
    childFrame && childFrame.pixels[0] === 0 && childFrame.pixels[1] === 255 && childFrame.pixels[2] === 0,
    childFrame ? `rgb(${childFrame.pixels[0]},${childFrame.pixels[1]},${childFrame.pixels[2]})` : '');
  // The fixture commits the child 300ms before the parent. A compositor that
  // showed it at once would have its frame first.
  check('a synchronized commit is held until the parent commits',
    parentAt >= 0 && childAt > parentAt, `parent frame #${parentAt}, child frame #${childAt}`);

  for (const f of sub.frames) ctl(sub, 'ack', { id: f.readUInt32BE(0) });
  const placements = sub.data.filter((d) => d.t === 'subsurface').length;
  ctl(sub, 'configure', { id: win.id, width: 400, height: 300 });
  const moved = await until(() => sub.data.filter((d) => d.t === 'subsurface').length > placements);
  const last = sub.data.filter((d) => d.t === 'subsurface').pop();
  check('a move set before the parent commits lands with that commit',
    moved && last?.x === 60 && last?.y === 50, last ? `${last.x},${last.y}` : 'no new placement');

  ws.send(JSON.stringify({ t: 'close', id: sub.id }));
  await sleep(300);

  // A 2x screen. The size the shell asks for is logical — xdg configure and
  // wl_output speak nothing else — and the application paints twice as many
  // pixels into it. Sending physical pixels as the configure was the bug that
  // put a 6904x3900 Firefox into a 1728-pixel window: told to be twice its
  // size, it drew that at 2x, and the window that followed its size doubled
  // on every round.
  // The output file is written by every launch of the fixture; only this one's counts.
  if (process.env.WD_TEST_OUTPUT) { try { fs.unlinkSync(process.env.WD_TEST_OUTPUT); } catch { /* not there yet */ } }
  const hi = open('wayland', 'session', { appId: subApp.id, width: 320, height: 240, scale: 2 });
  await until(() => hi.data.some((d) => d.t === 'subsurface') && hi.frames.length >= 2);
  const hiWin = hi.data.find((d) => d.t === 'window');
  const hiPlaced = hi.data.find((d) => d.t === 'subsurface');
  const hiFrames = hi.frames.map(decodeFrame);
  const hiMain = hiFrames.find((f) => f.id === hiWin?.id);
  const hiChild = hiFrames.find((f) => f.id === hiPlaced?.id);
  check('at scale 2 the window is announced at the logical size asked for',
    hiWin?.width === 320 && hiWin?.height === 240, hiWin ? `${hiWin.width}x${hiWin.height}` : 'no window');
  check('and the frame carries twice as many pixels each way',
    hiMain?.fullWidth === 640 && hiMain?.fullHeight === 480, hiMain ? `${hiMain.fullWidth}x${hiMain.fullHeight}` : 'no frame');
  check('and says so, so the browser shows it at the size it was asked for',
    hiMain?.scale === 2, `scale ${hiMain?.scale}`);
  check('the subsurface keeps its logical position and doubles its pixels',
    hiPlaced?.x === 40 && hiPlaced?.y === 30 && hiChild?.fullWidth === 240 && hiChild?.fullHeight === 160,
    hiChild ? `${hiPlaced?.x},${hiPlaced?.y} ${hiChild.fullWidth}x${hiChild.fullHeight}` : 'no frame');
  // A click is measured by the browser in the frame's pixels — 2x as many as
  // the surface has coordinates — and must arrive in the surface's. Passed
  // through unscaled, every click on a HiDPI screen landed at twice its
  // distance from the corner, which read as "draws, never responds".
  const pointerFile = process.env.WD_TEST_POINTER;
  if (pointerFile && hiWin) {
    try { fs.unlinkSync(pointerFile); } catch { /* not there yet */ }
    ctl(hi, 'pointer', { id: hiWin.id, kind: 0, x: 80, y: 60, arg: 0, value: 0 });
    const landed = await until(() => fs.existsSync(pointerFile) && fs.readFileSync(pointerFile, 'utf8').trim());
    const where = landed ? fs.readFileSync(pointerFile, 'utf8').trim() : '';
    check('a click at 80,60 in the 2x frame arrives at 40,30 on the surface',
      where === 'window 40 30', where || 'the application saw no pointer');
  }
  // What the screen says it is. The mode is in its own pixels and xdg-output
  // says the logical size outright. Xwayland sizes the X screen from the
  // second when it is offered and from the mode when it is not — which at
  // scale 2 made the X screen twice the window, and an X menu keeping itself
  // on screen kept itself on one that does not exist.
  const outputFile = process.env.WD_TEST_OUTPUT;
  if (outputFile) {
    const said = await until(() => fs.existsSync(outputFile) && /logical [1-9]/.test(fs.readFileSync(outputFile, 'utf8')));
    const line = said ? fs.readFileSync(outputFile, 'utf8').trim() : '';
    check('the output names its logical size, which is the window and not the mode',
      line === 'mode 640x480 logical 320x240 scale 2', line || 'the application heard no output');
  }
  ws.send(JSON.stringify({ t: 'close', id: hi.id }));
  await sleep(300);

  // The same screen, and an application that has never heard of output
  // scale — every X client through Xwayland, SDL without HiDPI. It draws one
  // pixel per logical one, and the browser used to assume the screen's scale
  // for every frame and show it at half size. The frame says what it was
  // drawn at; the browser magnifies it to the box.
  if (apps.some((a) => a.id === 'wd-test-unscaled')) {
    const lo = open('wayland', 'session', { appId: 'wd-test-unscaled', width: 320, height: 240, scale: 2 });
    await until(() => lo.data.some((d) => d.t === 'window') && lo.frames.length >= 1);
    const loWin = lo.data.find((d) => d.t === 'window');
    const loMain = lo.frames.map(decodeFrame).find((f) => f.id === loWin?.id);
    check('an application drawing at 1x on a 2x screen sends a 1x frame that says so',
      loMain?.fullWidth === 320 && loMain?.fullHeight === 240 && loMain?.scale === 1,
      loMain ? `${loMain.fullWidth}x${loMain.fullHeight} at scale ${loMain.scale}` : 'no frame');
    ws.send(JSON.stringify({ t: 'close', id: lo.id }));
    await sleep(300);
  }

  // The same screen, and an application that says a surface's logical size
  // through wp_viewport and never calls set_buffer_scale on it — which is
  // what Firefox does for the subsurface its whole interface is drawn in, and
  // the only thing it does: without a viewporter it attaches the 2x buffer and
  // says nothing. 0.4.0 took that silence at its word and showed Firefox at
  // twice its size on every HiDPI screen.
  if (apps.some((a) => a.id === 'wd-test-viewport')) {
    const vp = open('wayland', 'session', { appId: 'wd-test-viewport', width: 320, height: 240, scale: 2 });
    await until(() => vp.data.some((d) => d.t === 'subsurface') && vp.frames.length >= 2);
    const vpPlaced = vp.data.find((d) => d.t === 'subsurface');
    const vpChild = vp.frames.map(decodeFrame).find((f) => f.id === vpPlaced?.id);
    check('a subsurface sized through wp_viewport sends a 2x frame that says so',
      vpChild?.fullWidth === 240 && vpChild?.fullHeight === 160 && vpChild?.scale === 2,
      vpChild ? `${vpChild.fullWidth}x${vpChild.fullHeight} at scale ${vpChild.scale}` : 'no frame');
    ws.send(JSON.stringify({ t: 'close', id: vp.id }));
    await sleep(300);
  }

  /* -------------------------------------------------------------- */
  /* An X11 application, through an X server started for it          */
  /* -------------------------------------------------------------- */

  // Plain xcb, launched like any application under the DISPLAY the compositor
  // sets — the whole path, the lazily started Xwayland included, rather than
  // the window manager on its own. Skipped where no Xwayland is installed.
  if (xOffered && apps.some((a) => a.id === 'wd-test-x11')) {
    const xs = open('wayland', 'session', { appId: 'wd-test-x11', width: 320, height: 240, scale: 2 });
    const isMain = (d) => d.t === 'window' && d.title === 'X Fixture';
    const xDrew = await until(() => {
      const main = xs.data.find(isMain);
      return main && xs.frames.some((f) => decodeFrame(f).id === main.id);
    }, 15000);
    const xMain = xs.data.find(isMain);
    const xLogs = xs.data.filter((d) => d.t === 'log').map((d) => d.message);
    check('an X11 application opens a window, through an X server started for it',
      xDrew && xLogs.some((l) => /started Xwayland/.test(l)),
      xMain ? `w${xMain.id} ${xMain.width}x${xMain.height} "${xMain.title}"` : (xs.error ?? 'no window'));
    check('named by its class, as a Wayland application is by its app_id',
      xMain?.appId === 'WDX11Fixture', xMain?.appId ?? 'no app id');
    const xFrame = xDrew ? xs.frames.map(decodeFrame).find((f) => f.id === xMain.id) : null;
    check('its frame is the window at 1x on the 2x screen, and says so',
      xFrame?.fullWidth === 320 && xFrame?.fullHeight === 240 && xFrame?.scale === 1,
      xFrame ? `${xFrame.fullWidth}x${xFrame.fullHeight} at scale ${xFrame.scale}` : 'no frame');
    await until(() => xs.data.some((d) => d.t === 'popup'), 5000);
    const xPopup = xs.data.find((d) => d.t === 'popup');
    check('an override-redirect window is a popup placed over it',
      xPopup && xPopup.parent === xMain?.id && xPopup.x === 40 && xPopup.y === 30 &&
        xPopup.width === 100 && xPopup.height === 60,
      xPopup ? `parent w${xPopup.parent} at ${xPopup.x},${xPopup.y} ${xPopup.width}x${xPopup.height}` : 'no popup');
    await until(() => xs.data.some((d) => d.t === 'window' && d.title === 'X Dialog'), 5000);
    const xDialog = xs.data.find((d) => d.t === 'window' && d.title === 'X Dialog');
    check('a transient window is a dialog of it',
      xDialog && xDialog.parent === xMain?.id, xDialog ? `parent w${xDialog.parent}` : 'no dialog');
    await until(() => xs.data.some((d) => d.t === 'copy'), 5000);
    const xCopy = xs.data.find((d) => d.t === 'copy');
    check('what it copies reaches the browser as a copy',
      xCopy?.text === 'from-x ñ€', JSON.stringify(xCopy?.text ?? 'no copy'));
    // An X client draws in the window's own pixels whatever the scale, so the
    // browser's measurement in frame pixels is already the surface's — unlike
    // the 2x case above, nothing is to be halved. Aimed clear of the popup
    // and the dialog, which would take the pointer instead.
    const xPointerFile = process.env.WD_TEST_XPOINTER;
    if (xPointerFile && xMain) {
      try { fs.unlinkSync(xPointerFile); } catch { /* not there yet */ }
      ctl(xs, 'pointer', { id: xMain.id, kind: 0, x: 200, y: 150, arg: 0, value: 0 });
      const landed = await until(() => fs.existsSync(xPointerFile) && fs.readFileSync(xPointerFile, 'utf8').trim(), 5000);
      const where = landed ? fs.readFileSync(xPointerFile, 'utf8').trim() : '';
      check('a pointer at 200,150 in its 1x frame arrives at 200,150',
        where === 'window 200 150', where || 'the application saw no pointer');
      // The fixture sets no cursor, so it shows the root window's — which a
      // rootless Xwayland has none of until the window manager provides one,
      // and "none" reaches the browser as "hide the pointer". Tk, SDL and
      // xmessage windows all lost the arrow this way; xfontsel sets its own.
      await sleep(500);
      const hid = xs.data.some((d) => d.t === 'cursor' && d.shape === 0);
      check('and the browser keeps its arrow over a window that sets no cursor of its own',
        !hid, hid ? 'told to hide the pointer' : 'never told to hide the pointer');
    }
    // The shell tells a window the size it chose for itself, and to an X
    // window that is a command: an echo arriving after the application had
    // already picked another size forced it back, and DOSBox-X and the shell
    // resized each other for as long as Windows 98 took to boot. A size the
    // person asked for is still binding.
    if (xMain) {
      for (const f of xs.frames) ctl(xs, 'ack', { id: f.readUInt32BE(0) });
      const framesBefore = xs.frames.length;
      const at = (w, h) => xs.frames.slice(framesBefore).map(decodeFrame)
        .some((f) => f.id === xMain.id && f.fullWidth === w && f.fullHeight === h);
      ctl(xs, 'configure', { id: xMain.id, width: 300, height: 200, echo: true });
      await sleep(700);
      for (const f of xs.frames) ctl(xs, 'ack', { id: f.readUInt32BE(0) });
      check('a configure that only echoes a size the application has moved on from does not resize its X window',
        !at(300, 200), at(300, 200) ? 'resized to 300x200' : 'still 320x240');
      ctl(xs, 'configure', { id: xMain.id, width: 300, height: 200 });
      const sized = await until(() => {
        for (const f of xs.frames) ctl(xs, 'ack', { id: f.readUInt32BE(0) });
        return at(300, 200);
      }, 5000);
      check('while a size the person asked for resizes it', sized, sized ? 'now 300x200' : 'no frame at 300x200');
    }
    // The ✕ is WM_DELETE_WINDOW to an X client; this one honours it by exiting.
    if (xMain) ctl(xs, 'closeWindow', { id: xMain.id });
    const xClosed = await until(() => xs.closed, 8000);
    check('closing the window asks the application, which exits, and the session ends cleanly',
      xClosed && !xs.error, xs.error ?? (xClosed ? 'closed' : 'still open'));
  }

  // Xwayland sizes its X screen from the output and clamps the pointer to
  // it. The output is the shell's starting box, and a window that then
  // grows past it — an SDL game 800 high on a 646-high box — had an edge no
  // click could reach: every click below it landed on its last row. The
  // screen grows to hold an X window, so the pointer reaches all of it.
  if (xOffered && apps.some((a) => a.id === 'wd-test-x11') && process.env.WD_TEST_XPOINTER) {
    const xPointerFile = process.env.WD_TEST_XPOINTER;
    try { fs.unlinkSync(xPointerFile); } catch { /* not there yet */ }
    const xg = open('wayland', 'session', { appId: 'wd-test-x11', width: 200, height: 150 });
    const grew = await until(() => xg.data.some((d) => d.t === 'window' && d.title === 'X Fixture') && xg.frames.length > 0, 15000);
    const gMain = xg.data.find((d) => d.t === 'window' && d.title === 'X Fixture');
    if (grew) ctl(xg, 'pointer', { id: gMain.id, kind: 0, x: 300, y: 230, arg: 0, value: 0 });
    // Not the first report: X puts its pointer in the middle of the screen
    // before anybody has moved it, so a window mapped there says "100 75"
    // at birth, and that is not an answer to the question asked here.
    const xWhere = () => { try { return fs.readFileSync(xPointerFile, 'utf8').trim(); } catch { return ''; } };
    if (grew) await until(() => xWhere() === 'window 300 230', 5000);
    const where = grew ? xWhere() : '';
    check('a pointer at 300,230 in an X window larger than the 200x150 output arrives at 300,230, not at the output\'s edge',
      where === 'window 300 230', where || (grew ? 'the application saw no pointer' : 'no window'));
    if (gMain) ctl(xg, 'closeWindow', { id: gMain.id });
    await until(() => xg.closed, 8000);
  }

  if (xOffered && apps.some((a) => a.id === 'wd-test-x11-paste')) {
    const xPasteFile = process.env.WD_TEST_XPASTE;
    try { fs.unlinkSync(xPasteFile); } catch { /* not there yet */ }
    const xp = open('wayland', 'session', { appId: 'wd-test-x11-paste', width: 320, height: 240 });
    await until(() => xp.data.some((d) => d.t === 'window'), 15000);
    ctl(xp, 'paste', { text: 'from-the-browser ñ€' });
    const pasted = await until(() => fs.existsSync(xPasteFile) && fs.readFileSync(xPasteFile, 'utf8').length > 0, 5000);
    const read = pasted ? fs.readFileSync(xPasteFile, 'utf8') : '';
    check('what the browser pastes is what an X client reads from CLIPBOARD',
      read === 'from-the-browser ñ€', pasted ? JSON.stringify(read) : 'nothing read');
    ws.send(JSON.stringify({ t: 'close', id: xp.id }));
    await sleep(300);
  }

  // The compositor cannot see an X client, only its windows. A launcher that
  // forked the X program and returned used to end the session at the launch
  // grace, five seconds in, with Windows 98 mid-boot; and without the other
  // half it would never have ended at all.
  if (xOffered && apps.some((a) => a.id === 'wd-test-x11-launcher')) {
    const xl = open('wayland', 'session', { appId: 'wd-test-x11-launcher', width: 320, height: 240 });
    const up = await until(() => xl.data.some((d) => d.t === 'window'), 15000);
    const seenAt = Date.now();
    await sleep(5600);
    check('a launcher that forked its X program and returned does not end the session at the launch grace',
      up && !xl.closed, xl.error ?? (xl.closed ? 'closed early' : up ? 'open at 5.6 s' : 'no window'));
    const ended = await until(() => xl.closed, 6000);
    check('and the session ends when the X application destroys its last window',
      ended && !xl.error, xl.error ?? (ended ? `after ${((Date.now() - seenAt) / 1000).toFixed(1)} s` : 'still open'));
  }

  /* -------------------------------------------------------------- */
  /* A window put away is hidden, not closed; a dead client's is closed */
  /* -------------------------------------------------------------- */

  // A toolkit hides a window by committing no buffer, and the compositor
  // used to say nothing: the shell kept the last frame of a window that was
  // no longer there, and showed the application's next window as a dialog
  // over it. Hidden drops the picture and keeps the id; drawing again
  // announces the window again, whole.
  if (apps.some((a) => a.id === 'wd-test-hides')) {
    const hd = open('wayland', 'session', { appId: 'wd-test-hides', width: 320, height: 240 });
    await until(() => hd.data.some((d) => d.t === 'window') && hd.frames.length >= 1);
    const hdWin = hd.data.find((d) => d.t === 'window');
    for (const f of hd.frames) ctl(hd, 'ack', { id: f.readUInt32BE(0) });
    const framesBefore = hd.frames.length;
    ctl(hd, 'configure', { id: hdWin.id, width: 400, height: 300 });
    const hidden = await until(() => hd.data.some((d) => d.t === 'hidden' && d.id === hdWin.id), 5000);
    check('a window that commits no buffer is reported hidden, not closed',
      hidden && !hd.data.some((d) => d.t === 'closed'),
      hd.data.filter((d) => d.t === 'hidden' || d.t === 'closed').map((d) => `${d.t} w${d.id}`).join(', ') || 'neither');
    const back = await until(() =>
      hd.data.filter((d) => d.t === 'window' && d.id === hdWin.id).length >= 2 &&
      hd.frames.length > framesBefore, 5000);
    const again = back ? decodeFrame(hd.frames[hd.frames.length - 1]) : null;
    check('and announced again, whole, when it draws again',
      back && again.id === hdWin.id && again.width === again.fullWidth && again.fullWidth === 400,
      again ? `w${again.id} ${again.width}x${again.height} of ${again.fullWidth}x${again.fullHeight}` : 'never came back');
    check('with the session open throughout', !hd.closed, hd.error ?? 'open');
    ws.send(JSON.stringify({ t: 'close', id: hd.id }));
    await sleep(300);
  }

  // An application that has copied goes on believing it owns the clipboard
  // until it is told otherwise. Never told, GTK ignored the browser's offer
  // and pasted its own earlier text: copy in the application, copy anywhere
  // else in the desktop, paste back, and the old text came out.
  if (apps.some((a) => a.id === 'wd-test-copies') && process.env.WD_TEST_CLIPBOARD) {
    const clipFile = process.env.WD_TEST_CLIPBOARD;
    const clipState = () => { try { return fs.readFileSync(clipFile, 'utf8'); } catch { return ''; } };
    try { fs.unlinkSync(clipFile); } catch { /* not there yet */ }
    const cp = open('wayland', 'session', { appId: 'wd-test-copies', width: 320, height: 240 });
    const owned = await until(() => clipState() === 'owner' &&
      cp.data.some((d) => d.t === 'copy'), 8000);
    check('text an application copies reaches the browser',
      owned && cp.data.find((d) => d.t === 'copy')?.text === 'from-the-fixture',
      JSON.stringify(cp.data.find((d) => d.t === 'copy')?.text ?? 'no copy'));
    await sleep(300);
    check('and the application is left as the clipboard\'s owner until something else is copied',
      clipState() === 'owner', clipState() || 'no report');
    ctl(cp, 'paste', { text: 'from-the-browser' });
    const told = await until(() => clipState() === 'cancelled', 5000);
    check('an application that had copied is told when the browser\'s clipboard replaces its own',
      told, told ? '' : `the application still believes it is the ${clipState() || 'owner'}`);
    check('with the session open throughout', !cp.closed, cp.error ?? 'open');
    ws.send(JSON.stringify({ t: 'close', id: cp.id }));
    await sleep(300);
  }

  // libwayland destroys a dead client's resources in id order, wl_surface
  // before xdg_surface, and the compositor found the server through the
  // surface — so a helper that exited with its dialog up (zenity, for
  // DOSBox-X) was never reported closed, and the shell kept the dialog as
  // the application's window.
  if (apps.some((a) => a.id === 'wd-test-helper')) {
    const hp = open('wayland', 'session', { appId: 'wd-test-helper', width: 320, height: 240 });
    await until(() => hp.data.filter((d) => d.t === 'window').length >= 2, 8000);
    const wins = hp.data.filter((d) => d.t === 'window');
    const gone = await until(() => hp.data.some((d) => d.t === 'closed'), 8000);
    const closedId = hp.data.find((d) => d.t === 'closed')?.id;
    check('a helper process that exits with its window up has that window reported closed',
      gone && wins.some((w) => w.id === closedId),
      gone ? `closed w${closedId} of ${wins.map((w) => `w${w.id}`).join(', ')}` : `no closed; windows ${wins.map((w) => `w${w.id}`).join(', ')}`);
    check('and the application\'s own window stays', !hp.closed && wins.length === 2, hp.error ?? `${wins.length} windows`);
    ws.send(JSON.stringify({ t: 'close', id: hp.id }));
    await sleep(300);
  }
} else {
  console.log('SKIP  subsurfaces — compositor/build/subsurface-client is not built (needs libwayland-client)');
}

/* ---------------------------------------------------------------- */
/* The portal: a file dialog a confined application cannot draw      */
/* ---------------------------------------------------------------- */

// Firefox in its snap does not open a file dialog of its own: it asks
// org.freedesktop.portal.Desktop on the session bus for one and waits for a
// Response signal. With nobody on that name the dialog never appears and
// nothing says why. The service owns the name on every bus it hands an
// application and the browser answers. Here the test is the application.
const portalApp = apps.find((a) => a.id === 'wd-test-portal');
if (portalApp && process.env.WD_TEST_BUS) {
  const { DBus, Variant } = await import('../server/dist/server/src/dbus.js');
  const busFile = process.env.WD_TEST_BUS;
  try { fs.unlinkSync(busFile); } catch { /* first run */ }
  const pa = open('wayland', 'session', { appId: portalApp.id, width: 320, height: 240 });
  const haveBus = await until(() =>
    fs.existsSync(busFile) && fs.readFileSync(busFile, 'utf8').length > 0 && pa.frames.length >= 1, 15000);
  check('the application is told which bus its session is on', haveBus,
    haveBus ? '' : (pa.error ?? 'no bus address written'));
  if (haveBus) {
    const DESKTOP = 'org.freedesktop.portal.Desktop';
    const PATH = '/org/freedesktop/portal/desktop';
    const CHOOSER = 'org.freedesktop.portal.FileChooser';
    const bus = await DBus.connect(fs.readFileSync(busFile, 'utf8'));
    const signals = [];
    bus.onSignal = (m) => signals.push(m);
    await bus.addMatch("type='signal',interface='org.freedesktop.portal.Request'");
    const responseTo = (handle) => signals.find((s) => s.path === handle && s.member === 'Response');
    const askedFor = (handle) => pa.data.find((d) => d.t === 'portal' && d.id === handle);
    const request = (member, token, extra = []) =>
      bus.call({
        destination: DESKTOP, path: PATH, interface: CHOOSER, member, signature: 'ssa{sv}',
        body: ['', 'Open a file', new Map([['handle_token', new Variant('s', token)], ...extra])],
      }).then((r) => r.body[0]);

    // GTK asks the version before it asks for anything else.
    let version;
    try {
      const got = await bus.call({
        destination: DESKTOP, path: PATH, interface: 'org.freedesktop.DBus.Properties',
        member: 'Get', signature: 'ss', body: [CHOOSER, 'version'],
      });
      version = got.body[0]?.value;
    } catch (err) {
      version = String(err);
    }
    check('the portal answers on that bus with a FileChooser version',
      typeof version === 'number' && version >= 3, String(version));

    const handle = await request('OpenFile', 'wdtest1', [
      ['multiple', new Variant('b', true)],
      ['filters', new Variant('a(sa(us))', [['Text', [[0, '*.txt']]], ['All', [[0, '*']]]])],
      ['current_folder', new Variant('ay', new TextEncoder().encode('/tmp\0'))],
    ]);
    const expected = `/org/freedesktop/portal/desktop/request/${bus.uniqueName.slice(1).replace(/\./g, '_')}/wdtest1`;
    check('OpenFile returns the handle the application predicted from its token',
      handle === expected, String(handle));
    await until(() => askedFor(handle), 5000);
    const asked = askedFor(handle);
    check('and the browser is asked to show the dialog',
      asked?.kind === 'open' && asked?.multiple === true,
      asked ? JSON.stringify({ kind: asked.kind, multiple: asked.multiple }) : 'nothing arrived');
    check('with the title, filters and starting folder the application gave',
      asked?.title === 'Open a file' && asked?.currentFolder === '/tmp' &&
        asked?.filters?.[0]?.patterns?.[0] === '*.txt' && asked?.filters?.length === 2,
      asked ? `"${asked.title}" in ${asked.currentFolder}, ${asked.filters?.map((f) => f.name).join('/')}` : '');

    ctl(pa, 'portal', { id: handle, uris: ['file:///tmp/a.txt', 'file:///tmp/b%20c.txt', '/tmp/not-a-uri'] });
    await until(() => responseTo(handle), 5000);
    const answered = responseTo(handle);
    const uris = answered?.body?.[1]?.get('uris')?.value;
    check('the choice reaches the application as a Response signal, code 0',
      answered?.body?.[0] === 0, answered ? `code ${answered.body[0]}` : 'no signal');
    check('carrying the chosen file URIs and nothing that is not one',
      Array.isArray(uris) && uris.length === 2 && uris[1] === 'file:///tmp/b%20c.txt', JSON.stringify(uris));

    // Cancelled in the browser.
    const saveHandle = await request('SaveFile', 'wdtest2', [['current_name', new Variant('s', 'notes.txt')]]);
    await until(() => askedFor(saveHandle), 5000);
    const save = askedFor(saveHandle);
    check('a save dialog carries the name the application suggested',
      save?.kind === 'save' && save?.currentName === 'notes.txt', save ? `${save.kind} ${save.currentName}` : 'nothing arrived');
    ctl(pa, 'portal', { id: saveHandle, uris: null });
    await until(() => responseTo(saveHandle), 5000);
    check('cancelling in the browser answers with code 1',
      responseTo(saveHandle)?.body?.[0] === 1, `code ${responseTo(saveHandle)?.body?.[0]}`);

    // Withdrawn by the application, which is what happens when its window
    // closes with the dialog still up.
    const third = await request('OpenFile', 'wdtest3');
    await until(() => askedFor(third), 5000);
    await bus.call({ destination: DESKTOP, path: third, interface: 'org.freedesktop.portal.Request', member: 'Close' });
    await until(() => responseTo(third) && pa.data.some((d) => d.t === 'portal-close' && d.id === third), 5000);
    check('an application that closes its request takes the dialog down, code 2',
      responseTo(third)?.body?.[0] === 2 && pa.data.some((d) => d.t === 'portal-close' && d.id === third),
      `code ${responseTo(third)?.body?.[0]}`);
    bus.close();
  }
  ws.send(JSON.stringify({ t: 'close', id: pa.id }));
  await sleep(300);
} else if (!portalApp) {
  console.log('SKIP  portal — compositor/build/subsurface-client is not built (needs libwayland-client)');
}

/* Damage tracking is the whole bandwidth story: after the first frame, a
 * redraw should cost a fraction of a full one. Only assert it if the
 * application actually redrew something small on its own. */
const partial = session.frames
  .map(decodeFrame)
  .find((f) => f.width < f.fullWidth || f.height < f.fullHeight);
if (partial) {
  check('a partial redraw ships only the damaged rectangle',
    partial.wire < first.wire / 4,
    `${partial.width}x${partial.height} in ${partial.wire} bytes vs a full ${first.wire}`);
}

/* ------------------------------------------------------------------ */
/* Input                                                              */
/* ------------------------------------------------------------------ */

/** Waits until no frame has arrived for `quiet` ms, so a redraw stands out. */
const settle = async (quiet = 1200, limit = 8000) => {
  const deadline = Date.now() + limit;
  let count = session.frames.length;
  let since = Date.now();
  while (Date.now() < deadline) {
    ackAll();
    await sleep(200);
    if (session.frames.length !== count) {
      count = session.frames.length;
      since = Date.now();
    } else if (Date.now() - since >= quiet) {
      return true;
    }
  }
  return false;
};

/** Did the application redraw in response to what we just sent? */
const redrew = async (from, ms = 4000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    ackAll();
    if (session.frames.length > from) return true;
    await sleep(100);
  }
  return false;
};

const idle = await settle();
check('the application goes quiet when left alone', idle,
  idle ? '' : 'it never stopped redrawing, so input cannot be judged');

if (idle) {
  const size = decodeFrame(session.frames[session.frames.length - 1]);

  /* Keyboard: evdev 8 is Digit7 on any layout, since these are physical keys. */
  let before = session.frames.length;
  ctl(session, 'key', { id: windowMessage.id, keycode: 8, pressed: true });
  await sleep(60);
  ctl(session, 'key', { id: windowMessage.id, keycode: 8, pressed: false });
  check('a keystroke reaches the application', await redrew(before));

  /* Pointer: hovering the lower half lands on a keypad and prelights it.
   * This is also the regression test for the window-geometry offset — the
   * surface is bigger than the image we send, and a click that ignores that
   * lands in the wrong place entirely. */
  await settle(800, 4000);
  before = session.frames.length;
  const hx = Math.round(size.fullWidth * 0.2);
  const hy = Math.round(size.fullHeight * 0.85);
  ctl(session, 'pointer', { id: windowMessage.id, kind: 1, x: hx, y: hy });
  check('the pointer reaches the application', await redrew(before),
    `hovered ${hx},${hy} of ${size.fullWidth}x${size.fullHeight}`);

  /* A click has to be accepted too, and must not tear the channel down. */
  before = session.frames.length;
  ctl(session, 'pointer', { id: windowMessage.id, kind: 3, x: hx, y: hy, arg: 0, value: 1 });
  await sleep(80);
  ctl(session, 'pointer', { id: windowMessage.id, kind: 3, x: hx, y: hy, arg: 0, value: 0 });
  const clicked = await redrew(before);
  check('a click reaches the application', clicked);
  check('the session survives input', !session.closed, session.error);

  /* Garbage must be refused rather than forwarded. */
  ctl(session, 'key', { id: windowMessage.id, keycode: 999999, pressed: true });
  ctl(session, 'pointer', { id: windowMessage.id, kind: 42, x: 0, y: 0 });
  ctl(session, 'pointer', { id: 9999, kind: 1, x: 0, y: 0 });
  await sleep(500);
  check('nonsense input does not kill the session', !session.closed, session.error);
}

/* ------------------------------------------------------------------ */
/* Menus, and windows that are not the main one                        */
/* ------------------------------------------------------------------ */

/** Sends a key by evdev code, press and release. */
const tap = async (keycode, id = windowMessage.id) => {
  ctl(session, 'key', { id, keycode, pressed: true });
  await sleep(60);
  ctl(session, 'key', { id, keycode, pressed: false });
};

const messagesOf = (t) => session.data.filter((d) => d.t === t);

if (idle) {
  /*
   * F10 opens the primary menu in a GTK application, which avoids this test
   * needing to know where any button is.
   */
  const popupsBefore = messagesOf('popup').length;
  await tap(68); // KEY_F10
  const opened = await until(() => {
    ackAll();
    return messagesOf('popup').length > popupsBefore;
  }, 8000);
  check('a menu opens as a popup', opened);

  if (opened) {
    const popup = messagesOf('popup').at(-1);
    check('the popup names its parent', popup.parent === windowMessage.id,
      `parent ${popup.parent}`);
    check('the popup has a size', popup.width > 0 && popup.height > 0,
      `${popup.width}x${popup.height}`);

    /* The whole point of the positioner: a menu placed outside the window is
     * a menu nobody can click. Measured against the *window's* last frame —
     * the popup has frames of its own by now. */
    const win = session.frames
      .map(decodeFrame)
      .filter((f) => f.id === windowMessage.id)
      .at(-1);
    const within =
      popup.x >= 0 && popup.y >= 0 &&
      popup.x + popup.width <= win.fullWidth + 1 &&
      popup.y + popup.height <= win.fullHeight + 1;
    check('the popup is placed inside the window', within,
      `${popup.x},${popup.y} ${popup.width}x${popup.height} in ` +
        `${win.fullWidth}x${win.fullHeight}`);

    /* Its own frames arrive under its own id. */
    const drew = await until(() => {
      ackAll();
      return session.frames.some((f) => f.readUInt32BE(0) === popup.id);
    }, 6000);
    check('the popup renders', drew);

    /* Escape reaches the menu, not the window, because the menu holds a
     * grab — that is what closes it. */
    await tap(1); // KEY_ESC
    const gone = await until(
      () => messagesOf('closed').some((d) => d.id === popup.id), 6000);
    check('Escape closes the menu', gone);
  }

  /* Ctrl+N opens a second toplevel: a window that is not the main one. */
  await settle(800, 4000);
  const windowsBefore = messagesOf('window').length;
  ctl(session, 'key', { id: windowMessage.id, keycode: 29, pressed: true }); // Ctrl
  await tap(49); // KEY_N
  ctl(session, 'key', { id: windowMessage.id, keycode: 29, pressed: false });
  const second = await until(() => {
    ackAll();
    return messagesOf('window').length > windowsBefore;
  }, 8000);
  check('a second toplevel is reported as its own window', second,
    second ? '' : 'no extra window appeared');
  if (second) {
    const extra = messagesOf('window').at(-1);
    check('it carries its own id', extra.id !== windowMessage.id);
    ctl(session, 'closeWindow', { id: extra.id });
  }
}

/* ------------------------------------------------------------------ */
/* Cursor and clipboard                                               */
/* ------------------------------------------------------------------ */

if (idle) {
  check('the session reports the keyboard layout it loaded',
    typeof session.info?.layout === 'string' && session.info.layout.length > 0,
    session.info?.layout);

  /*
   * Copying out. Select all and copy: whatever the application puts on its
   * clipboard has to come back to us as text.
   */
  const copiesBefore = messagesOf('copy').length;
  ctl(session, 'key', { id: windowMessage.id, keycode: 29, pressed: true });
  await tap(30); // Ctrl+A
  await tap(46); // Ctrl+C
  ctl(session, 'key', { id: windowMessage.id, keycode: 29, pressed: false });

  const copied = await until(() => {
    ackAll();
    return messagesOf('copy').length > copiesBefore;
  }, 8000);
  check('copying in the application reaches the browser', copied,
    copied ? JSON.stringify(messagesOf('copy').at(-1).text.slice(0, 40)) : 'nothing arrived');

  /* Pasting in. The compositor has to accept it without complaint; whether
   * the application takes it depends on the toolkit — see docs/wayland.md. */
  ctl(session, 'paste', { text: 'from-the-browser' });
  await sleep(400);
  check('the session survives a clipboard push', !session.closed, session.error);

  /* A cursor shape only arrives if the application asks for one, which it
   * does when the pointer is over something it can name. */
  const size = decodeFrame(session.frames.map(decodeFrame).length
    ? session.frames[session.frames.length - 1] : session.frames[0]);
  for (const [x, y] of [[0.5, 0.35], [0.5, 0.5], [0.2, 0.85]]) {
    ctl(session, 'pointer', {
      id: windowMessage.id, kind: 1,
      x: Math.round(size.fullWidth * x), y: Math.round(size.fullHeight * y),
    });
    await sleep(600);
    ackAll();
  }
  const cursors = messagesOf('cursor');
  check('the application drives the cursor shape', cursors.length > 0,
    cursors.map((c) => c.shape).join(','));
}

/* ------------------------------------------------------------------ */
/* Surviving the browser's connection                                   */
/* ------------------------------------------------------------------ */

// A connection that dropped for a second used to be a closed channel, and a
// closed channel killed the application. On a link that drops every few
// minutes nothing with a slow start ever got used: Firefox was killed four
// times in five minutes without once reaching the point of a keystroke. Now
// the session is kept — for ever by default, WD_WINDOW_GRACE seconds when
// set, 3 in the suite — and a window picks it back up by id, from the same
// tab, from a reload, or from a desktop that found it in the list.

/** Another browser connection, with the same bookkeeping as the first. */
const connectAnother = () =>
  new Promise((resolve, reject) => {
    const sock = new WebSocket(`ws://127.0.0.1:${PORT}/ws?t=${TOKEN}`);
    let next = 1;
    const chans = new Map();
    const conn = {
      ws: sock,
      open: (svc, m, a) => {
        const id = next++;
        const state = { id, info: null, data: [], frames: [], pieces: [], closed: false, error: undefined };
        chans.set(id, state);
        sock.send(JSON.stringify({ t: 'open', id, svc, m, a }));
        return state;
      },
      ctl: (channel, m, a) => sock.send(JSON.stringify({ t: 'ctl', id: channel.id, m, a })),
    };
    sock.on('error', reject);
    sock.on('message', (raw, isBinary) => {
      if (isBinary) {
        const buf = Buffer.from(raw);
        const channel = chans.get(buf.readUInt32BE(1));
        if (!channel) return;
        if (buf[0] === 0x02) {
          channel.pieces.push(buf.subarray(6));
          if (buf[5] === 0) return;
          channel.frames.push(Buffer.concat(channel.pieces));
          channel.pieces = [];
          return;
        }
        channel.frames.push(buf.subarray(5));
        return;
      }
      const msg = JSON.parse(raw.toString());
      if (msg.t === 'hello') resolve(conn);
      const c = chans.get(msg.id);
      if (!c) return;
      if (msg.t === 'opened') c.info = msg.d ?? {};
      else if (msg.t === 'data') c.data.push(msg.d);
      else if (msg.t === 'close') {
        c.closed = true;
        c.error = msg.e;
      }
    });
  });

{
  const first = await connectAnother();
  const held = first.open('wayland', 'session', { appId: target.id, width: 400, height: 300 });
  const drew = await until(() => held.data.some((d) => d.t === 'window') && held.frames.length > 0, 15000);
  check('a session to be dropped opened a window', drew, held.error ?? '');
  const heldId = held.info?.id;
  const heldSocket = held.info?.socket;
  check('a session names itself, for a window to pick it back up by',
    typeof heldId === 'string' && heldId.length > 0);
  check('and says how long it waits for one', held.info?.grace === 3, String(held.info?.grace));

  // The browser's connection drops mid-session: no close, just gone.
  first.ws.terminate();
  await sleep(1000);
  check('the application survives the loss of its connection',
    matching(`wdcomp --ipc -s ${heldSocket}`).length > 0);
  const listed = (await call('wayland', 'list')).find((s) => s.id === heldId);
  check('and a desktop that never saw it can find it, left without a window',
    listed?.attached === false && listed?.appId === target.id && typeof listed?.detachedAt === 'number',
    JSON.stringify(listed));

  const second = await connectAnother();
  const picked = second.open('wayland', 'attach', { id: heldId });
  const shown = await until(
    () => picked.data.some((d) => d.t === 'window') && picked.frames.length > 0, 10000);
  check('a window that comes back is shown the application again', shown,
    picked.error ?? `${picked.data.length} messages, ${picked.frames.length} frames`);
  check('and it is the same session, not a new launch',
    picked.info?.id === heldId && picked.info?.socket === heldSocket,
    `${picked.info?.socket} vs ${heldSocket}`);
  const relisted = (await call('wayland', 'list')).find((s) => s.id === heldId);
  check('the list now shows it has a window', relisted?.attached === true, JSON.stringify(relisted));
  if (shown) {
    const announced = picked.data.find((d) => d.t === 'window');
    const frame = decodeFrame(picked.frames[0]);
    check('the frame it is shown is the whole window',
      frame.x === 0 && frame.y === 0 && frame.width === frame.fullWidth && frame.height === frame.fullHeight,
      `${frame.width}x${frame.height} of ${frame.fullWidth}x${frame.fullHeight}`);
    check('of the window that was announced', frame.id === announced.id);
    check('with pixels in it', frame.pixels.length === frame.width * frame.height * 4 &&
      frame.pixels.some((b) => b !== 0));
    // The application was holding its frame callback for an acknowledgement
    // nobody sent; acknowledging now is what lets it draw again.
    const before = picked.frames.length;
    second.ctl(picked, 'ack', { id: frame.id });
    second.ctl(picked, 'configure', { id: announced.id, width: 360, height: 280 });
    const redrew = await until(() => {
      for (const f of picked.frames.slice(before)) second.ctl(picked, 'ack', { id: f.readUInt32BE(0) });
      return picked.frames.slice(before).some((f) => decodeFrame(f).fullWidth === 360);
    }, 10000);
    check('and the application is alive to its input: a resize comes back drawn', redrew);
  }

  // A third window picks it up: the second is told, as a terminal's is.
  const third = await connectAnother();
  const again = third.open('wayland', 'attach', { id: heldId });
  await until(() => again.info !== null || again.closed, 5000);
  await until(() => picked.closed, 3000);
  check('a newer window displaces the one before, which is told',
    picked.closed && /another window/i.test(picked.error ?? ''), picked.error ?? 'still open');
  const wrong = third.open('wayland', 'attach', { id: 'no-such-session' });
  await until(() => wrong.closed, 3000);
  check('picking up a session that does not exist is refused',
    wrong.closed && /gone/i.test(wrong.error ?? ''), wrong.error ?? '');

  // Closing the window — not losing it — ends the session as it always did.
  third.ws.send(JSON.stringify({ t: 'close', id: again.id }));
  const ended = await until(() => matching(`wdcomp --ipc -s ${heldSocket}`).length === 0, 10000);
  check('closing the window that holds a picked-up session ends it', ended);
  second.ws.close();
  third.ws.close();

  // Nobody comes back.
  const lone = await connectAnother();
  const orphan = lone.open('wayland', 'session', { appId: target.id, width: 400, height: 300 });
  await until(() => orphan.frames.length > 0, 15000);
  const orphanSocket = orphan.info?.socket;
  lone.ws.terminate();
  await sleep(1500);
  check('a session nobody has come back for is kept through the grace period',
    matching(`wdcomp --ipc -s ${orphanSocket}`).length > 0);
  const reapedOrphan = await until(() => matching(`wdcomp --ipc -s ${orphanSocket}`).length === 0, 10000);
  check('and ended when it runs out', reapedOrphan,
    reapedOrphan ? '' : `still alive: ${matching(`wdcomp --ipc -s ${orphanSocket}`).join(',')}`);
}

/* ------------------------------------------------------------------ */
/* Reaping                                                             */
/* ------------------------------------------------------------------ */

/* This session's own socket name, so a compositor belonging to another server
 * on the same machine cannot make this pass or fail. */
const socketName = session.info?.socket;
check('the session names its socket', typeof socketName === 'string' && socketName.length > 0);
// Not cosmetic: abstractions/wayland, which every snap and every confined .deb
// includes, allows `wayland-[0-9]*` under the runtime dir and no other name. A
// socket called anything else is one those applications cannot open.
check('the socket name is one AppArmor lets a confined application open',
  /^wayland-[0-9]+$/.test(socketName ?? ''), socketName);
const compositorsBefore = matching(`wdcomp --ipc -s ${socketName}`);
check('the compositor is running', compositorsBefore.length > 0);

ws.send(JSON.stringify({ t: 'close', id: session.id }));

const reaped = await until(() => matching(`wdcomp --ipc -s ${socketName}`).length === 0, 10000);
check('closing the channel reaps the compositor', reaped,
  reaped ? '' : `still alive: ${matching(`wdcomp --ipc -s ${socketName}`).join(',')}`);

// The compositor is a grandchild through dbus-run-session, so it only dies if
// the whole process group was signalled — killing just the direct child would
// leave both the bus and the application behind.
const busGone = await until(
  () => matching(`dbus-run-session -- .*${socketName}`).length === 0, 8000);
check('and the session bus wrapper with it', busGone,
  busGone ? '' : `still alive: ${matching(`dbus-run-session -- .*${socketName}`).join(',')}`);

ws.close();

console.log('');
const passed = results.filter(Boolean).length;
console.log(`${passed}/${results.length} checks passed`);
process.exit(passed === results.length ? 0 : 1);
