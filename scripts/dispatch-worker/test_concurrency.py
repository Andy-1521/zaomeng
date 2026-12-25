import os
import tempfile
import threading
import unittest
from unittest.mock import patch

import worker


class WorkerCapacity(unittest.TestCase):
    def test_twenty_distinct_threads_before_next_poll(self):
        # Hold all jobs until the scheduler itself waits at capacity.
        gate = threading.Barrier(21, timeout=10)
        threads = set()
        stop = threading.Event()

        def run_job(site, job, root):
            threads.add(threading.get_ident())
            gate.wait()
            return True

        def at_capacity(seconds):
            stop.set()
            gate.wait()

        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, {
            'DISPATCH_SITE_URL': 'http://localhost:5001', 'DISPATCH_WORKER_TOKEN': 'test',
            'DISPATCH_WORK_DIR': root, 'DISPATCH_CONCURRENCY': '20', 'DISPATCH_CODEX_PROJECT': ''
        }), patch('sys.argv', ['worker.py']), patch.object(worker, 'STOP', stop), \
                patch.object(stop, 'wait', at_capacity), patch.object(worker.signal, 'signal'), \
                patch.object(worker, 'Site') as site, patch.object(worker, 'Models'), \
                patch.object(worker.os, 'umask'), patch.object(worker, 'run_job', run_job), \
                patch.object(worker.subprocess, 'run') as photoshop:
            photoshop.return_value.returncode = 0
            claim = site.return_value.action
            claim.side_effect = [{'job': {'id': i}} for i in range(21)]
            self.assertEqual(worker.main(), 0)
            self.assertEqual(len(threads), 20)
            self.assertEqual(claim.call_count, 20)
            claim.assert_called_with('claim', slots=20, twoStage=False)
            os.environ['DISPATCH_CONCURRENCY'] = '21'
            with self.assertRaisesRegex(ValueError, '并发数'):
                worker.main()
