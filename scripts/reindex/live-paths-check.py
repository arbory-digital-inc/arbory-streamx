#!/usr/bin/env python3
"""Decide, for each live path, whether republish-all.sh may re-publish it.

Reads paths (one per line) on stdin and writes one tab-separated line per path,
in input order:

    publish            <path>
    orphan             <path>  <why>   live, but its DA source document is gone
    unpublished-edits  <path>  <why>   preview was built from a newer source than live
    not-live           <path>  <why>   the sitemap lists it, the admin API does not
    check-failed       <path>  <why>   could not tell; not published, to be safe

Only `publish` lines are published. See "IT ONLY RE-PUBLISHES WHAT IS ALREADY
LIVE" in republish-all.sh for why the others are not.

The source check covers pages authored in DA (sourceLocation
`markup:https://content.da.live/...`); a page from any other source is not
checked for it. The token (env AEM_TOKEN) is the same admin bearer token
republish-all.sh publishes with; DA accepts it.
"""
import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor

DA_MARKUP = 'markup:https://content.da.live/'
# DA's edge refuses Python's default User-Agent.
UA = 'arbory-streamx-republish-all'


def fetch(url, token, method='GET'):
    req = urllib.request.Request(url, method=method, headers={
        'Authorization': f'Bearer {token}', 'User-Agent': UA,
    })
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as e:
        return e.code, b''
    except OSError as e:  # timeouts, DNS, resets
        return 0, str(e).encode()


def da_source_url(source_location):
    """admin.da.live URL of the document behind a DA sourceLocation, or None."""
    if not source_location or not source_location.startswith(DA_MARKUP):
        return None
    doc = source_location[len(DA_MARKUP):]
    if doc.endswith('/'):
        doc += 'index'
    return f'https://admin.da.live/source/{doc}.html'


def decide(path, args, token):
    code, body = fetch(f'https://admin.hlx.page/status/{args.org}/{args.site}/{args.ref}{path}', token)
    if code != 200:
        return 'check-failed', f'status HTTP {code}'
    try:
        status = json.loads(body)
    except ValueError:
        return 'check-failed', 'status not JSON'
    live, preview = status.get('live') or {}, status.get('preview') or {}

    if live.get('status') != 200:
        return 'not-live', f"live HTTP {live.get('status')}"

    source = da_source_url(preview.get('sourceLocation') or live.get('sourceLocation'))
    if source:
        code, _ = fetch(source, token)
        if code == 404:
            return 'orphan', 'no DA source document'
        if code != 200:
            return 'check-failed', f'DA source HTTP {code}'

    built_from = (preview.get('sourceLastModified'), live.get('sourceLastModified'))
    if not args.allow_edits and all(built_from) and built_from[0] != built_from[1]:
        return 'unpublished-edits', f'preview source {built_from[0]}, live source {built_from[1]}'

    return 'publish', ''


def main():
    parser = argparse.ArgumentParser(description=__doc__.split('\n', 1)[0])
    parser.add_argument('--org', required=True)
    parser.add_argument('--site', required=True)
    parser.add_argument('--ref', required=True)
    parser.add_argument('--allow-edits', type=int, default=0)
    parser.add_argument('--workers', type=int, default=8)
    args = parser.parse_args()
    token = os.environ.get('AEM_TOKEN', '')
    if not token:
        sys.exit('error: AEM_TOKEN is not set')

    paths = [line.strip() for line in sys.stdin if line.strip()]
    with ThreadPoolExecutor(args.workers) as pool:
        results = pool.map(lambda p: (p, *decide(p, args, token)), paths)
        for path, verdict, why in results:
            print('\t'.join(x for x in (verdict, path, why) if x))


if __name__ == '__main__':
    main()
