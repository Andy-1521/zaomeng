"""Pipe the general and trial workers' requests to the in-process Next handler."""
import base64
from contextlib import redirect_stdout
from functools import partial
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
from unittest.mock import patch

import httpx
from PIL import Image
from psd_tools import PSDImage

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'dispatch-worker'))
import trial_auto
import trial_client as client
import trial_doctor
import trial_project as project


class QueuePipe:
    def __init__(self, managed):
        self.managed = managed
        self.lock = threading.Lock()
        self.ready = threading.Event()
        self.busy = threading.Event()
        self.claims = 0
        self.wait = client.worker.STOP.wait

    def exchange(self, request):
        assert request.method == 'POST' and request.url.path == client.worker.ENDPOINT
        message = dict(url=str(request.url), authorization=request.headers['authorization'], contentType=request.headers['content-type'],
                       body=base64.b64encode(request.read()).decode('ascii'))
        # The station heartbeat, order renewals and main loop share one request/response pipe.
        with self.lock:
            print(json.dumps(message), file=sys.__stdout__, flush=True)
            result = json.loads(input())
            if self.managed and message['contentType'].startswith('application/json'):
                data = json.loads(request.content)
                if data['action'] == 'station' and data['state'] in ('ready', 'busy'):
                    (self.ready if data['state'] == 'ready' else self.busy).set()
                elif data['action'] in ('claim', 'claimTrial'):
                    self.claims += 1
                    self.busy.clear()
                    if data['action'] == 'claim' and self.claims == 4 and result['job'] is None:
                        client.worker.STOP.set()
        return httpx.Response(200, json=result)

    def idle(self, _seconds):
        if self.claims == 1:
            assert self.ready.wait(5), 'idle queue did not report ready'
        return self.wait(0.02)

    def render(self, work, *args, **kwargs):
        if self.managed:
            assert self.busy.wait(5), 'leased order did not report busy'
            assert len(list(work.parent.glob('claim-review-*.json'))) == 1
        return produce(work, *args, **kwargs)


def fetch(url, path, limit):
    if path.name == 'template':
        assert '/dispatch-templates/catalog/' in url
        PSDImage.new('RGB', (48, 64)).save(path)
    else:
        assert url == 'https://fixture.invalid/artwork.png'
        Image.new('RGB', (48, 64), 'red').save(path, format='PNG')
    return path


def produce(work, sources, attachments, template, previous, brief, check_lease, **options):
    # Only the paid rendering and Photoshop steps are simulated. Use readable files for the upload API.
    assert options['updates']() is None
    assert len(sources) == 1 and not attachments and not previous
    image = Image.open(sources[0]).convert('RGB')
    image.save(work / 'effect.png')
    image.save(work / 'comparison.jpg')
    checks = dict(visualPassed=True, flatSha256=hashlib.sha256((work / 'effect.png').read_bytes()).hexdigest())
    if brief.get('imageOnly'):
        assert template is None and not brief.get('singleReview')
        return dict(checks, flatPreview=True)
    assert brief['singleReview'] and PSDImage.open(template).size == image.size
    PSDImage.frompil(image).save(work / 'draft.psd')
    assert PSDImage.open(work / 'draft.psd').size == image.size
    return dict(checks, singleReview=True, templateApplied=True, photoshopReopened=True)


def run_trial(root):
    folder = root / ('dev-' + 'a' * 64)
    (folder / 'project').mkdir(parents=True)
    os.environ['DISPATCH_CODEX_PROJECT'] = str(folder / 'project')
    station = trial_auto.TrialQueue(project, folder)
    site = client.worker.Site('http://localhost:5001', os.environ['DISPATCH_WORKER_TOKEN'], [])
    with patch.object(project, 'active', return_value=folder), patch.object(client, 'watch_site', return_value=site), \
            patch.object(station, 'wait', side_effect=[None, None, None]):
        result = station.run(client)
        assert result == 'exhausted', result
        assert site.client.is_closed


def run_pilot(root, pipe):
    from windows_pilot import Pilot
    from windows_station import require_clear

    (root / 'project').mkdir()
    os.environ['DISPATCH_CODEX_PROJECT'] = str(root / 'project')
    jobs = root / 'jobs'
    # Independent one-order launches: PSD, image, exhausted quota, then an expired window.
    for allowed, produced in ((True, True), (True, True), (True, False), (False, False)):
        site = client.worker.Site('http://localhost:5001', os.environ['DISPATCH_WORKER_TOKEN'], [])
        stop = threading.Event()
        pilot = Pilot(site, jobs, 1, stop)
        with site.client, patch.object(client.worker, 'STOP', stop), patch.object(stop, 'wait', side_effect=pipe.idle), \
                pilot.running():
            assert pilot.online() and pilot.allowed is allowed
            assert pilot.wait_one(time.monotonic() + 10) is produced
        assert stop.is_set() and site.client.is_closed
        require_clear(jobs)


def run_general(root, render, pipe):
    folder = root / 'project'
    folder.mkdir()
    os.environ.update(DISPATCH_CODEX_PROJECT=str(folder), DISPATCH_WORK_DIR=str(root / 'jobs'),
                      DISPATCH_SITE_URL='http://127.0.0.1:5001', DISPATCH_CONCURRENCY='1',
                      DISPATCH_ASSET_HOSTS='fixture.invalid')
    sites = []
    site_type = client.worker.Site

    def open_site(*args, **kwargs):
        site = site_type(*args, **kwargs)
        sites.append(site)
        return site

    with patch.object(sys, 'argv', ['worker.py', '--once']), patch.object(sys, 'platform', 'win32'), \
            patch.object(trial_doctor, 'inspect_station', return_value=True) as preflight, \
            patch.object(client.artwork, 'photoshop_lock'), \
            patch.object(client.worker, 'Site', side_effect=open_site), patch.object(client.worker, 'Models'), \
            patch.object(client.worker, 'sync_archives'), patch.object(client.worker.signal, 'signal'), \
            patch.object(client.worker.os, 'umask'), \
            patch.object(client.project_artist, 'configuration', return_value=(folder, 'fixture')), \
            patch.object(client.artwork, 'photoshop_version', return_value='fixture'):
        if pipe.managed:
            import windows_station
            with patch.object(client.worker.STOP, 'wait', side_effect=pipe.idle):
                assert client.worker.main([], managed=True) == 0
            assert preflight.call_count == 1 and pipe.claims == 4 and client.worker.STOP.is_set()
            assert len(sites) == 1 and sites[0].client.is_closed
            assert not windows_station.interrupted(root / 'jobs')
            return
        for attempt, expected in enumerate((0, 1, 2, 2), start=1):
            result = client.worker.main()
            assert result == 0
            assert preflight.call_count == attempt
            assert len(sites) == attempt and sites[-1].client.is_closed
            assert render.call_count == expected


def run(root, mode):
    (root / 'jobs').mkdir()
    trial = mode in ('claimTrial', 'claimPilot')
    pipe = QueuePipe(mode in ('claimManaged', 'claimPilot'))
    with patch.object(httpx, 'Client', partial(httpx.Client, transport=httpx.MockTransport(pipe.exchange))), \
            patch('socket.socket.connect', side_effect=AssertionError('unexpected network connection')), \
            patch('socket.getaddrinfo', side_effect=AssertionError('unexpected DNS lookup')), \
            patch.object(client.artwork, 'check_photoshop_idle'), patch.object(client.artwork, 'check_plate_space'), \
            patch.object(client.worker.Site, 'fetch', side_effect=fetch), \
            patch.object(client.project_artist, 'produce', side_effect=pipe.render) as render:
        if mode == 'claimPilot':
            run_pilot(root, pipe)
        elif trial:
            run_trial(root)
        else:
            run_general(root, render, pipe)
        assert render.call_count == 2
    archives = [json.loads(file.read_text(encoding='utf-8')) for file in (root / 'jobs').glob('*/project-archive.json')]
    assert sorted(row['imageOnly'] for row in archives) == [False, True]
    assert all(bool(row['psdKey']) != row['imageOnly'] for row in archives)
    origin = 'http://localhost:5001' if trial else 'http://127.0.0.1:5001'
    assert all(row['site'] == origin for row in archives)


if __name__ == '__main__':
    assert sys.argv[1:] in ([], ['claimTrial'], ['claim'], ['claimManaged'], ['claimPilot'])
    with tempfile.TemporaryDirectory() as temp, redirect_stdout(sys.stderr):
        run(Path(temp).resolve(), sys.argv[1] if len(sys.argv) > 1 else 'claimTrial')
