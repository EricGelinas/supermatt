#!/usr/bin/env node
// Prepares a code review's mechanical inputs from this skill's own files and the inputs the host supplies. One
// subcommand per step of SKILL.md that needs one, all writing into the review directory:
//   pin       step 1: diff.patch, untracked, commits.txt and pin.json
//   axes      step 5: <axis>.prompt.md for each axis that runs and, with --peer, <axis>.peer-in.md
//   validate  step 7: validate.host.prompt.md, validate.peer.prompt.md and validate.peer-in.md
//   bundle    the peer input alone, for a prompt that was written another way
// The briefs and the finding rules are read from SKILL.md, which stays their only source. Every failure exits nonzero
// with its reason and leaves none of that run's outputs behind: a missing bundle cannot pass for a complete one.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const AXES = ["standards", "spec", "adversarial"];
const OUTPUTS = {
  pin: ["diff.patch", "untracked", "commits.txt", "pin.json"],
  axes: AXES.flatMap(axis => [`${axis}.prompt.md`, `${axis}.peer-in.md`]),
  validate: ["validate.host.prompt.md", "validate.peer.prompt.md", "validate.peer-in.md"],
};
const OPTIONS = {
  pin: { dir: { type: "string" }, repo: { type: "string" }, "fixed-point": { type: "string" } },
  axes: {
    dir: { type: "string" }, axes: { type: "string" }, peer: { type: "boolean" },
    standards: { type: "string", multiple: true }, spec: { type: "string", multiple: true },
    "test-command": { type: "string" }, "test-result": { type: "string" }, program: { type: "string" },
    prior: { type: "string" }, evidence: { type: "string", multiple: true }, notes: { type: "string" },
  },
  validate: {
    dir: { type: "string" }, "host-validates": { type: "string" }, "peer-validates": { type: "string" },
    evidence: { type: "string", multiple: true }, notes: { type: "string" },
  },
  bundle: { prompt: { type: "string" }, out: { type: "string" }, evidence: { type: "string", multiple: true } },
};

const fail = reason => { throw new Error(reason); };
const exists = path => statSync(path, { throwIfNoEntry: false });
const sections = (...parts) => parts.filter(Boolean).join("\n\n") + "\n";
const listed = files => files.map(file => `- \`${file.path}\``).join("\n");
const fenced = text => {
  let fence = "```";
  while (text.includes(fence)) fence += "`";
  return `${fence}\n${text}\n${fence}`;
};

// What this run writes. It is removed before the run starts and again when the run fails, so that nothing is left
// to pass for the output of a run that did not finish.
const claimed = [];
const discard = () => claimed.forEach(path => [path, `${path}.partial`].forEach(file => rmSync(file, { force: true })));
function claim(paths) {
  claimed.push(...paths);
  discard();
}

function write(files) {
  for (const [path, content] of files) {
    writeFileSync(`${path}.partial`, content);
    renameSync(`${path}.partial`, path);
  }
}

// A linked install reaches this file through a symlink: the skill's own files sit beside the real one.
const skillDir = resolve(dirname(realpathSync(fileURLToPath(import.meta.url))), "..");

// A checkout can hold the skill's files with CRLF line endings; a prompt is written with LF.
function skillText(name) {
  try {
    return readFileSync(join(skillDir, name), "utf8").replaceAll("\r\n", "\n").trim();
  } catch (error) {
    return fail(`cannot read this skill's ${name}: ${error.message}`);
  }
}

function skillParts() {
  const skill = skillText("SKILL.md");
  const quoted = (what, pattern) => skill.match(pattern)?.[1] ?? fail(`SKILL.md no longer holds ${what} where this script reads it`);
  const start = skill.indexOf("\n## Finding rules\n");
  if (start === -1) fail("SKILL.md no longer holds the finding rules where this script reads them");
  const end = skill.indexOf("\n## ", start + 1);
  const preflight = resolve(skillDir, "../../references/scratch-dependencies.md");
  if (!exists(preflight)?.isFile()) fail(`the scratch preflight is missing: ${preflight}`);
  return {
    findingRules: skill.slice(start + 1, end === -1 ? undefined : end).trim(),
    standardsBrief: quoted("the Standards brief", /^\*\*Standards prompt\*\*[^\n]*\n\n(?:- [^\n]*\n)*?- The brief: "([^"\n]+)"$/m),
    specBrief: quoted("the Spec brief", /^\*\*Spec prompt\*\*[^\n]*\n\n(?:- [^\n]*\n)*?- The brief: "([^"\n]+)"$/m),
    wordLimit: quoted("the Adversarial word limit", /^\*\*Adversarial prompt\*\* [^\n]*then "([^"\n]+)"/m),
    peerNote: quoted("the peer note", /^\*\*Peer input\.\*\* [^\n]*the peer: "([^"\n]+)"/m),
    execution: `## Execution access\n\n${quoted("the execution-access brief", /^\*\*Execution access\.\*\* [^"\n]*"([^"\n]+)"/m)}\n\n`
      + `Before editing or running a copied tree, complete the scratch containment and dependency preflight: \`${preflight}\``,
  };
}

function reviewDirectory(dir) {
  if (!dir) fail("--dir <review directory> is required");
  if (!exists(dir)?.isDirectory()) fail(`the review directory does not exist: ${dir}`);
  return realpathSync(dir);
}

// A file a prompt names by its absolute path. Its bytes are kept as read, for a bundle that holds them whole.
function named(path, what) {
  const absolute = resolve(path);
  if (/[\r\n]/.test(absolute)) fail(`${what} has a line break in its path: ${JSON.stringify(absolute)}`);
  const stat = exists(absolute);
  if (!stat) fail(`${what} does not exist: ${absolute}`);
  if (!stat.isFile()) fail(`${what} is not a regular file: ${absolute}`);
  try {
    return { path: absolute, bytes: readFileSync(absolute) };
  } catch (error) {
    return fail(`${what} cannot be read: ${absolute}: ${error.message}`);
  }
}

// Only text goes inline: a built program or other binary stays a path in the prompt.
function inline(file) {
  if (file.bytes.includes(0)) fail(`${file.path} holds a NUL byte, so it is not text that can be inlined whole`);
  return file.bytes;
}

function hostText(path, what) {
  if (!path) return null;
  const text = inline(named(path, what)).toString("utf8").trim();
  return text || fail(`${what} is empty: ${resolve(path)}`);
}

// The pinned review of a directory, with that subcommand's earlier outputs cleared. A directory that was never
// pinned is left as it is: what it holds was written another way.
function pinned(dir, outputs) {
  if (!exists(join(dir, "pin.json"))) fail(`${dir} holds no pin.json: run the pin subcommand first`);
  claim(outputs.map(name => join(dir, name)));
  const read = (name) => {
    try {
      return readFileSync(join(dir, name));
    } catch (error) {
      return fail(`cannot read ${name} in ${dir}: ${error.message}`);
    }
  };
  const pin = JSON.parse(read("pin.json").toString("utf8"));
  const diff = { path: join(dir, "diff.patch"), bytes: read("diff.patch") };
  if (createHash("sha256").update(diff.bytes).digest("hex") !== pin.diffSha256) fail("diff.patch changed since it was pinned: pin again");
  return { ...pin, diff, commits: read("commits.txt").toString("utf8").trim() };
}

function change(pin, prior) {
  return "## The change under review\n\n" + [
    `- Repository: \`${pin.repo}\``,
    `- Fixed point: \`${pin.fixedPoint}\`. Merge-base: \`${pin.mergeBase}\`. Reviewed \`HEAD\`: \`${pin.head}\`.`,
    `- The diff since the merge-base, whole, with uncommitted and untracked changes: \`${pin.diff.path}\``,
    prior && `- This is a follow-up review of the fixes since the last reviewed commit. The prior aggregate report: \`${prior.path}\``,
    pin.commits
      ? `- Commits (\`git log ${pin.fixedPoint}..HEAD --oneline\`):\n\n${fenced(pin.commits)}`
      : "- Commits: none since the fixed point, so the diff holds uncommitted changes only.",
  ].filter(Boolean).join("\n");
}

// The unchanged prompt, the peer note, then each file once between lines that carry one nonce no file contains.
function bundle(prompt, peerNote, files) {
  const seen = new Set();
  const unique = files.filter((file) => {
    const real = realpathSync(file.path);
    return !seen.has(real) && seen.add(real);
  });
  let nonce;
  do {
    nonce = randomBytes(8).toString("hex");
  } while (prompt.includes(nonce) || unique.some(file => file.bytes.includes(nonce)));
  const blocks = unique.flatMap(file => [
    Buffer.from(`\n=== BEGIN ${file.path} ${nonce} ===\n`), inline(file), Buffer.from(`\n=== END ${file.path} ${nonce} ===\n`),
  ]);
  return { bytes: Buffer.concat([Buffer.from(prompt), Buffer.from(`\n${peerNote}\n`), ...blocks]), evidence: unique.map(file => file.path) };
}

function pin(options) {
  const dir = reviewDirectory(options.dir);
  claim(Object.values(OUTPUTS).flat().map(name => join(dir, name)));
  const fixedPoint = options["fixed-point"] ?? fail("--fixed-point <commit, branch or tag> is required");
  if (!options.repo) fail("--repo <repository root> is required");
  if (!exists(options.repo)?.isDirectory()) fail(`the repository does not exist: ${options.repo}`);
  const repo = realpathSync(options.repo);
  const inside = relative(repo, dir);
  if (inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside)) fail(`the review directory must lie outside the repository: ${dir}`);

  // A hook exports variables that aim Git at its own repository and index: the review reads the one named here.
  const env = { ...process.env };
  const run = (command, args, stdout = "pipe") => {
    const result = spawnSync(command, args, { cwd: repo, env, maxBuffer: Infinity, stdio: ["ignore", stdout, "pipe"] });
    if (result.error) fail(`cannot run ${command}: ${result.error.message}`);
    return { status: result.status, stdout: String(result.stdout ?? "").trim(), stderr: String(result.stderr ?? "").trim() };
  };
  const git = (args, stdout) => {
    const result = run("git", ["--no-pager", ...args], stdout);
    if (result.status !== 0) fail(`git ${args[0]} exited ${result.status}: ${result.stderr}`);
    return result.stdout;
  };
  const localVariables = git(["rev-parse", "--local-env-vars"]).split("\n");
  for (const key of [...localVariables, "GIT_NAMESPACE", "GIT_CEILING_DIRECTORIES", "GIT_DISCOVERY_ACROSS_FILESYSTEM"]) delete env[key];
  if (git(["rev-parse", "--show-prefix"])) fail(`--repo must name the repository root: ${repo}`);

  const resolved = fixedPoint.startsWith("-") ? { status: 1 } : run("git", ["rev-parse", "--verify", "--quiet", `${fixedPoint}^{commit}`]);
  if (resolved.status !== 0) fail(`the fixed point does not resolve to a commit: ${fixedPoint}`);
  const head = git(["rev-parse", "--verify", "HEAD"]);
  const base = run("git", ["merge-base", resolved.stdout, head]);
  if (base.status !== 0) fail(`no merge-base between ${fixedPoint} and HEAD: ${base.stderr || "the histories are unrelated"}`);

  // Straight to disk: the diff every reader reads never passes through a terminal or a hook that could shorten it.
  const diffPath = join(dir, "diff.patch");
  const diffFile = openSync(diffPath, "w");
  try {
    git(["diff", "--no-color", "--no-ext-diff", base.stdout], diffFile);
  } finally {
    closeSync(diffFile);
  }
  const helper = run("sh", [join(skillDir, "scripts", "untracked-diff.sh"), dir]);
  if (helper.status !== 0) fail(`the untracked-diff helper exited ${helper.status}: ${helper.stderr}`);
  const diff = readFileSync(diffPath);
  if (diff.length === 0) fail(`the diff is empty: nothing differs from the merge-base ${base.stdout}`);

  const commits = git(["log", "--no-color", "--oneline", `${resolved.stdout}..HEAD`]);
  const pinFile = { repo, fixedPoint, mergeBase: base.stdout, head, diffSha256: createHash("sha256").update(diff).digest("hex") };
  write([[join(dir, "commits.txt"), commits ? `${commits}\n` : ""], [join(dir, "pin.json"), JSON.stringify(pinFile, null, 2) + "\n"]]);
  return {
    dir, ...pinFile, diff: diffPath, diffBytes: diff.length,
    untrackedFiles: readFileSync(join(dir, "untracked")).filter(byte => byte === 0).length,
    commits: commits ? commits.split("\n").length : 0,
  };
}

function axes(options) {
  const dir = reviewDirectory(options.dir);
  const pin = pinned(dir, OUTPUTS.axes);
  const running = (options.axes ?? AXES.join(",")).split(",").map(axis => axis.trim());
  const unknown = running.filter(axis => !AXES.includes(axis));
  if (unknown.length || new Set(running).size !== running.length) fail(`--axes takes each of ${AXES.join(", ")} at most once, comma-separated: ${options.axes}`);
  const runs = axis => running.includes(axis);

  const parts = skillParts();
  const prior = options.prior ? named(options.prior, "the prior aggregate report") : null;
  const changed = change(pin, prior);
  const hostNotes = hostText(options.notes, "the notes file");
  const notes = hostNotes && `## Notes from the host\n\n${hostNotes}`;
  const further = Object.fromEntries(AXES.map(axis => [axis, []]));
  for (const entry of options.evidence ?? []) {
    const [axis, path] = [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)];
    if (!AXES.includes(axis) || !path) fail(`--evidence takes <axis>=<file>, with the axis one of ${AXES.join(", ")}: ${entry}`);
    further[axis].push(named(path, `the ${axis} evidence`));
  }
  const furtherList = axis => further[axis].length ? `## Further evidence\n\n${listed(further[axis])}` : null;
  // What a peer gets inline on an axis: the diff, then every text file that axis's prompt names.
  const evidence = (axis, own = []) => [pin.diff, ...own, ...further[axis], ...(prior ? [prior] : [])];

  const prompts = {};
  if (runs("standards")) {
    const sources = (options.standards ?? []).map(path => named(path, "the standards source"));
    prompts.standards = {
      text: sections(
        "# Standards review", changed,
        `## Standards sources\n\n${sources.length ? listed(sources) : "This repository documents none, so the baseline below applies alone."}`,
        furtherList("standards"), skillText("STANDARDS.md"), `## Brief\n\n${parts.standardsBrief}`, parts.findingRules, parts.execution, notes,
      ),
      evidence: evidence("standards", sources),
    };
  }
  if (runs("spec")) {
    const spec = (options.spec ?? []).map(path => named(path, "the spec"));
    if (!spec.length) fail("the Spec axis needs --spec <file>: leave spec out of --axes when no spec is available");
    prompts.spec = {
      text: sections(
        "# Spec review", changed, `## Spec\n\n${listed(spec)}`, furtherList("spec"),
        `## Brief\n\n${parts.specBrief}`, parts.findingRules, parts.execution, notes,
      ),
      evidence: evidence("spec", spec),
    };
  }
  if (runs("adversarial")) {
    const [command, result] = [options["test-command"], options["test-result"]];
    if (!command || !result) fail("the Adversarial axis needs --test-command and --test-result: the test command this session ran and its result");
    const program = options.program && resolve(options.program);
    if (program && !exists(program)) fail(`the built program does not exist: ${program}`);
    prompts.adversarial = {
      text: sections(
        skillText("ADVERSARIAL.md"), parts.findingRules, changed,
        `## Tests\n\nThe test command this session ran:\n\n${fenced(command)}\n\nIts result:\n\n${fenced(result)}`,
        program && `## Built program\n\nBuilt from the working-tree source the diff represents, so a trigger can be run instead of only traced: \`${program}\``,
        furtherList("adversarial"), parts.execution, notes, parts.wordLimit,
      ),
      evidence: evidence("adversarial"),
    };
  }

  const files = [];
  const ran = {};
  for (const [axis, { text, evidence }] of Object.entries(prompts)) {
    ran[axis] = { prompt: join(dir, `${axis}.prompt.md`) };
    files.push([ran[axis].prompt, text]);
    if (!options.peer) continue;
    const peer = bundle(text, parts.peerNote, evidence);
    Object.assign(ran[axis], { peerIn: join(dir, `${axis}.peer-in.md`), peerInBytes: peer.bytes.length, evidence: peer.evidence });
    files.push([ran[axis].peerIn, peer.bytes]);
  }
  write(files);
  return { dir, ran, notRun: AXES.filter(axis => !runs(axis)) };
}

function validate(options) {
  const dir = reviewDirectory(options.dir);
  const pin = pinned(dir, OUTPUTS.validate);
  const findings = {
    host: hostText(options["host-validates"], "the findings file for the host validator"),
    peer: hostText(options["peer-validates"], "the findings file for the peer validator"),
  };
  if (!findings.host && !findings.peer) fail("pass --host-validates <findings file>, --peer-validates <findings file>, or both");
  const parts = skillParts();
  const evidence = (options.evidence ?? []).map(path => named(path, "the evidence"));
  const notes = hostText(options.notes, "the notes file");
  const prompt = numbered => sections(
    skillText("VALIDATOR.md"), parts.execution, `## Findings\n\n${numbered}`, change(pin, null),
    evidence.length ? `## Evidence\n\n${listed(evidence)}` : null, notes && `## Notes from the host\n\n${notes}`,
  );

  const files = [];
  const written = { dir };
  if (findings.host) {
    written.hostPrompt = join(dir, "validate.host.prompt.md");
    files.push([written.hostPrompt, prompt(findings.host)]);
  }
  if (findings.peer) {
    const text = prompt(findings.peer);
    const peer = bundle(text, parts.peerNote, [pin.diff, ...evidence]);
    Object.assign(written, {
      peerPrompt: join(dir, "validate.peer.prompt.md"), peerIn: join(dir, "validate.peer-in.md"), peerInBytes: peer.bytes.length, evidence: peer.evidence,
    });
    files.push([written.peerPrompt, text], [written.peerIn, peer.bytes]);
  }
  write(files);
  return written;
}

function bundleOnly(options) {
  const out = resolve(options.out ?? fail("--out <file> is required"));
  const sources = [options.prompt ?? fail("--prompt <file> is required"), ...(options.evidence ?? [])];
  const real = path => (exists(path) ? realpathSync(path) : resolve(path));
  if (sources.map(real).includes(real(out))) fail(`--out names one of the files to bundle: ${out}`);
  claim([out]);
  const [prompt, ...evidence] = sources.map((path, index) => named(path, index ? "the evidence" : "the prompt"));
  const peer = bundle(inline(prompt), skillParts().peerNote, evidence);
  write([[out, peer.bytes]]);
  return { peerIn: out, peerInBytes: peer.bytes.length, evidence: peer.evidence };
}

const commands = { pin, axes, validate, bundle: bundleOnly };
try {
  const [command, ...rest] = process.argv.slice(2);
  if (!Object.hasOwn(commands, command)) fail("Usage: prepare-review.mjs <pin|axes|validate|bundle> [options], as SKILL.md gives them");
  const options = parseArgs({ args: rest, options: OPTIONS[command], allowPositionals: false }).values;
  process.stdout.write(JSON.stringify(commands[command](options), null, 2) + "\n");
} catch (error) {
  discard();
  console.error(`Review preparation failed: ${error.message}`);
  process.exitCode = 1;
}
