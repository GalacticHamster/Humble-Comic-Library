// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
// Builds a Firefox development package for manual live-provider download validation. The package has
// its own extension ID, name and storage, so it can be loaded as a temporary add-on next to an
// installed Humble Library without replacing it or sharing its data. It never talks to Galactic
// Library, and saves files under a clearly named validation folder.
//
//   node tests/downloads-live-package.mjs   → dist/download-validation/extension/manifest.json
import {readFile, writeFile, mkdir, rm} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..'), out = join(root, 'dist', 'download-validation'), stage = join(out, 'package'), extension = join(out, 'extension');
export const VALIDATION_ID = 'humble-library-download-validation@galactichamster.com', VALIDATION_FOLDER = 'HB download validation';
await rm(out, {recursive: true, force: true, maxRetries: 10, retryDelay: 200}); await mkdir(stage, {recursive: true}); await mkdir(extension, {recursive: true});
execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'scripts/package-release.ps1'), '-Target', 'Firefox', '-OutputDirectory', stage], {windowsHide: true, stdio: 'pipe'});
const version = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8')).version;
execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Expand-Archive -LiteralPath $env:HCL_ZIP -DestinationPath $env:HCL_DIR -Force'], {windowsHide: true, env: {...process.env, HCL_ZIP: join(stage, `Humble-Comic-Library-${version}-firefox.zip`), HCL_DIR: extension}});
const replaceOnce = async (file, from, to) => { const p = join(extension, file), s = await readFile(p, 'utf8'); assert.equal(s.split(from).length, 2, `${file} validation rewrite must apply exactly once`); await writeFile(p, s.replace(from, () => to)); };

const manifest = JSON.parse(await readFile(join(extension, 'manifest.json'), 'utf8'));
assert.equal(manifest.browser_specific_settings.gecko.id, 'humble-comic-library@galactichamster.com');
assert.deepEqual(manifest.optional_permissions, ['downloads'], 'downloads stays optional: the browser asks before granting it');
manifest.browser_specific_settings.gecko.id = VALIDATION_ID;
manifest.name = 'Humble Library (download validation)'; manifest.action.default_title = manifest.name;
await writeFile(join(extension, 'manifest.json'), JSON.stringify(manifest, null, 2));
// Separate from the installed extension's Galactic Library pairing: the validation copy has no peer.
await replaceOnce('shared.js', "gl:Object.freeze({name:'Galactic Library',chrome:'pdknncacndkicpogbebdfanniibnnpic',firefox:'galactic-library@galactichamster.com'})",
  "gl:Object.freeze({name:'Galactic Library',chrome:'',firefox:'galactic-library-not-paired@invalid'})");
// Files go to a clearly named validation folder in the browser's download folder.
await replaceOnce('download-humble.js', "ROOT = 'Humble Library'", `ROOT = '${VALIDATION_FOLDER}'`);
// The Library page panel names the validation copy, so it is not confused with the installed one.
await replaceOnce('library-entitlements.js', "make('strong', { textContent: 'Humble Library' })", "make('strong', { textContent: 'Humble Library (download validation copy)' })");
await rm(stage, {recursive: true, force: true, maxRetries: 10, retryDelay: 200});
console.log(join(extension, 'manifest.json'));
