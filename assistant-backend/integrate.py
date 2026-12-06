"""Install the website assistant into the adjacent Express API checkout.

The default operation previews the exact changes. --apply writes local source
files only. It does not change secrets, start services, publish, or deploy.
"""
import argparse
import difflib
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent
MODULES = ('assistant-route.mjs', 'assistant-tools.mjs', 'assistant-odds.mjs', 'assistant-records.mjs', 'assistant-budget.mjs',
           'assistant-datasets.mjs', 'assistant-cache.mjs', 'assistant-data.mjs', 'assistant-reports.mjs', 'assistant-movement.mjs', 'assistant-queue.mjs')
IMPORT = "import { registerAssistantRoutes } from './assistant-backend/assistant-route.mjs';"
MOVEMENT_IMPORT = "import * as assistantMovement from './line_movement.mjs';"
LEGACY_REGISTER = "registerAssistantRoutes(app, { supabase, getTier, getEV, getSnapshotMetadata, json: express.json, site: SITE });"
REGISTER = "registerAssistantRoutes(app, { supabase, getTier, getEV, getSnapshotMetadata, json: express.json, site: SITE, movement: assistantMovement });"


def prepare(api):
    path = api / 'api.js'
    original = path.read_text(encoding='utf-8')
    updated = original
    if not (api / 'line_movement.mjs').is_file():
        raise ValueError('The API Movement engine (line_movement.mjs) is required.')
    if IMPORT not in updated:
        anchor = "import 'dotenv/config';"
        if updated.count(anchor) != 1:
            raise ValueError('Cannot locate the API import insertion point.')
        updated = updated.replace(anchor, anchor + '\n' + IMPORT)
    if MOVEMENT_IMPORT not in updated:
        updated = updated.replace(IMPORT, IMPORT + '\n' + MOVEMENT_IMPORT)
    if LEGACY_REGISTER in updated:
        updated = updated.replace(LEGACY_REGISTER, REGISTER)
    if REGISTER not in updated:
        anchor = 'registerRefreshIntervalsRoute(app, { getEV, sendGzip, getSnapshotMetadata });'
        if updated.count(anchor) != 1:
            raise ValueError('Cannot locate the API route insertion point.')
        updated = updated.replace(anchor, anchor + '\n' + REGISTER)
    package_path = api / 'package.json'
    package_original = package_path.read_text(encoding='utf-8')
    package = json.loads(package_original)
    dependencies = json.loads((ROOT / 'package.json').read_text(encoding='utf-8'))['dependencies']
    for name, version in dependencies.items():
        existing = package.setdefault('dependencies', {}).get(name)
        if existing and existing != version:
            raise ValueError(f'Review the existing dependency before installing: {name}')
        package['dependencies'][name] = version
    return [(path, original, updated), (package_path, package_original, json.dumps(package, indent='\t') + '\n')]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('api_directory', type=Path)
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    api = args.api_directory.resolve()
    changes = prepare(api)
    for path, old, new in changes:
        print(''.join(difflib.unified_diff(old.splitlines(True), new.splitlines(True), fromfile=str(path), tofile=str(path))), end='')
    print('Runtime modules:', ', '.join(MODULES))
    if not args.apply:
        print('Preview only. Run with --apply to install, then run npm install in the API checkout.')
        return
    target = api / 'assistant-backend'
    target.mkdir(exist_ok=True)
    for name in MODULES:
        # Existing copies must match, so unrelated edits cannot be overwritten.
        existing = target / name
        if existing.exists() and existing.read_bytes() != (ROOT / name).read_bytes():
            raise ValueError(f'Review modified API module before installing: {existing}')
    for name in MODULES:
        (target / name).write_bytes((ROOT / name).read_bytes())
    for path, old, new in changes:
        if old != new:
            newline = '\r\n' if b'\r\n' in path.read_bytes() else '\n'
            path.write_bytes(new.replace('\n', newline).encode('utf-8'))
    print('Installed local source. Set up dependencies and the API environment before enabling the assistant.')


if __name__ == '__main__':
    main()
