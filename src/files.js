// Rough input-token estimate for a local file or directory.
// Heuristic: ~4 bytes per token, a common rule of thumb for English text and code.
// Real tokenizers differ (non-English text, minified code and binary data can be far off),
// so results are labelled as a rough estimate.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { CliError } from "./core.js";

export const BYTES_PER_TOKEN = 4;
export const SKIPPED_DIRS = new Set([".git", "node_modules"]);
export const FILE_ESTIMATE_NOTE = "rough heuristic: ~4 bytes per token; actual tokenizer counts differ";

function isBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

/** Walk a file or directory (not following symlinks) and sum bytes of regular, non-binary files. */
export function estimateFileTokens(target) {
  const root = resolve(target);
  let st;
  try { st = lstatSync(root); } catch { throw new CliError(`path not found: ${target}`); }
  if (st.isSymbolicLink()) {
    throw new CliError(`${target} is a symbolic link; pass the file or directory it points to`);
  }
  if (!st.isFile() && !st.isDirectory()) throw new CliError(`${target} is not a regular file or directory`);

  const res = { path: target, kind: st.isDirectory() ? "directory" : "file", files: 0, bytes: 0, skipped_binary: 0, skipped_dirs: 0, skipped_other: 0 };
  const visitFile = (p, s) => {
    let buf;
    try { buf = readFileSync(p); } catch (e) { throw new CliError(`cannot read ${p}: ${e.code || e.message}`); }
    if (isBinary(buf)) { res.skipped_binary++; return; }
    res.files++;
    res.bytes += s.size;
  };
  const walk = (p) => {
    let entries;
    try { entries = readdirSync(p, { withFileTypes: true }); } catch (e) { throw new CliError(`cannot read directory ${p}: ${e.code || e.message}`); }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const full = join(p, e.name);
      if (e.isSymbolicLink()) { res.skipped_other++; continue; }
      if (e.isDirectory()) {
        if (SKIPPED_DIRS.has(e.name)) { res.skipped_dirs++; continue; }
        walk(full);
      } else if (e.isFile()) {
        visitFile(full, lstatSync(full));
      } else {
        res.skipped_other++;
      }
    }
  };
  if (st.isFile()) visitFile(root, st);
  else walk(root);

  res.estimated_input_tokens = res.bytes === 0 ? 0 : Math.max(1, Math.ceil(res.bytes / BYTES_PER_TOKEN));
  res.bytes_per_token = BYTES_PER_TOKEN;
  res.note = FILE_ESTIMATE_NOTE;
  return res;
}
