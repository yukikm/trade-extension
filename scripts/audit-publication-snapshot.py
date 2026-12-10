#!/usr/bin/env python3
"""Read the pinned private Git objects and release builds. Emit counts, never matches."""
import argparse
from collections import Counter
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import re
import subprocess
import sys
from zipfile import ZipFile

from PIL import Image
from publication_indicators import indicators

ROOT = Path(__file__).resolve().parents[1]
PIN = ROOT / 'docs/detail/publication-scope.json'
def git(*args, data=None):
    return subprocess.run(['git', *args], cwd=ROOT, input=data, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, check=True).stdout


class Inventory:
    def __init__(self):
        self.kinds = Counter()
        self.flags = Counter()
        self.image_flags = Counter()

    def read(self, data):
        if data.startswith(b'\x89PNG\r\n\x1a\n'):
            kind = 'png'
            with Image.open(BytesIO(data)) as im:
                im.load()
                flags = indicators(' '.join(v for v in im.info.values() if isinstance(v, str)))
                if im.info:
                    flags.add('png_has_metadata')
            # OCR is a secondary check. Every unlicensed image is excluded even
            # if visual text or a redacted account escapes OCR.
            ocr = subprocess.run(['tesseract', 'stdin', 'stdout', '-l', 'eng', '--psm', '11'],
                                 input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True)
            flags.update(indicators(ocr.stdout.decode()))
        else:
            try:
                text = data.decode('utf-8')
                if '\x00' in text:
                    raise ValueError()
            except (UnicodeDecodeError, ValueError):
                kind, flags = 'other_binary', {'manual_binary_review'}
            else:
                kind, flags = 'text', indicators(text)
        self.add(kind, flags)
        return kind, flags

    def add(self, kind, flags):
        self.kinds[kind] += 1
        self.flags.update(flags)
        if kind == 'png':
            self.image_flags.update(flags)

    def summary(self):
        return {'objects': dict(sorted(self.kinds.items())), 'flagged_objects': dict(sorted(self.flags.items())),
                'flagged_images': dict(sorted(self.image_flags.items()))}


def tree(commit):
    entries = git('ls-tree', '-rz', '--full-tree', commit).split(b'\0')[:-1]
    result = {}
    for entry in entries:
        metadata, path = entry.split(b'\t', 1)
        mode, kind, oid = metadata.decode().split()
        result[path.decode()] = mode, kind, oid
    return result


def publication_audit(pin, artifacts):
    tips = list(pin['heads'].values())
    commit = pin['commit']
    if pin['heads']['main'] != commit:
        raise ValueError('Target mismatch')
    initial = set(git('rev-list', *tips).decode().splitlines())
    tips = sorted(set(tips) | set(pin['advertised_refs'].values()))
    commits = git('rev-list', *tips).decode().splitlines()
    blobs, initial_blobs, paths = set(), set(), set()
    unsafe_modes = Counter()
    for revision in commits:
        for path, (mode, kind, oid) in tree(revision).items():
            paths.add(path)
            if kind == 'blob':
                blobs.add(oid)
                if revision in initial:
                    initial_blobs.add(oid)
            if mode not in {'100644', '100755'}:
                unsafe_modes[(mode, path)] += 1
    target_tree = tree(commit)
    target_ids = {entry[2] for entry in target_tree.values()}
    candidates = pin['candidate_files']
    if any(target_tree.get(path) != ('100644', 'blob', oid) for path, oid in candidates.items()):
        raise ValueError('Candidate file changed')
    candidate_ids = set(candidates.values())
    states = {name: Inventory() for name in ['history', 'initial_history', 'target', 'candidate', 'commit_metadata']}
    cached = {}
    # A single git process avoids exporting Git objects to disk.
    objects = sorted(blobs | set(commits))
    with subprocess.Popen(['git', 'cat-file', '--batch'], cwd=ROOT, stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as batch:
        for oid in objects:
            batch.stdin.write(oid.encode() + b'\n')
            batch.stdin.flush()
            header = batch.stdout.readline().split()
            if len(header) != 3:
                raise ValueError('Unreachable object')
            length = int(header[2])
            data = batch.stdout.read(length)
            if len(data) != length or batch.stdout.read(1) != b'\n':
                raise ValueError('Truncated object')
            if header[1] == b'commit':
                states['commit_metadata'].read(data)
            else:
                kind, hit = states['history'].read(data)
                if oid in initial_blobs:
                    states['initial_history'].add(kind, hit)
                if oid in target_ids:
                    states['target'].add(kind, hit)
                if oid in candidate_ids:
                    states['candidate'].add(kind, hit)
                if kind == 'png':
                    cached[sha256(data).hexdigest()] = hit
        batch.stdin.close()
    manifest = {'commits': len(commits), 'initial_commits': len(initial), 'initial_blobs': len(initial_blobs), 'blobs': len(blobs), 'unique_paths': len(paths),
                'target_paths': len(target_tree), 'non_regular_paths': len(unsafe_modes),
                'flagged_paths': dict(sorted(Counter(flag for path in paths for flag in indicators(path)).items())),
                'sensitive_paths': sum(bool(re.search(r'(?i)(?:^|/)(?:\.env(?!\.example$)|\.dev\.vars|[^/]+\.(?:pem|key|p12|log|csv|sqlite|db)$)', path)) for path in paths),
                **{k: v.summary() for k, v in states.items()}}
    expected_members = {p.removeprefix('extension/') for p in target_tree if p.startswith('extension/')}
    evaluated = {}
    for name, expected in pin['artifacts'].items():
        data = (artifacts / name).read_bytes()
        if sha256(data).hexdigest() != expected:
            raise ValueError('Artifact differs from the reviewed build')
        result = Inventory()
        if name.endswith('.zip'):
            with ZipFile(BytesIO(data)) as archive:
                names = archive.namelist()
                if len(names) != len(set(names)) or set(names) != expected_members:
                    raise ValueError('Unexpected ZIP member')
                for member in archive.infolist():
                    content = archive.read(member)
                    digest = sha256(content).hexdigest()
                    if digest in cached:
                        result.add('png', cached[digest])
                    else:
                        result.read(content)
        else:
            result.read(data)
        evaluated[name] = result.summary()
    return {'repository': manifest, 'artifacts': evaluated}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('artifacts', type=Path, help='dist directory from the pinned release build')
    args = parser.parse_args()
    result = publication_audit(json.loads(PIN.read_text()), args.artifacts)
    print(json.dumps(result, indent=2, sort_keys=True))


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        sys.exit('Publication scan incomplete: ' + type(error).__name__)
