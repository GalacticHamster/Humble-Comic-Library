// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
// Builds a development package for live-provider download validation. The package has its own
// extension identity, name and storage, so it can run next to an installed Humble Library without
// replacing it or sharing its data. It never talks to Galactic Library, and saves files under a
// clearly named validation folder.
//
//   node tests/downloads-live-package.mjs [--chrome]
//     Firefox (default): audit-artifacts/download-management/live-firefox/extension.
//     Chrome: audit-artifacts/download-management/live-chrome/extension, loaded unpacked by
//     tests/downloads-live-chrome.mjs. Chrome cannot accept an optional-permission prompt under
//     automation, so this package requests "downloads" at install.
import {readFile, writeFile, mkdir, rm, realpath, lstat} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';

export const VALIDATION_ID = 'humble-library-download-validation@galactichamster.com', VALIDATION_FOLDER = 'HB download validation';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const validationOutput = chrome => join(root, 'audit-artifacts', 'download-management', chrome ? 'live-chrome' : 'live-firefox');

export async function buildValidationPackage({chrome = false} = {}) {
  const out = validationOutput(chrome), stage = join(out, 'package'), extension = join(out, 'extension');
  await mkdir(out, {recursive: true});
  assert.equal(await realpath(out), join(await realpath(root), 'audit-artifacts', 'download-management', chrome ? 'live-chrome' : 'live-firefox'));
  // Only the package and extension folders are replaced: live results and the control file beside
  // them survive a rebuild.
  for (const dir of [stage, extension]) {
    const existing = await lstat(dir).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (existing) assert(existing.isDirectory() && await realpath(dir) === dir, 'Validation build must stay in its disposable directory');
    await rm(dir, {recursive: true, force: true, maxRetries: 10, retryDelay: 200});
  }
  await mkdir(stage, {recursive: true}); await mkdir(extension, {recursive: true});
  execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'scripts/package-release.ps1'), '-Target', chrome ? 'Chrome' : 'Firefox', '-OutputDirectory', stage], {windowsHide: true, stdio: 'pipe'});
  const version = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8')).version;
  execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Expand-Archive -LiteralPath $env:HCL_ZIP -DestinationPath $env:HCL_DIR -Force'], {windowsHide: true, env: {...process.env, HCL_ZIP: join(stage, `Humble-Comic-Library-${version}${chrome ? '' : '-firefox'}.zip`), HCL_DIR: extension}});
  const replaceOnce = async (file, from, to) => { const p = join(extension, file), s = await readFile(p, 'utf8'); assert.equal(s.split(from).length, 2, `${file} validation rewrite must apply exactly once`); await writeFile(p, s.replace(from, () => to)); };

  const manifest = JSON.parse(await readFile(join(extension, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.optional_permissions, ['downloads'], 'release packages keep downloads optional');
  if (chrome) {
    // An unpacked extension's ID comes from its folder, so it never matches the store installation.
    assert.equal(manifest.browser_specific_settings, undefined);
    manifest.permissions.push('downloads'); delete manifest.optional_permissions;
  } else {
    assert.equal(manifest.browser_specific_settings.gecko.id, 'humble-comic-library@galactichamster.com');
    manifest.browser_specific_settings.gecko.id = VALIDATION_ID;
  }
  manifest.name = 'Humble Library (download validation)'; manifest.action.default_title = manifest.name;
  // Identifies the exact build in compatibility reports.
  manifest.version_name = 'validation ' + new Date().toISOString();
  await writeFile(join(extension, 'manifest.json'), JSON.stringify(manifest, null, 2));
  // Separate from any installed extension's Galactic Library pairing: the validation copy has no peer.
  await replaceOnce('shared.js', "gl:Object.freeze({name:'Galactic Library',chrome:'pdknncacndkicpogbebdfanniibnnpic',firefox:'galactic-library@galactichamster.com'})",
    "gl:Object.freeze({name:'Galactic Library',chrome:'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',firefox:'galactic-library-not-paired@invalid'})");
  // Files go to a clearly named validation folder in the browser's download folder.
  await replaceOnce('download-humble.js', "ROOT = 'Humble Library'", `ROOT = '${VALIDATION_FOLDER}'`);
  // The Library page panel names the validation copy, so it is not confused with an installed one.
  await replaceOnce('library-entitlements.js', "make('strong', { textContent: 'Humble Library' })", "make('strong', { textContent: 'Humble Library (download validation copy)' })");
  await rm(stage, {recursive: true, force: true, maxRetries: 10, retryDelay: 200});
  return extension;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) console.log(join(await buildValidationPackage({chrome: process.argv.includes('--chrome')}), 'manifest.json'));
