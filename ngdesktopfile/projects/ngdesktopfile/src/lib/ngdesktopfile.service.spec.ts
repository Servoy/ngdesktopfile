import { TestBed } from '@angular/core/testing';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Deferred, LoggerFactory, ServoyPublicService, WindowRefService } from '@servoy/public';

import { NGDesktopFileService } from './ngdesktopfile.service';
import { createFakeNode, FakeNode, fakeStats } from '../testing/node.mock';

// ---------------------------------------------------------------------------
// NGDesktopFileService only works inside the NG Desktop (Electron) client, where it
// reaches node and Electron through window.require. Tests use the in-memory fakes from
// testing/node.mock.ts on a fake native window, with a user agent that contains " electron/".
// ---------------------------------------------------------------------------

const ELECTRON_UA = 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 ngdesktop/2026.9 Chrome/130 Electron/33.0.0 Safari/537.36';

// Lets queued promise callbacks (dialog results, async helpers) run.
const flush = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe('NGDesktopFileService', () => {
    let node: FakeNode;
    let service: NGDesktopFileService;
    let servoy: { callServiceServerSideApi: ReturnType<typeof vi.fn>; generateServiceUploadUrl: ReturnType<typeof vi.fn> };
    let logger: Record<string, ReturnType<typeof vi.fn>>;

    function createService(electron = true) {
        TestBed.resetTestingModule();
        node = createFakeNode();
        vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(electron ? ELECTRON_UA : 'Mozilla/5.0 jsdom');
        servoy = {
            callServiceServerSideApi: vi.fn(),
            generateServiceUploadUrl: vi.fn(() => 'resources/upload/1/svy_services/ngdesktopfile/readCallback')
        };
        logger = { warn: vi.fn(), error: vi.fn(), debug: vi.fn(), info: vi.fn(), spam: vi.fn() };
        TestBed.configureTestingModule({
            providers: [
                NGDesktopFileService,
                { provide: ServoyPublicService, useValue: servoy },
                { provide: WindowRefService, useValue: { nativeWindow: { require: node.require } } },
                { provide: LoggerFactory, useValue: { getLogger: () => logger } }
            ]
        });
        return TestBed.inject(NGDesktopFileService);
    }

    beforeEach(() => {
        service = createService();
        // console.error / log are used by the service for failures, keep the test output clean
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('warns outside Electron', () => {
        createService(false);
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('none electron environment'));
    });

    describe('waitForDefered', () => {
        it('runs directly when nothing is pending', () => {
            expect(service.waitForDefered(() => 5)).toBe(5);
        });

        it('waits for a pending write before running', async () => {
            const pending = new Deferred<any>();
            (service as any).defer = pending;
            const fn = vi.fn(() => 'done');
            const result = service.waitForDefered(fn);
            expect(fn).not.toHaveBeenCalled();
            (service as any).defer = null;
            pending.resolve(true);
            await expect(result).resolves.toBe('done');
        });
    });

    describe('paths', () => {
        it('returns home and tmp dir with forward slashes', () => {
            expect(service.homeDir()).toBe('C:/Users/me');
            expect(service.tmpDir()).toBe('C:/Temp');
        });

        it('getPath only answers the allowed names', async () => {
            await expect(service.getPath('documents')).resolves.toBe('C:\\Users\\me\\documents');
            await expect(service.getPath('nope' as any)).resolves.toBe('');
            node.appGetPath.mockImplementationOnce(() => { throw new Error('no path'); });
            await expect(service.getPath('home')).resolves.toBe('');
        });
    });

    describe('directories and watchers', () => {
        it('listDir returns the file names', async () => {
            node.dirs['C:/data'] = ['a.txt', 'b.txt'];
            await expect(service.listDir('C:/data')).resolves.toEqual(['a.txt', 'b.txt']);
        });

        it('watchDir forwards every chokidar event but .DS_Store changes, once per dir', () => {
            const cb = vi.fn();
            service.watchDir('C:/data', cb);
            service.watchDir('C:/data', cb);
            expect(node.watchers.length).toBe(1);
            expect(node.watchers[0].options).toEqual({ ignoreInitial: true, alwaysStat: true });

            const w = node.watchers[0];
            w.emit('add', 'C:/data/a', {});
            w.emit('addDir', 'C:/data/sub', {});
            w.emit('change', 'C:/data/a', {});
            w.emit('change', 'C:/data/.DS_Store', {});
            w.emit('unlink', 'C:/data/a');
            w.emit('unlinkDir', 'C:/data/sub');
            w.emit('error', 'EPERM');
            expect(cb.mock.calls.map(c => c[0])).toEqual(['C:/data/a', 'C:/data/sub', 'C:/data/a', 'C:/data/a', 'C:/data/sub']);
            expect(logger.error).toHaveBeenCalledWith('Watcher error: EPERM');
        });

        it('unwatchDir closes and forgets the watcher', () => {
            service.watchDir('C:/data', vi.fn());
            service.unwatchDir('C:/data');
            expect(node.watchers[0].close).toHaveBeenCalled();
            service.unwatchDir('C:/data');
            expect(node.watchers[0].close).toHaveBeenCalledTimes(1);
            service.watchDir('C:/data', vi.fn());
            expect(node.watchers.length).toBe(2);
        });

        it('watchFile calls back only for a changed mtime', () => {
            const cb = vi.fn();
            service.watchFile('C:/a.txt', cb);
            const listener = node.fs.watchFile.mock.calls[0][1];
            listener({ mtime: 1 }, { mtime: 1 });
            listener({ mtime: 2 }, { mtime: 1 });
            expect(cb).toHaveBeenCalledTimes(1);
            service.unwatchFile('C:/a.txt');
            expect(node.fs.unwatchFile).toHaveBeenCalledWith('C:/a.txt');
        });

        it('createFolder / deleteFolder report success and failure', async () => {
            await expect(service.createFolder('C:/new')).resolves.toBe(true);
            await expect(service.createFolder('')).resolves.toBe(false);
            node.fsErrors['C:/full'] = new Error('ENOTEMPTY');
            await expect(service.deleteFolder('C:/full')).resolves.toBe(false);
            await expect(service.deleteFolder('C:/empty')).resolves.toBe(true);
            await expect(service.deleteFolder('')).resolves.toBe(false);
        });
    });

    describe('file operations', () => {
        it('deleteFileSync and deleteFile', async () => {
            await expect(service.deleteFileSync('C:/a.txt')).resolves.toBe(true);
            node.fsErrors['C:/locked.txt'] = new Error('EBUSY');
            await expect(service.deleteFileSync('C:/locked.txt')).resolves.toBe(false);

            const onError = vi.fn();
            service.deleteFile('C:/locked.txt', onError);
            expect(onError).toHaveBeenCalledWith(node.fsErrors['C:/locked.txt']);
            service.deleteFile('C:/a.txt', onError);
            expect(onError).toHaveBeenCalledTimes(1);
        });

        it('renameFile resolves with the result', async () => {
            await expect(service.renameFile('C:/a.txt', 'C:/b.txt')).resolves.toBe(true);
            node.fsErrors['C:/missing.txt'] = new Error('ENOENT');
            await expect(service.renameFile('C:/missing.txt', 'C:/b.txt')).resolves.toBe(false);
        });

        it('copyFile overwrites unless told otherwise', async () => {
            await expect(service.copyFile('C:/a', 'C:/b', undefined as any)).resolves.toBe(true);
            expect(node.fs.copyFile.mock.calls[0][2]).toBe(0);
            await service.copyFile('C:/a', 'C:/b', false);
            expect(node.fs.copyFile.mock.calls[1][2]).toBe(1);
            await expect(service.copyFile('', 'C:/b', true)).resolves.toBe(false);
        });

        it('appendToTXTFile needs a path and text', async () => {
            await expect(service.appendToTXTFile('C:/log.txt', 'line', 'utf8')).resolves.toBe(true);
            await expect(service.appendToTXTFile('C:/log.txt', '', 'utf8')).resolves.toBe(false);
        });

        it('writes and reads text files', async () => {
            await expect(service.writeTXTFileSync('C:/a.txt', 'hello', 'latin1')).resolves.toBe(true);
            expect(node.fs.writeFile.mock.calls[0][2]).toEqual({ encoding: 'latin1' });
            await expect(service.readTXTFileSync('C:/a.txt', undefined as any)).resolves.toBe('hello');

            await expect(service.writeTXTFileSync('C:/empty.txt', null as any, undefined as any)).resolves.toBe(true);
            expect(node.files['C:/empty.txt']).toBe('');
            await expect(service.writeTXTFileSync('', 'x', undefined as any)).resolves.toBe(false);

            node.fsErrors['C:/bad.txt'] = new Error('EACCES');
            await expect(service.readTXTFileSync('C:/bad.txt', 'utf8')).resolves.toBeNull();
            await expect(service.readTXTFileSync('', 'utf8')).resolves.toBeNull();
        });

        it('exists checks the file system', async () => {
            node.existing.add('C:/a.txt');
            await expect(service.exists('C:/a.txt')).resolves.toBe(true);
            await expect(service.exists('C:/b.txt')).resolves.toBe(false);
            await expect(service.exists('')).resolves.toBe(false);
            node.fsErrors['existsSync:C:/err'] = new Error('boom');
            await expect(service.exists('C:/err')).resolves.toBe(false);
        });

        it('openFile opens the path with the default application', () => {
            expect(service.openFile('C:/a.pdf')).toBe('');
            expect(node.openPath).toHaveBeenCalledWith('C:/a.pdf');
        });
    });

    describe('stats and read only', () => {
        it('getFileStats returns the stats values, using lstat for symbolic links', async () => {
            node.existing.add('C:/a.txt');
            const result: any = await service.getFileStats('C:/a.txt');
            expect(result).toMatchObject({ isFile: true, isSymbolicLink: false, size: 42, mtimeMs: 2 });
            expect(node.fs.stat).toHaveBeenCalled();

            node.existing.add('C:/link');
            node.lstats['C:/link'] = fakeStats({ symlink: true });
            await expect(service.getFileStats('C:/link')).resolves.toMatchObject({ isSymbolicLink: true });
        });

        it('getFileStats resolves null for a missing file or a stat error', async () => {
            await expect(service.getFileStats('C:/missing')).resolves.toBeNull();

            node.existing.add('C:/lstat-err');
            node.fsErrors['lstat:C:/lstat-err'] = new Error('EPERM');
            await expect(service.getFileStats('C:/lstat-err')).resolves.toBeNull();

            node.existing.add('C:/stat-err');
            node.fsErrors['stat:C:/stat-err'] = new Error('EPERM');
            await expect(service.getFileStats('C:/stat-err')).resolves.toBeNull();
        });

        it('setReadOnly toggles 444/644', async () => {
            await expect(service.setReadOnly('C:/a', true)).resolves.toBe(true);
            await expect(service.setReadOnly('C:/a', false)).resolves.toBe(true);
            expect(node.fs.chmod.mock.calls.map((c: any[]) => c[1])).toEqual([0o444, 0o644]);
            await expect(service.setReadOnly('', true)).resolves.toBe(false);
        });

        it('getReadOnly reads the mode, false on errors', async () => {
            node.stats['C:/ro'] = fakeStats({ mode: 33060 });
            await expect(service.getReadOnly('C:/ro')).resolves.toBe(true);
            node.stats['C:/rw'] = fakeStats({ mode: 33188 });
            await expect(service.getReadOnly('C:/rw')).resolves.toBe(false);
            node.lstats['C:/link'] = fakeStats({ symlink: true, mode: 33024 });
            await expect(service.getReadOnly('C:/link')).resolves.toBe(true);

            node.fsErrors['lstat:C:/e1'] = new Error('EPERM');
            await expect(service.getReadOnly('C:/e1')).resolves.toBe(false);
            node.fsErrors['stat:C:/e2'] = new Error('EPERM');
            await expect(service.getReadOnly('C:/e2')).resolves.toBe(false);
        });
    });

    describe('dialogs', () => {
        it('selectDirectory and selectDirectorySync', async () => {
            node.dialog.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['C:/dir'] });
            const cb = vi.fn();
            service.selectDirectory(cb);
            await flush();
            expect(cb).toHaveBeenCalledWith('C:/dir');
            await expect(service.selectDirectorySync('C:/start')).resolves.toBe('C:/dir');
            expect(node.dialog.showOpenDialog.mock.calls[1][1]).toMatchObject({ defaultPath: 'C:/start', properties: ['openDirectory'] });

            node.dialog.showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] });
            await expect(service.selectDirectorySync(null as any)).resolves.toBeNull();
            node.dialog.showOpenDialog.mockRejectedValue(new Error('closed'));
            await expect(service.selectDirectorySync(null as any)).resolves.toBeNull();
            service.selectDirectory(cb);
            await flush();
            expect(logger.info).toHaveBeenCalled();
        });

        it('selectFileSync normalizes backslashes', async () => {
            node.dialog.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['C:\\dir\\a.txt'] });
            await expect(service.selectFileSync(null as any)).resolves.toBe('C:/dir/a.txt');
            node.dialog.showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] });
            await expect(service.selectFileSync('C:/')).resolves.toBeNull();
            node.dialog.showOpenDialog.mockRejectedValue(new Error('closed'));
            await expect(service.selectFileSync('C:/')).resolves.toBeNull();
        });

        it('showSaveDialog and showOpenDialog call back with the selection', async () => {
            const cb = vi.fn();
            node.dialog.showSaveDialog.mockResolvedValue({ canceled: false, filePath: 'C:/out.txt' });
            service.showSaveDialog(cb, null as any);
            node.dialog.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['C:/a', 'C:/b'] });
            service.showOpenDialog(cb, null as any);
            await flush();
            expect(cb).toHaveBeenCalledWith('C:/out.txt');
            expect(cb).toHaveBeenCalledWith(['C:/a', 'C:/b']);

            node.dialog.showSaveDialog.mockRejectedValue(new Error('x'));
            node.dialog.showOpenDialog.mockRejectedValue(new Error('x'));
            service.showSaveDialog(cb, {});
            service.showOpenDialog(cb, {});
            await flush();
            expect(logger.info).toHaveBeenCalledTimes(2);
        });

        it('sync dialogs return the result or null on errors', () => {
            expect(service.showSaveDialogSync({})).toBe('C:/out.txt');
            expect(service.showOpenDialogSync({})).toEqual(['C:/in.txt']);
            node.dialog.showSaveDialogSync.mockImplementation(() => { throw new Error('x'); });
            node.dialog.showOpenDialogSync.mockImplementation(() => { throw new Error('x'); });
            expect(service.showSaveDialogSync({})).toBeNull();
            expect(service.showOpenDialogSync({})).toBeNull();
        });
    });

    describe('temp files', () => {
        it('clearTempFiles deletes every temp file', async () => {
            node.dirs['C:/Temp/svyTempFiles'] = ['a', 'b'];
            await expect(service.clearTempFiles()).resolves.toBe(true);
            expect(node.fs.unlink).toHaveBeenCalledTimes(2);
        });

        it('clearTempFiles handles an empty dir, a missing dir and a failing delete', async () => {
            await expect(service.clearTempFiles()).resolves.toBe(true);
            node.fsErrors['C:/Temp/svyTempFiles'] = new Error('ENOENT');
            await expect(service.clearTempFiles()).resolves.toBe(false);
            delete node.fsErrors['C:/Temp/svyTempFiles'];
            node.dirs['C:/Temp/svyTempFiles'] = ['a', 'b'];
            node.fsErrors['C:/Temp/svyTempFiles/a'] = new Error('EBUSY');
            await expect(service.clearTempFiles()).resolves.toBe(false);
        });
    });

    describe('writing downloads (writeFileImpl / saveUrlToPath)', () => {
        const respond = (status: number, headers: Record<string, string> = {}) => {
            const response = Object.assign(new (class { private l: Record<string, any[]> = {}; on(e: string, f: any) { (this.l[e] ??= []).push(f); return this; } emit(e: string, ...a: any[]) { (this.l[e] ?? []).forEach((f: any) => f(...a)); } })(), { statusCode: status, headers });
            node.netRequests[node.netRequests.length - 1].request.emit('response', response);
            return response as any;
        };

        it('streams a same-origin url to the path and calls the server callback', () => {
            service.writeFileImpl('C:/out/a.bin', 'resources/dynamic/a?clientnr=1', 'key1', null, null as any);
            const { options, request } = node.netRequests[0];
            expect(options.url).toBe(new URL('resources/dynamic/a?clientnr=1', document.baseURI).href);
            expect(options.useSessionCookies).toBe(true);
            expect(request.headers['Content-Type']).toBe('application/json');
            expect(request.end).toHaveBeenCalled();

            const response = respond(200, { 'content-length': '3' });
            response.emit('data', 'abc');
            response.emit('end');
            expect(node.writeStreams[0].chunks).toEqual(['abc']);
            expect(servoy.callServiceServerSideApi).toHaveBeenCalledWith('ngdesktopfile', 'writeCallback', ['C:/out/a.bin', 'key1']);
            // the pending defer is released, so queued calls continue
            expect((service as any).defer).toBeNull();
        });

        it('does not send the session to an external host', () => {
            service.writeFileImpl('C:/out/a.bin', 'https://example.com/file.zip', 'k', null, null as any);
            expect(node.netRequests[0].options).toEqual({ url: 'https://example.com/file.zip' });
            expect(node.netRequests[0].request.setHeader).not.toHaveBeenCalled();
        });

        it('treats a scheme-less host as https and resolves rooted urls on the server', () => {
            service.writeFileImpl('C:/o/a', 'www.google.com/x', 'k', null, null as any);
            expect(node.netRequests[0].options.url).toBe('https://www.google.com/x');
            respond(500);
            service.writeFileImpl('C:/o/b', '/resources/x', 'k', null, null as any);
            expect(node.netRequests[1].options.url).toBe(new URL('/resources/x', document.baseURI).href);
        });

        it('writes an empty file for a zero content-length and resolves the sync defer', async () => {
            const syncDefer = new Deferred<string>();
            service.writeFileImpl('C:/out/empty', 'resources/x', 'k', null, syncDefer);
            respond(200, { 'content-length': '0' });
            await expect(syncDefer.promise).resolves.toBe('C:/out/empty');
            expect(node.files['C:/out/empty']).toBe('');
        });

        it('reports an error for http errors, failed writes, stream errors and request errors', async () => {
            const cases: Array<() => void> = [
                () => respond(404),
                () => { node.fsErrors['C:/o/e'] = new Error('EACCES'); respond(200, { 'content-length': '0' }); },
                () => { const r = respond(200); node.writeStreams[node.writeStreams.length - 1].emit('error', new Error('disk full')); r.emit('end'); },
                () => { const r = respond(200); r.emit('error', new Error('reset')); },
                () => node.netRequests[node.netRequests.length - 1].request.emit('error', new Error('offline'))
            ];
            for (const trigger of cases) {
                const syncDefer = new Deferred<string>();
                service.writeFileImpl('C:/o/e', 'resources/x', 'k', null, syncDefer);
                trigger();
                await expect(syncDefer.promise).resolves.toBe('error');
                delete node.fsErrors['C:/o/e'];
            }
        });

        it('reports an error when the target dir cannot be created', () => {
            node.fsErrors['C:/ro'] = new Error('EACCES');
            service.writeFileImpl('C:/ro/a', 'resources/x', 'k', null, null as any);
            expect(servoy.callServiceServerSideApi).toHaveBeenCalledWith('ngdesktopfile', 'writeCallback', ['error', 'k']);
            expect(node.netRequests.length).toBe(0);
        });

        it('asks for a path with the save dialog when only a file name is given', async () => {
            node.dialog.showSaveDialog.mockResolvedValue({ canceled: false, filePath: 'C:\\picked\\a.bin' });
            service.writeFileImpl('a.bin', 'resources/x', 'k', null, null as any);
            await flush();
            expect(node.dialog.showSaveDialog.mock.calls[0][1]).toMatchObject({ defaultPath: 'a.bin' });
            expect(node.fs.mkdir.mock.calls[0][0]).toBe('C:/picked');
        });

        it('releases the pending defer when the save dialog is cancelled, has no dir or fails', async () => {
            for (const answer of [{ canceled: true }, { canceled: false, filePath: 'a.bin' }]) {
                node.dialog.showSaveDialog.mockResolvedValueOnce(answer);
                service.writeFileImpl(null as any, 'resources/x', 'k', null, null as any);
                await flush();
                expect((service as any).defer).toBeNull();
            }
            node.dialog.showSaveDialog.mockRejectedValueOnce(new Error('x'));
            service.writeFileImpl('a.bin', 'resources/x', 'k', null, null as any);
            await flush();
            expect((service as any).defer).toBeNull();
        });

        it('writeFileSyncImpl writes to a unique temp file when no path is given', async () => {
            const result = service.writeFileSyncImpl('resources/x', 'k', null as any);
            const path = node.fs.mkdir.mock.calls[0][0];
            expect(path).toBe('C:/Temp/svyTempFiles');
            respond(200, { 'content-length': '0' });
            // the generated name is uuid shaped, but chr4() slices a fractional hex number, so a part can
            // contain a '.': only check the 8-4-4-4-12 layout
            await expect(result).resolves.toMatch(/^C:\/Temp\/svyTempFiles\/[0-9A-F.]{8}-[0-9A-F.]{4}-[0-9A-F.]{4}-[0-9A-F.]{4}-[0-9A-F.]{12}$/);
        });

        it('the server side api stubs do nothing on the client', () => {
            expect(service.writeFile('a', [], null, false)).toBeUndefined();
            expect(service.writeFileFromUrl('a', 'u', null, false)).toBeUndefined();
            expect(service.writeTempFileSync('u')).toBeUndefined();
            expect(service.readFile({ formname: 'f', script: 's' }, 'a')).toBeUndefined();
        });
    });

    describe('reading files (readFileImpl / readUrlFromPath)', () => {
        it('uploads the file as multipart to the server with the session cookies', async () => {
            node.cookies = [{ name: 'JSESSIONID', value: 'abc' }];
            service.readFileImpl('C:/in/a.txt', 'id1');
            await flush();

            const { lib, options, request } = node.httpRequests[0];
            expect(lib).toBe(new URL(document.baseURI).protocol === 'https:' ? 'https' : 'http');
            expect(options.method).toBe('POST');
            expect(options.headers['Content-Type']).toMatch(/^multipart\/form-data; boundary=----NgdesktopBoundary/);
            expect(options.headers['Cookie']).toBe('JSESSIONID=abc');
            expect(request.writes[0].toString()).toContain('filename="a.txt"');

            const stream = node.readStreams[0];
            request.writeResult = false;
            stream.emit('data', 'chunk');
            expect(stream.pause).toHaveBeenCalled();
            request.emit('drain');
            expect(stream.resume).toHaveBeenCalled();
            stream.emit('end');
            expect(request.writes[request.writes.length - 1].toString()).toMatch(/--\r\n$/);
            expect(request.end).toHaveBeenCalled();
        });

        it('reports read and request errors to the server', async () => {
            service.readFileImpl('C:/in/a.txt', 'id1');
            await flush();
            const { request } = node.httpRequests[0];
            expect(() => node.readStreams[0].emit('error', new Error('EACCES'))).toThrow('EACCES');
            expect(servoy.callServiceServerSideApi).toHaveBeenCalledWith('ngdesktopfile', 'readCallback', ['Error reading file stream C:/in/a.txt', 'id1']);
            expect(() => request.emit('error', new Error('offline'))).toThrow('offline');
            expect(servoy.callServiceServerSideApi).toHaveBeenCalledWith('ngdesktopfile', 'readCallback', ['Error reading file C:/in/a.txt', 'id1']);
        });

        it('asks for the file with the open dialog when only a name is given', async () => {
            node.dialog.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['C:\\in\\b.txt'] });
            service.readFileImpl('b.txt', 'id2');
            await flush();
            expect(node.httpRequests[0].request.writes[0].toString()).toContain('C:/in/b.txt');

            node.dialog.showOpenDialog.mockRejectedValueOnce(new Error('x'));
            service.readFileImpl(null as any, 'id3');
            await flush();
            expect(logger.info).toHaveBeenCalled();
        });
    });

    describe('sockets', () => {
        it('tcp: connects, receives, sends and closes', async () => {
            const onMessage = vi.fn();
            const result = service.createTcpConnection({ host: 'h', port: 1 }, onMessage);
            const socket = node.tcpSockets[0];
            socket.onConnect();
            const id = await result;
            socket.emit('data', new Uint8Array([1, 2]));
            expect(onMessage).toHaveBeenCalledWith(id, [1, 2]);

            service.sendTcpMessage(id, [3, 4]);
            expect(socket.write).toHaveBeenCalledWith(new Uint8Array([3, 4]));
            service.closeTcpConnection(id);
            expect(socket.end).toHaveBeenCalled();
            expect(() => service.sendTcpMessage(id, [])).toThrow(/does not exist/);
        });

        it('websocket: connects, receives, sends and closes', async () => {
            const sockets: any[] = [];
            class FakeWebSocket {
                onopen: (() => void) | null = null;
                onmessage: ((ev: any) => void) | null = null;
                send = vi.fn();
                close = vi.fn();
                constructor(public url: string, public protocols: any) { sockets.push(this); }
            }
            vi.stubGlobal('WebSocket', FakeWebSocket);
            try {
                const onMessage = vi.fn();
                const result = service.createWsConnection({ url: 'ws://h', protocols: ['p'] }, onMessage);
                const ws = sockets[0];
                ws.onopen();
                const id = await result;
                ws.onmessage({ data: 'hi' });
                expect(onMessage).toHaveBeenCalledWith(id, 'hi');
                service.sendWsMessage(id, 'yo');
                expect(ws.send).toHaveBeenCalledWith('yo');
                service.closeWsConnection(id);
                expect(ws.close).toHaveBeenCalled();
            } finally {
                vi.unstubAllGlobals();
            }
        });

        it('socket bookkeeping rejects duplicate and unknown ids', () => {
            const map = new Map();
            service.addSocket(map, 'a', {});
            expect(() => service.addSocket(map, 'a', {})).toThrow(/already exists/);
            expect(() => service.getSocket(map, 'b')).toThrow(/does not exist/);
            service.removeSocket(map, 'a');
            expect(map.size).toBe(0);
        });

        it('socket ids and temp file names never use Math.random', () => {
            const random = vi.spyOn(Math, 'random');
            const original = crypto.randomUUID;
            (crypto as any).randomUUID = undefined;
            try {
                service.generateSocketId();
                service.writeFileSyncImpl('resources/x', 'k', null as any);
                expect(random).not.toHaveBeenCalled();
            } finally {
                (crypto as any).randomUUID = original;
                random.mockRestore();
            }
        });

        it('generateSocketId falls back to a v4 shaped id without crypto.randomUUID', () => {
            expect(service.generateSocketId()).toMatch(/^[0-9a-f-]{36}$/);
            const original = crypto.randomUUID;
            (crypto as any).randomUUID = undefined;
            try {
                expect(service.generateSocketId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
            } finally {
                (crypto as any).randomUUID = original;
            }
        });
    });
});
