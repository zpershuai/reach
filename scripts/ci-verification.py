"""Reuse only complete default-branch push checks for this exact checkout."""
import json
import os
import subprocess
import time
from urllib.parse import urlencode


def api(path):
    raw = subprocess.check_output(['gh', 'api', path], timeout=30)
    return json.loads(raw)


def find_verified_run(repo, branch, sha, *, wait=1200):
    url = f'repos/{repo}/actions'
    query = urlencode({'branch': branch, 'head_sha': sha, 'event': 'push'})
    deadline = time.monotonic() + wait
    while True:
        runs = api(f'{url}/workflows/verify.yml/runs?{query}')['workflow_runs']
        run = next((r for r in runs if r['head_sha'] == sha and r['event'] == 'push'
                    and r['path'] == '.github/workflows/verify.yml' and r['head_branch'] == branch
                    and r['head_repository']['full_name'] == repo and r['repository']['full_name'] == repo), None)
        if not run:
            return None
        if run['status'] == 'completed':
            if run['conclusion'] != 'success':
                return None
            jobs = api(f"{url}/runs/{run['id']}/jobs?filter=latest")['jobs']
            passed = {j['name'] for j in jobs if j['conclusion'] == 'success' and j['head_sha'] == sha}
            required = {'verify (ubuntu-24.04)', 'verify (macos-15-intel)', 'packaging'}
            return run['id'] if required <= passed else None
        if time.monotonic() >= deadline:
            return None
        # Give a simultaneous main push time to finish before starting another matrix.
        time.sleep(30)


if __name__ == '__main__':
    try:
        run_id = find_verified_run(os.environ['GITHUB_REPOSITORY'], os.environ['DEFAULT_BRANCH'], os.environ['GITHUB_SHA'])
    except (subprocess.SubprocessError, OSError, ValueError, KeyError, TypeError):
        print('::warning::Verification history unavailable, running all checks locally in this workflow.')
        run_id = None
    if type(run_id) is int and run_id > 0:
        with open(os.environ['GITHUB_OUTPUT'], 'a') as output:
            print(f'verified_run={run_id}', file=output)
