import { vi } from 'vitest';

// ---------------------------------------------------------------------------
// Minimal stand-in for the node / Electron modules NGDesktopFileService reaches
// through window.require: fs, os, chokidar, @electron/remote, electron, http(s), net.
// Every fs callback API answers through a per-path result table, so a test can make a
// single call fail by putting an Error in `fsErrors`. Streams, the http request and the
// Electron net request are small EventEmitters the test can drive.
// ---------------------------------------------------------------------------

export class FakeEmitter {
    private readonly listeners: Record<string, Array<(...a: any[]) => void>> = {};
    on(event: string, fn: (...a: any[]) => void) {
        (this.listeners[event] ??= []).push(fn);
        return this;
    }
    emit(event: string, ...args: any[]) {
        (this.listeners[event] ?? []).forEach(fn => fn(...args));
    }
    has(event: string) {
        return (this.listeners[event]?.length ?? 0) > 0;
    }
}

export class FakeWriteStream extends FakeEmitter {
    chunks: any[] = [];
    closed = false;
    write = vi.fn((chunk: any) => { this.chunks.push(chunk); return true; });
    end = vi.fn((cb?: () => void) => { if (cb) cb(); });
    close = vi.fn(() => { this.closed = true; });
}

export class FakeReadStream extends FakeEmitter {
    pause = vi.fn();
    resume = vi.fn();
}

export class FakeHttpRequest extends FakeEmitter {
    writes: any[] = [];
    /** what request.write() reports, false simulates back pressure */
    writeResult = true;
    write = vi.fn((chunk: any) => { this.writes.push(chunk); return this.writeResult; });
    end = vi.fn();
}

export class FakeNetRequest extends FakeEmitter {
    headers: Record<string, string> = {};
    setHeader = vi.fn((name: string, value: string) => { this.headers[name] = value; });
    end = vi.fn();
}

export function fakeStats(options: { symlink?: boolean; mode?: number } = {}) {
    return {
        isBlockDevice: () => false, isCharacterDevice: () => false, isDirectory: () => false,
        isFIFO: () => false, isFile: () => true, isSocket: () => false, isSymbolicLink: () => !!options.symlink,
        dev: 1, ino: 2, mode: options.mode ?? 33188, nlink: 1, uid: 0, gid: 0, rdev: 0, size: 42,
        blksize: 4096, blocks: 1, atimeMs: 1, mtimeMs: 2, ctimeMs: 3, birthtimeMs: 4
    };
}

export interface FakeNode {
    require: (name: string) => any;
    fs: any;
    /** path -> error that the next fs callback for that path receives */
    fsErrors: Record<string, Error>;
    existing: Set<string>;
    dirs: Record<string, string[]>;
    files: Record<string, string>;
    lstats: Record<string, any>;
    stats: Record<string, any>;
    writeStreams: FakeWriteStream[];
    readStreams: FakeReadStream[];
    watchers: Array<FakeEmitter & { dir: string; options: any; close: ReturnType<typeof vi.fn> }>;
    dialog: any;
    netRequests: Array<{ options: any; request: FakeNetRequest }>;
    httpRequests: Array<{ lib: string; options: any; request: FakeHttpRequest }>;
    tcpSockets: any[];
    cookies: Array<{ name: string; value: string }>;
    openPath: ReturnType<typeof vi.fn>;
    appGetPath: ReturnType<typeof vi.fn>;
    tmpdir: string;
}

export function createFakeNode(): FakeNode {
    const node: FakeNode = {
        require: undefined as any,
        fs: null,
        fsErrors: {},
        existing: new Set(),
        dirs: {},
        files: {},
        lstats: {},
        stats: {},
        writeStreams: [],
        readStreams: [],
        watchers: [],
        dialog: null,
        netRequests: [],
        httpRequests: [],
        tcpSockets: [],
        cookies: [],
        openPath: vi.fn(() => ''),
        appGetPath: vi.fn((name: string) => 'C:\\Users\\me\\' + name),
        tmpdir: 'C:\\Temp'
    };
    const err = (path: string) => node.fsErrors[path] ?? null;

    node.fs = {
        readdir: vi.fn((path: string, cb: (e: any, files?: string[]) => void) => cb(err(path), node.dirs[path] ?? [])),
        watchFile: vi.fn(),
        unwatchFile: vi.fn(),
        unlink: vi.fn((path: string, cb: (e: any) => void) => cb(err(path))),
        existsSync: vi.fn((path: string) => {
            if (node.fsErrors['existsSync:' + path]) throw node.fsErrors['existsSync:' + path];
            return node.existing.has(path);
        }),
        lstat: vi.fn((path: string, cb: (e: any, s?: any) => void) => cb(node.fsErrors['lstat:' + path] ?? null, node.lstats[path] ?? fakeStats())),
        stat: vi.fn((path: string, cb: (e: any, s?: any) => void) => cb(node.fsErrors['stat:' + path] ?? null, node.stats[path] ?? fakeStats())),
        appendFile: vi.fn((path: string, _t: string, _e: any, cb: (e: any) => void) => cb(err(path))),
        copyFile: vi.fn((src: string, _d: string, _m: number, cb: (e: any) => void) => cb(err(src))),
        mkdir: vi.fn((path: string, _o: any, cb: (e: any) => void) => cb(err(path))),
        rmdir: vi.fn((path: string, cb: (e: any) => void) => cb(err(path))),
        rename: vi.fn((oldPath: string, _n: string, cb: (e: any) => void) => cb(err(oldPath))),
        writeFile: vi.fn((path: string, data: string, ...rest: any[]) => {
            const cb = rest[rest.length - 1];
            if (!err(path)) node.files[path] = data;
            cb(err(path));
        }),
        readFile: vi.fn((path: string, _o: any, cb: (e: any, d?: string) => void) => cb(err(path), node.files[path])),
        chmod: vi.fn((path: string, _mode: number, cb: (e: any) => void) => cb(err(path))),
        createWriteStream: vi.fn(() => {
            const s = new FakeWriteStream();
            node.writeStreams.push(s);
            return s;
        }),
        createReadStream: vi.fn(() => {
            const s = new FakeReadStream();
            node.readStreams.push(s);
            return s;
        })
    };

    node.dialog = {
        showSaveDialog: vi.fn(async () => ({ canceled: true })),
        showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
        showSaveDialogSync: vi.fn(() => 'C:/out.txt'),
        showOpenDialogSync: vi.fn(() => ['C:/in.txt'])
    };

    const currentWindow = {};
    const remote = {
        dialog: node.dialog,
        session: {},
        app: { getPath: node.appGetPath },
        getCurrentWindow: () => currentWindow,
        getCurrentWebContents: () => ({ session: { cookies: { get: vi.fn(async () => node.cookies) } } }),
        net: {
            request: vi.fn((options: any) => {
                const request = new FakeNetRequest();
                node.netRequests.push({ options, request });
                return request;
            })
        }
    };

    const httpLib = (lib: string) => ({
        request: vi.fn((options: any) => {
            const request = new FakeHttpRequest();
            node.httpRequests.push({ lib, options, request });
            return request;
        })
    });

    const modules: Record<string, any> = {
        fs: node.fs,
        os: { homedir: () => 'C:\\Users\\me', tmpdir: () => node.tmpdir },
        chokidar: {
            watch: vi.fn((dir: string, options: any) => {
                const watcher = Object.assign(new FakeEmitter(), { dir, options, close: vi.fn() });
                node.watchers.push(watcher);
                return watcher;
            })
        },
        '@electron/remote': remote,
        electron: { shell: { openPath: node.openPath } },
        http: httpLib('http'),
        https: httpLib('https'),
        net: {
            createConnection: vi.fn((options: any, onConnect: () => void) => {
                const socket = Object.assign(new FakeEmitter(), { options, onConnect, end: vi.fn(), write: vi.fn() });
                node.tcpSockets.push(socket);
                return socket;
            })
        }
    };

    node.require = (name: string) => {
        if (!(name in modules)) throw new Error('unexpected require: ' + name);
        return modules[name];
    };
    return node;
}
