// Links the skills in skills/ into Pi and Claude Code, for each of the two that is on this computer. A link is ours
// when it points into this clone's skills/, when it still points where setup is recorded to have pointed it, or when
// it dangles, has the name of one of our skills, and ends in skills/ and that name. Any other entry stays as it is.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { expandHome } from "./io.mjs";
import { errorFromKey, msg } from "./messages.mjs";

const SOURCE = join(realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), "..")), "skills");
export const SKILL_NAMES = readdirSync(SOURCE)
  .filter((name) => existsSync(join(SOURCE, name, "SKILL.md")))
  .sort();

/** @typedef {Map<string, string>} Recorded  Links that setup made, from each link's path to its target. */
/** @typedef {{ env: NodeJS.ProcessEnv, home: string, recorded: Recorded }} Place */
/** @typedef {{ label: string, dir: string, others: Map<string, string> }} Program */

/** @param {string} path */
const entry = (path) => lstatSync(path, { throwIfNoEntry: false });

/** Where a link points, or null for anything else. @param {string} path */
const linkTarget = (path) => (entry(path)?.isSymbolicLink() ? resolve(dirname(path), readlinkSync(path)) : null);

/** The skill of this clone that a link points at, whether it still exists or not. @param {string} path */
function target(path) {
  const to = linkTarget(path);
  return to !== null && dirname(to) === SOURCE ? basename(to) : null;
}

/** Whether a link is setup's to replace or remove. It may point into a clone that has since moved.
 * @param {string} path @param {Recorded} recorded */
function ours(path, recorded) {
  const to = linkTarget(path);
  if (to === null) return false;
  if (dirname(to) === SOURCE || recorded.get(path) === to) return true;
  const name = basename(to);
  return (
    !existsSync(path) && basename(dirname(to)) === "skills" && basename(path) === name && SKILL_NAMES.includes(name)
  );
}

/** The settings file's choice, checked. @param {unknown} raw @param {string} configPath */
export function skillsWanted(raw, configPath) {
  const value = /** @type {{ agentSkills?: unknown } | null | undefined} */ (raw)?.agentSkills ?? true;
  if (typeof value === "boolean") return value;
  throw errorFromKey("invalid_settings", { path: configPath, detail: msg("errors", "agent_skills_detail") }, 2);
}

/** The entries under "skills" in Pi's settings. @param {string} agentDir @returns {string[]} */
function piEntries(agentDir) {
  try {
    const { skills } = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"));
    return Array.isArray(skills) ? skills.filter((item) => typeof item === "string") : [];
  } catch {
    return []; // No settings, or none that can be read.
  }
}

/** Whether Pi's settings leave this SKILL.md out: "-" does, and "!" does unless "+" brings it back. Each names the file
 * or its folder, in full or from the base folder, and "!" also by the name of either. A pattern with wildcards is not
 * worked out here, so that copy counts, and setup says where it is.
 * @param {string} file @param {string} base @param {string[]} entries @param {string} home */
function leftOut(file, base, entries, home) {
  const paths = [file, dirname(file)].flatMap((path) => [path, relative(base, path)]);
  const names = [basename(file), basename(dirname(file))];
  /** @param {string} mark @param {string[]} known */
  const marked = (mark, known) =>
    entries.some((item) => {
      if (!item.startsWith(mark)) return false;
      const named = item.slice(1).replace(/^\.\//, "");
      return known.includes(named.startsWith("~") ? expandHome(named, home) : named);
    });
  return marked("-", paths) || (marked("!", [...paths, ...names]) && !marked("+", paths));
}

/** A skill's name as Pi takes it: from its page, or else from its folder. @param {string} file */
function skillName(file) {
  const [, head = ""] = readFileSync(file, "utf8").match(/^---\r?\n([\s\S]*?)\r?\n---/) ?? [];
  return head.match(/^name:[ \t]*["']?([^"'\s]+)["']?[ \t]*$/m)?.[1] ?? basename(dirname(file));
}

/** Skills with our names that Pi would load from elsewhere: from its own folder, the shared one, and what its settings
 * name. Pi follows links and skips hidden folders, so this does too.
 * @param {string} agentDir @param {string} home @param {Recorded} recorded */
function otherCopies(agentDir, home, recorded) {
  const entries = piEntries(agentDir);
  /** @type {Map<string, string>} */
  const found = new Map();
  /** @type {Set<string>} */
  const seen = new Set();
  /** @param {string} place @param {string} base */
  const visit = (place, base) => {
    let names;
    try {
      if (ours(place, recorded)) return;
      const real = realpathSync(place);
      if (seen.has(real) || real.startsWith(SOURCE + sep)) return;
      seen.add(real);
      if (basename(place) === "SKILL.md") {
        const name = skillName(place);
        if (SKILL_NAMES.includes(name) && !found.has(name) && !leftOut(place, base, entries, home))
          found.set(name, place);
        return;
      }
      names = readdirSync(place);
    } catch {
      return; // Not a folder, or not readable.
    }
    // Pi reads no skill inside a skill.
    if (names.includes("SKILL.md")) names = ["SKILL.md"];
    for (const name of names) if (!name.startsWith(".") && name !== "node_modules") visit(join(place, name), base);
  };
  const shared = join(home, ".agents");
  visit(join(agentDir, "skills"), agentDir);
  visit(join(shared, "skills"), shared);
  // An entry with a mark is no folder of that name, so nothing is found there.
  for (const item of entries) visit(item.startsWith("~") ? expandHome(item, home) : resolve(agentDir, item), agentDir);
  return found;
}

/** Each program's skills folder, whether the program is here or not. @param {Place} place */
function skillFolders({ env, home }) {
  const pi = expandHome(env.PI_CODING_AGENT_DIR?.trim() || join(home, ".pi/agent"), home);
  const claude = expandHome(env.CLAUDE_CONFIG_DIR?.trim() || join(home, ".claude"), home);
  return { pi, claude };
}

/** @param {Place} place @returns {Program[]} */
function programs(place) {
  const { pi, claude } = skillFolders(place);
  /** @type {Program[]} */
  const here = [];
  if (existsSync(pi))
    here.push({ label: "Pi", dir: join(pi, "skills"), others: otherCopies(pi, place.home, place.recorded) });
  if (existsSync(claude)) {
    const dir = join(claude, "skills");
    const others = SKILL_NAMES.filter(
      (name) => !ours(join(dir, name), place.recorded) && existsSync(join(dir, name, "SKILL.md")),
    );
    here.push({
      label: "Claude Code",
      dir,
      others: new Map(others.map((name) => [name, join(dir, name, "SKILL.md")])),
    });
  }
  return here;
}

/** Our links in both programs. @param {Place} place */
export const skillLinks = (place) =>
  Object.values(skillFolders(place))
    .map((program) => join(program, "skills"))
    .filter((dir) => existsSync(dir))
    .flatMap((dir) => readdirSync(dir).map((name) => join(dir, name)))
    .filter((link) => ours(link, place.recorded));

/** What the install manifest keeps about our links, in these folders and in the ones recorded before. @param {Place} place */
export const skillRecords = (place) =>
  [...new Set([...place.recorded.keys(), ...skillLinks(place)])]
    .filter((path) => ours(path, place.recorded))
    .sort()
    .map((path) => ({ path, target: /** @type {string} */ (linkTarget(path)) }));

/** The links that an install manifest records. @param {unknown} manifest @returns {Recorded} */
export function recordedLinks(manifest) {
  const links = /** @type {{ skillLinks?: unknown } | null} */ (manifest)?.skillLinks;
  return new Map(
    (Array.isArray(links) ? links : [])
      .filter((item) => typeof item?.path === "string" && typeof item.target === "string")
      .map((item) => [item.path, item.target]),
  );
}

/** Removes our links, all of them or those that `drop` picks, and returns how many. @param {Place} place @param {(name: string) => boolean} [drop] */
export function removeSkills(place, drop = () => true) {
  const links = skillLinks(place).filter((link) => drop(basename(link)));
  for (const link of links) unlinkSync(link);
  return links.length;
}

/** Links what is missing, and says what each program has. @param {Place} place @returns {string[]} */
export function installSkills(place) {
  removeSkills(place, (name) => !SKILL_NAMES.includes(name));
  for (const { dir, others } of programs(place)) {
    for (const name of SKILL_NAMES) {
      const link = join(dir, name);
      if (others.has(name)) {
        if (ours(link, place.recorded)) unlinkSync(link);
        continue;
      }
      if (ours(link, place.recorded) && target(link) !== name) unlinkSync(link);
      if (!entry(link)) {
        mkdirSync(dir, { recursive: true });
        symlinkSync(join(SOURCE, name), link);
      }
    }
  }
  return skillsReport(place).lines;
}

/** What each program has, which links are missing, and which are there beside another copy. Changes nothing. @param {Place} place */
export function skillsReport(place) {
  /** @param {string} link */
  const mine = (link) => ours(link, place.recorded);
  /** @type {string[]} */
  const lines = [];
  /** @type {string[]} */
  const missing = [];
  /** @type {string[]} */
  const extra = [];
  const here = programs(place);
  for (const { label, dir, others } of here) {
    const linked = SKILL_NAMES.filter((name) => target(join(dir, name)) === name && !others.has(name));
    if (linked.length > 0)
      lines.push(msg("notices", "skills_linked", { program: label, count: linked.length, names: linked.join(", ") }));
    for (const name of SKILL_NAMES) {
      const link = join(dir, name);
      const other = others.get(name);
      if (other && mine(link)) {
        extra.push(link);
        lines.push(msg("notices", "skills_twice", { program: label, name, path: other }));
      } else if (other) lines.push(msg("notices", "skills_other_copy", { program: label, name, path: other }));
      else if (!entry(link) || (mine(link) && target(link) !== name)) missing.push(link);
      else if (!mine(link)) lines.push(msg("notices", "skills_in_the_way", { program: label, name, path: link }));
    }
  }
  if (here.length === 0) lines.push(msg("notices", "skills_no_program"));
  return { lines, missing, extra };
}
