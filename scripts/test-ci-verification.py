import runpy
from pathlib import Path
import unittest
from unittest.mock import patch

find = runpy.run_path(str(Path(__file__).with_name('ci-verification.py')))['find_verified_run']
repo = 'example/repo'
sha = 'a' * 40
run = dict(event='push', path='.github/workflows/verify.yml', head_branch='main', head_sha=sha,
           head_repository={'full_name': repo}, repository={'full_name': repo},
           id=123, status='completed', conclusion='success')
jobs = [dict(head_sha=sha, name=name, conclusion='success')
        for name in ['verify (ubuntu-24.04)', 'verify (macos-15-intel)', 'packaging']]


class Verification(unittest.TestCase):
    def lookup(self, history, checks=jobs, wait=0):
        replies = [{'workflow_runs': [r]} for r in history] + [{'jobs': checks}]
        with patch.dict(find.__globals__, api=lambda _: replies.pop(0)):
            return find(repo, 'main', sha, wait=wait)

    def test_same_commit_only(self):
        self.assertEqual(self.lookup([run]), 123)
        for field, value in [('event', 'pull_request'), ('head_sha', 'b' * 40), ('head_branch', 'other'),
                             ('head_repository', {'full_name': 'other/fork'}), ('conclusion', 'failure'),
                             ('path', '.github/workflows/release.yml'), ('status', 'queued')]:
            with self.subTest(field=field):
                self.assertIsNone(self.lookup([dict(run, **{field: value})]))

    def test_requires_all_three_successes(self):
        for changes in [{'conclusion': 'skipped'}, {'conclusion': 'cancelled'}, {'head_sha': 'b' * 40}]:
            self.assertIsNone(self.lookup([run], jobs[:2] + [dict(jobs[2], **changes)]))
        self.assertIsNone(self.lookup([run], jobs[1:]))

    @patch('time.sleep')
    def test_simultaneous_push(self, sleep):
        self.assertEqual(self.lookup([dict(run, status='in_progress'), run], wait=60), 123)
        sleep.assert_called_once_with(30)


if __name__ == '__main__':
    unittest.main()
