'use strict';

// Prevent any unhandled exception/rejection from crashing the server
process.on('uncaughtException', err => console.error('[eDEX-UI] uncaughtException:', err.message));
process.on('unhandledRejection', err => console.error('[eDEX-UI] unhandledRejection:', err?.message || err));

const express = require('express');
const http = require('http');
const { WebSocketServer, WebSocket } = require('ws');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { exec } = require('child_process');

const si = require('./src/node_modules/systeminformation');

let pty = null;
try {
    pty = require('node-pty');
    console.log('[eDEX-UI] ✓ node-pty loaded');
} catch (e) {
    console.warn('[eDEX-UI] ✗ node-pty unavailable:', e.message);
}

const app = express();
const server = http.createServer(app);
app.use(express.json());

app.use('/src', express.static(path.join(__dirname, 'src'), { index: false }));
app.use('/media', express.static(path.join(__dirname, 'media')));

const SETTINGS_PATH = path.join(os.tmpdir(), '.edex-ui-settings.json');
let settings = {
    shell: process.env.SHELL || '/bin/bash',
    theme: 'tron',
    keyboard: 'en-US',
    termFontSize: 15,
    clockHours: 24,
    nointro: false,
    hideDotfiles: false,
    fsListView: false,
};
try { Object.assign(settings, JSON.parse(fs.readFileSync(SETTINGS_PATH))); } catch (_) {}

// ─── API ────────────────────────────────────────────────────────────────────

app.get('/api/settings', (req, res) => res.json(settings));
app.post('/api/settings', (req, res) => {
    Object.assign(settings, req.body);
    try { fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2)); } catch (_) {}
    res.json({ ok: true });
});

app.get('/api/themes', (req, res) => {
    const dir = path.join(__dirname, 'src/assets/themes');
    const out = {};
    try {
        fs.readdirSync(dir).filter(f => f.endsWith('.json')).forEach(f => {
            try { out[f.slice(0, -5)] = JSON.parse(fs.readFileSync(path.join(dir, f))); } catch (_) {}
        });
    } catch (_) {}
    res.json(out);
});

app.get('/api/keyboards', (req, res) => {
    const dir = path.join(__dirname, 'src/assets/kb_layouts');
    const out = {};
    try {
        fs.readdirSync(dir).filter(f => f.endsWith('.json')).forEach(f => {
            try { out[f.slice(0, -5)] = JSON.parse(fs.readFileSync(path.join(dir, f))); } catch (_) {}
        });
    } catch (_) {}
    res.json(out);
});

app.get('/api/sysinfo', async (req, res) => {
    try {
        const [load, mem, battery, osData] = await Promise.all([
            si.currentLoad(),
            si.mem(),
            si.battery().catch(() => ({ hasBattery: false, percent: 100, isCharging: false })),
            si.osInfo().catch(() => ({ platform: os.platform(), distro: os.platform() })),
        ]);
        res.json({ load, mem, battery, os: osData, hostname: os.hostname(), uptime: os.uptime() });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/sysinfo/cpu', async (req, res) => {
    try {
        const [load, cpuData, temp] = await Promise.all([
            si.currentLoad(),
            si.cpu(),
            si.cpuTemperature().catch(() => ({ main: null })),
        ]);
        res.json({ load, cpu: cpuData, temp });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/sysinfo/processes', async (req, res) => {
    try {
        const procs = await si.processes();
        res.json(procs);
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/sysinfo/net', async (req, res) => {
    try {
        const [ifaces, stats, conns] = await Promise.all([
            si.networkInterfaces(),
            si.networkStats('*').catch(() => []),
            si.networkConnections().catch(() => []),
        ]);
        res.json({ ifaces, stats, connections: conns });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/fs', async (req, res) => {
    const dirpath = req.query.path || os.homedir();
    try {
        const entries = await fs.promises.readdir(dirpath, { withFileTypes: true });
        const items = await Promise.all(entries.map(async e => {
            let size = 0, mtime = null;
            try {
                const s = await fs.promises.lstat(path.join(dirpath, e.name));
                size = s.size; mtime = s.mtimeMs;
            } catch (_) {}
            return { name: e.name, isDir: e.isDirectory(), isFile: e.isFile(), isSymlink: e.isSymbolicLink(), size, mtime };
        }));
        const fsData = await si.fsSize().catch(() => []);
        // Find best matching mount point (longest matching prefix)
        const space = fsData
            .filter(f => f.mount && dirpath.startsWith(f.mount))
            .sort((a, b) => b.mount.length - a.mount.length)[0] || fsData[0] || null;
        res.json({ path: dirpath, items, space });
    } catch (e) { res.status(500).json({ error: e.message, path: dirpath }); }
});

app.get('/api/version', (req, res) => {
    res.json({ version: '2.2.8', ptyAvailable: !!pty });
});

// ─── PTY / WebSocket ─────────────────────────────────────────────────────────

const ptySessions = new Map();

function getOrCreate(id) {
    if (ptySessions.has(id)) return ptySessions.get(id);

    const session = { pty: null, clients: new Set(), cwd: process.env.HOME || '/', proc: 'bash' };
    ptySessions.set(id, session);

    if (!pty) return session;

    const shell = settings.shell || process.env.SHELL || '/bin/bash';
    let ptyProc;
    try {
        ptyProc = pty.spawn(shell, ['--login'], {
            name: 'xterm-256color',
            cols: 80, rows: 24,
            cwd: process.env.HOME || '/',
            env: {
                ...process.env,
                TERM: 'xterm-256color',
                COLORTERM: 'truecolor',
                TERM_PROGRAM: 'eDEX-UI',
                TERM_PROGRAM_VERSION: '2.2.8',
            },
        });
    } catch (e) {
        console.error('[eDEX-UI] Failed to spawn PTY:', e.message);
        return session;
    }

    session.pty = ptyProc;

    let cwdTimer = null;
    ptyProc.onData(data => {
        bcast(session, data);
        if (cwdTimer) clearTimeout(cwdTimer);
        cwdTimer = setTimeout(() => {
            try {
                const cwd = fs.readlinkSync(`/proc/${ptyProc._pid}/cwd`);
                if (cwd !== session.cwd) { session.cwd = cwd; bcastCtrl(session, { type: 'cwd', cwd }); }
            } catch (_) {}
            exec(`ps -o comm --no-headers --sort=+pid -g ${ptyProc._pid} 2>/dev/null | tail -1`, (err, out) => {
                if (!err) {
                    const p = (out || '').trim();
                    if (p && p !== session.proc) { session.proc = p; bcastCtrl(session, { type: 'process', process: p }); }
                }
            });
        }, 300);
    });

    ptyProc.onExit(() => {
        bcastCtrl(session, { type: 'exit' });
        ptySessions.delete(id);
    });

    return session;
}

function safeSend(ws, data) {
    try { if (ws.readyState === WebSocket.OPEN) ws.send(data); } catch (_) {}
}

function bcast(session, data) {
    session.clients.forEach(ws => safeSend(ws, data));
}

function bcastCtrl(session, msg) {
    const data = '\x00' + JSON.stringify(msg);
    session.clients.forEach(ws => safeSend(ws, data));
}

const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, sock, head) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/ws/terminal/')) {
        wss.handleUpgrade(req, sock, head, ws => {
            const id = url.pathname.replace('/ws/terminal/', '') || '0';
            onConnect(ws, id);
        });
    } else {
        sock.destroy();
    }
});

function onConnect(ws, id) {
    const session = getOrCreate(id);
    const isReconnect = session.clients.size > 0;
    session.clients.add(ws);

    if (!session.pty) {
        safeSend(ws, '\r\n\x1b[1;33m[eDEX-UI]\x1b[0m PTY module not available. Run npm run install-linux to enable.\r\n\r\n');
    } else {
        safeSend(ws, '\x00' + JSON.stringify({ type: 'cwd', cwd: session.cwd }));
        // Trigger a fresh shell prompt for newly connected / reconnected clients
        setTimeout(() => {
            try { session.pty.write('\r'); } catch (_) {}
        }, 150);
    }

    ws.on('message', msg => {
        const s = msg.toString();
        if (s[0] === '\x00') {
            try {
                const ctrl = JSON.parse(s.slice(1));
                if (ctrl.type === 'resize' && session.pty) {
                    try { session.pty.resize(Math.max(2, ctrl.cols), Math.max(2, ctrl.rows)); } catch (_) {}
                }
            } catch (_) {}
        } else if (session.pty) {
            session.pty.write(s);
        }
    });

    ws.on('close', () => session.clients.delete(ws));
    ws.on('error', () => session.clients.delete(ws));
}

app.post('/api/terminal/spawn', (req, res) => {
    const id = String(req.body?.id || Date.now());
    getOrCreate(id);
    res.json({ id });
});

app.delete('/api/terminal/:id', (req, res) => {
    const session = ptySessions.get(req.params.id);
    if (session?.pty) { try { session.pty.kill(); } catch (_) {} }
    ptySessions.delete(req.params.id);
    res.json({ ok: true });
});

// ─── Frontend ────────────────────────────────────────────────────────────────

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

server.listen(5000, '0.0.0.0', () => {
    console.log('[eDEX-UI] Server → http://0.0.0.0:5000');
    console.log(`[eDEX-UI] node-pty: ${pty ? '✓ available' : '✗ unavailable'}`);
});
