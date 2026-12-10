#!/usr/bin/env python3
"""Inventory private GitHub discussions without writing their text or identifiers to disk."""
import argparse
from collections import Counter
import json
import re
import subprocess

PATTERNS = {
    'credential_marker': re.compile(
        r'(?:-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----|\b(?:github_pat_|gh[pousr]_|sk-(?:proj-|svcacct-)?)[A-Za-z0-9_-]{18,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b)'),
    'named_credential_value': re.compile(
        r'''(?i)\b(?:api[_-]?key|api[_-]?secret|invite[_-]?code|access[_-]?token|authorization)\s*["']?\s*[:=]\s*["']?(?:Bearer\s+)?[A-Za-z0-9_+/=-]{12,}'''),
    'possible_chain_identifier': re.compile(r'(?<![A-Za-z0-9])[1-9A-HJ-NP-Za-km-z]{32,90}(?![A-Za-z0-9])'),
    'order_or_signature_value': re.compile(
        r'''(?i)\b(?:order[_-]?id|txid|signature|transaction[_-]?id)\s*["']?\s*[:=]\s*["']?[A-Za-z0-9_-]{6,}'''),
    'credential_in_url': re.compile(r'[?&](?:api[_-]?key|auth|token|invite[_-]?code|x-amz-signature)=[^&#\s)]{8,}', re.I),
    'embedded_media_or_attachment': re.compile(
        r'!\[[^\]]*\]\(|<(?:img|video|audio)\b|github\.com/(?:user-attachments|[^/ ]+/[^/ ]+/files)/|user-images\.githubusercontent\.com/', re.I),
}
REPO_PATTERN = re.compile(r'[\w.-]+/[\w.-]+')

def github_pages(endpoint):
    result = subprocess.run(['gh', 'api', '--paginate', '--jq', '.[] | @json', endpoint], stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, check=False)
    if result.returncode:
        raise SystemExit('GitHub inventory request failed. No complete report was produced.')
    return [json.loads(line) for line in result.stdout.splitlines() if line]

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('repository', metavar='OWNER/REPOSITORY')
    args = parser.parse_args()
    if not REPO_PATTERN.fullmatch(args.repository):
        parser.error('Specify a repository using OWNER/REPOSITORY.')
    repo = 'repos/' + args.repository
    documents = Counter()
    matches = Counter()

    def inspect(kind, content):
        documents[kind] += 1
        for label, pattern in PATTERNS.items():
            if pattern.search(content):
                matches[label] += 1

    for entry in github_pages(repo + '/issues?state=all&per_page=100'):
        kind = 'pull_request' if 'pull_request' in entry else 'issue'
        inspect(kind, entry['title'] + '\n' + (entry['body'] or ''))
        if kind == 'pull_request':
            for review in github_pages(repo + '/pulls/' + str(entry['number']) + '/reviews?per_page=100'):
                inspect('pull_request_review', review['body'] or '')
    for endpoint, kind in [('issues/comments','discussion_comment'), ('pulls/comments','inline_review_comment')]:
        for row in github_pages(repo + '/' + endpoint + '?per_page=100'):
            inspect(kind, row['body'] or '')

    print(json.dumps({'documents':dict(documents),
                      'documents_with_candidate':{key:matches[key] for key in PATTERNS}}, indent=2))

if __name__ == '__main__':
    main()
