"""Best-effort near-duplicate lookup. The site, not the local index, grants access."""
import hashlib
import os
import shutil
import tempfile
import threading
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from PIL import Image, ImageOps

# Windows uses Python 3.12; offline Mac replays also run on 3.9.
popcount = getattr(int, 'bit_count', lambda value: bin(value).count('1'))


def signature(path):
    with Image.open(path) as image:
        if image.width * image.height > 24000000:
            return None
        image.draft('RGB', (256, 256))
        image.thumbnail((512, 512), Image.Resampling.BILINEAR)
        photo = ImageOps.exif_transpose(image)
        ratio = photo.width / photo.height
        small = photo.convert('RGBA').resize((48, 48), Image.Resampling.LANCZOS)
    gray = small.convert('L')
    if np.asarray(gray).std() < 14:
        return None
    edges = np.asarray(gray.resize((17, 16)), dtype=np.int16)
    edges = np.diff(edges, axis=1)
    bits = np.packbits(np.stack((edges > 5, edges < -5)))
    return ratio, int.from_bytes(bits.tobytes(), 'big'), np.asarray(small)


@dataclass(frozen=True)
class Entry:
    work: Path
    receipt: dict
    hollow: bool
    stamps: tuple
    fingerprint: tuple


def stamps(work, psd):
    if work.is_symlink() or work.resolve() != work.absolute():
        raise ValueError('non-local archive')
    result = []
    for name in ('photo-0', 'effect.png', 'draft.psd') if psd else ('photo-0', 'effect.png'):
        path = work / name
        if path.is_symlink() or not path.is_file():
            raise ValueError('missing archive')
        stat = path.stat()
        if not 0 < stat.st_size <= 120 * 1024**2:
            raise ValueError('invalid size')
        result.append((stat.st_size, stat.st_mtime_ns, stat.st_ino))
    return tuple(result)


def shortlist(entries, photo, hollow):
    query = signature(photo)
    if query is None:
        return []
    ratio, bits, pixels = query
    hits = []
    refined = 0
    for item in entries:
        if item.hollow != hollow:
            continue
        aspect, code, rgb = item.fingerprint
        if abs(ratio / aspect - 1) > .008 or popcount(bits ^ code) > 32:
            continue
        delta = np.abs(np.subtract(pixels, rgb, dtype=np.int16))
        # A small but strong local change (e.g. a different word) matters too.
        if delta.max() <= 28 and delta.mean() <= 2 and np.count_nonzero(delta > 12) <= 12:
            hits.append((float(delta.mean()), item))
        refined += 1
        if refined >= 32:
            break
    return [entry for _, entry in sorted(hits, key=lambda hit: hit[0])[:3]]


class Lookup:
    def __init__(self):
        self.hit = threading.Event()
        self.done = threading.Event()
        self.lock = threading.Lock()
        self.closed = False
        self.staged = None
        self.published = None

    def close(self):
        with self.lock:
            self.closed = True
            staged, self.staged = self.staged, None
        if staged:
            try:
                staged.cleanup()
            except OSError:
                pass
        if self.published:
            shutil.rmtree(self.published, ignore_errors=True)
            self.published = None

    def take(self, directory):
        # Never wait for a miss. Allow only an already identified hit a short grace period.
        if self.hit.is_set():
            self.done.wait(.15)
        with self.lock:
            self.closed = True
        if self.staged is None:
            return False
        try:
            os.rename(self.staged.name, directory / 'similar')
        except OSError:
            self.close()
            return False
        self.published = directory / 'similar'
        return True


class ArtworkHistory:
    def __init__(self):
        self.entries = {}
        self.indexing = threading.Lock()
        self.slots = threading.BoundedSemaphore(2)

    def refresh(self, approved):
        if not self.indexing.acquire(False):
            return
        try:
            threading.Thread(target=self._refresh, args=(approved,), daemon=True).start()
        except RuntimeError:
            self.indexing.release()

    def _refresh(self, approved):
        try:
            updated = {}
            for work, record, receipt in approved:
                try:
                    job = receipt['jobId']
                    prefix = hashlib.sha256(job.encode()).hexdigest()[:16] + '-'
                    hollow = record.get('revisionHollow', record.get('hollow'))
                    if not work.name.startswith(prefix) or type(hollow) is not bool or record.get('customTemplate'):
                        continue
                    prior = self.entries.get(job)
                    if prior and prior.work == work and prior.receipt == receipt:
                        if prior.hollow == hollow:
                            updated[job] = prior
                        continue
                    if (work/'photo-1').exists():
                        continue
                    stamp = stamps(work, receipt['psdKey'])
                    key = signature(work / 'photo-0')
                    if key is not None:
                        updated[job] = Entry(work, receipt, hollow, stamp, key)
                except Exception:
                    continue  # One damaged archive must not disable the rest.
            self.entries = updated
        finally:
            self.indexing.release()

    def start(self, site, job, sources):
        order = job['order']
        if (not self.entries or len(sources) != 1 or job.get('attempt') != 1 or job.get('flatStage') != 'preview'
                or order.get('customTemplate') or order.get('revisionHollow') is not None
                or type(order.get('hollow')) is not bool or any(job.get(field) for field in (
                    'previousPsdUrl', 'previousEffectUrl', 'flatReferenceUrl', 'templateChanged', 'revisionMode',
                    'revisionNote', 'roundRevisionNote', 'revisionAttachments', 'noPaidGeneration'))
                or not self.slots.acquire(False)):
            return None
        lookup = Lookup()
        try:
            threading.Thread(target=self._search, args=(lookup, site, job, sources[0]), daemon=True).start()
        except RuntimeError:
            self.slots.release()
            return None
        return lookup

    def _search(self, lookup, site, job, photo):
        try:
            hits = shortlist(self.entries.values(), photo, job['order']['hollow'])
            if not hits or lookup.closed:
                return
            lookup.hit.set()
            allowed = site.action('artworkReferences', jobId=job['jobId'], lease=job['lease'],
                                  jobIds=[hit.receipt['jobId'] for hit in hits])['references']
            for item in hits:
                if item.receipt not in allowed or lookup.closed:
                    continue
                psd = item.receipt['psdKey']
                if stamps(item.work, psd) != item.stamps:
                    continue
                staged = tempfile.TemporaryDirectory(dir=photo.parent, prefix='.reference-')
                try:
                    names = ['effect.png']
                    if psd and not job['order'].get('imageOnly'):
                        names.append('draft.psd')
                    for name in names:
                        shutil.copyfile(item.work / name, Path(staged.name) / name)
                    if stamps(item.work, psd) != item.stamps:
                        return
                    with lookup.lock:
                        if not lookup.closed:
                            lookup.staged = staged
                            staged = None
                    return
                finally:
                    if staged is not None:
                        staged.cleanup()
        except Exception:
            return  # Optional hint only: no retries or order failure on timeout/old site.
        finally:
            lookup.done.set()
            self.slots.release()
