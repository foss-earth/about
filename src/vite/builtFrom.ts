/**
 * Generic Node/Vite build provenance, extracted from the Earth website's
 * vite/builtFrom.ts. Hosts supply their app identity and source policy; this
 * adapter has no website root, browser runtime, renderer or worker dependency.
 */
import { execFile, execFileSync } from "node:child_process";
import { checkoutVersion as sharedCheckoutVersion, commitDay, commitVersion } from "@g-ai/versioning";

export { commitDay, commitVersion };
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { Plugin } from "vite";
import { BUILT_FROM_ID, isBuiltFrom, type BuiltFrom, type BuiltFromCommit, type BuiltFromPart, type BuiltFromSource } from "../builtFrom.js";

/** What of a package.json this reads. */
export interface PackageManifest {
  name?: string;
  version?: string;
  private?: boolean;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  repository?: string | { url?: string };
  /** The commit npm records a package was packed from. */
  gitHead?: string;
  main?: string;
  module?: string;
  exports?: unknown;
  files?: string[];
}

export interface PackageLock {
  packages?: Record<string, { resolved?: string; link?: boolean } | undefined>;
}

/** The file system and git as this reads them, so tests can stand in for them. */
export interface BuildReader {
  /** A folder's package.json, or null. */
  manifest(dir: string): PackageManifest | null;
  /** A folder's package-lock.json, or null. */
  lock(dir: string): PackageLock | null;
  /** git's output run in `dir`, trimmed, or null where git fails. */
  git(dir: string, args: readonly string[]): string | null;
  /** A folder's own path, whatever link it was reached through. */
  real(dir: string): string;
  exists(file: string): boolean;
  /** When a file was last written, in ms, or null. */
  modified(file: string): number | null;
}

const readJson = <T>(file: string): T | null => {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
};

export const nodeBuildReader: BuildReader = {
  manifest: dir => readJson<PackageManifest>(path.join(dir, "package.json")),
  lock: dir => readJson<PackageLock>(path.join(dir, "package-lock.json")),
  git(dir, args) {
    try {
      return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 }).trim();
    } catch {
      return null;
    }
  },
  real(dir) {
    try {
      return realpathSync(dir);
    } catch {
      return path.resolve(dir);
    }
  },
  exists: existsSync,
  modified(file) {
    try {
      return statSync(file).mtimeMs;
    } catch {
      return null;
    }
  },
};

const COMMIT = /^[0-9a-f]{40}$/;
/** How many commits back a day's are counted: more than any day has had. */
const VERSION_LOOKBACK = 400;

/** Read the shared source version with the reader used by this adapter. */
export function checkoutVersion(dir: string, reader: BuildReader = nodeBuildReader): string | undefined {
  return sharedCheckoutVersion(dir, reader);
}
/** The most of a commit's first line that is kept: some messages are one long line. */
const SUBJECT_CHARS = 160;
const clip = (text: string): string => (text.length > SUBJECT_CHARS ? `${text.slice(0, SUBJECT_CHARS - 1).trimEnd()}…` : text);
const SHORTHAND_HOSTS: Record<string, string> = { github: "github.com", gitlab: "gitlab.com", bitbucket: "bitbucket.org" };

/**
 * The web page of a repository a remote or a package.json names:
 * "git+https://github.com/BabylonJS/Babylon.js.git", "git@github.com:o/r.git"
 * and "github:o/r" are all "https://github.com/o/r". Never with the name and
 * password an address may carry; undefined for anything not on the web.
 */
export function webRepository(value: string | { url?: string } | null | undefined): string | undefined {
  let url = (typeof value === "string" ? value : value?.url)?.trim();
  if (!url) return undefined;
  const shorthand = /^(?:(github|gitlab|bitbucket):)?([\w.-]+\/[\w.-]+)$/.exec(url);
  if (shorthand) return `https://${SHORTHAND_HOSTS[shorthand[1] ?? "github"]}/${shorthand[2].replace(/\.git$/, "")}`;
  const scp = /^[\w.-]+@([\w.-]+):(?!\/)(.+)$/.exec(url);
  if (scp) url = `https://${scp[1]}/${scp[2]}`;
  url = url.replace(/^git\+/, "").replace(/^(?:git|ssh):\/\//, "https://").replace(/^http:\/\//, "https://");
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return undefined;
    const pathname = parsed.pathname.replace(/\.git$/, "").replace(/\/+$/, "");
    return pathname ? `https://${parsed.host}${pathname}` : undefined;
  } catch {
    return undefined;
  }
}

/** A package's entry, relative to its folder: what an import of it loads. */
function entryOf(manifest: PackageManifest): string | null {
  const pick = (value: unknown): string | null => {
    if (typeof value === "string") return value;
    if (!value || typeof value !== "object") return null;
    const conditions = value as Record<string, unknown>;
    for (const key of [".", "import", "module", "browser", "default"]) {
      const found = key in conditions ? pick(conditions[key]) : null;
      if (found) return found;
    }
    return null;
  };
  return pick(manifest.exports) ?? manifest.module ?? manifest.main ?? null;
}

/** A package as the build reader found it; local paths never enter page metadata. */
export interface BuildPartInput {
  name: string;
  dir: string;
  manifest: PackageManifest;
  from: BuiltFromSource;
}

export interface BuiltFromOptions {
  /** How many of each checkout's latest commits About lists. Default 5; finite values are floored and bounded below by 1. */
  history?: number;
  /**
   * Exact facts the host knows but a manifest/Git reader cannot supply, such
   * as the release pin of a packed build. Returned fields replace read facts.
   * About's canonical metadata validation rejects an invalid artifact pin.
   */
  describe?: (part: BuildPartInput) => Partial<Pick<BuiltFromPart, "repository" | "commit" | "dirty" | "built" | "artifact">> | undefined;
  /**
   * The host's source paths for dirty-state inspection of an app or checkout.
   * Undefined uses all app files, or the checkout's existing manifest.files.
   * An empty list checks the whole checkout. These paths are passed after
   * Git's -- separator; the host is responsible for the chosen ownership scope.
   * An explicit appSource dirty suffix takes precedence for the app.
   */
  sourceFiles?: (part: BuildPartInput) => readonly string[] | undefined;
  /** All filesystem/Git facts, used by both bundle ownership and tree reading. */
  reader?: BuildReader;
  /** Explicit build time; otherwise __BUILD_TIME__, then now(). Dev pages always use "". */
  built?: string;
  /** Explicit app source stamp; otherwise __SOURCE_VERSION__. Null requests Git's dirty inspection. */
  appSource?: string | null;
  /** Used only when a build has neither an explicit time nor a __BUILD_TIME__ string. */
  now?: () => string;
}

/** A JSON string in Vite's define map, or null for an absent/non-string value. */
export function definedString(define: Record<string, unknown> | undefined, name: string): string | null {
  try {
    const value: unknown = typeof define?.[name] === "string" ? JSON.parse(define[name]) : null;
    return typeof value === "string" && value ? value : null;
  } catch {
    return null;
  }
}

/** Resolve the host's build stamp without importing its worker/cache implementation. */
export function buildStamp(define: Record<string, unknown> | undefined, now: () => string = () => new Date().toISOString()): string {
  return definedString(define, "__BUILD_TIME__") ?? now();
}

export interface DescribeBuildInput extends BuiltFromOptions {
  /** The app's folder, where its package.json is. */
  root: string;
  /** When the app was built, as an ISO time; "" for a dev server. */
  built: string;
  /** The folders of the packages whose files the bundle holds; null for a dev server, which has no bundle. */
  bundled: ReadonlySet<string> | null;
  /** The app's commit as its config defined it (`__SOURCE_VERSION__`), whose "-dirty" says whether the build had changes. */
  appSource?: string | null;
  /** Packages the app's config resolves from the app wherever they are imported (`resolve.dedupe`): one copy serves all. */
  dedupe?: readonly string[];
}

/** Each folder read once. */
function cached(reader: BuildReader): BuildReader {
  const manifests = new Map<string, PackageManifest | null>();
  const locks = new Map<string, PackageLock | null>();
  const reals = new Map<string, string>();
  const remember = <T>(map: Map<string, T>, key: string, read: () => T): T => {
    if (!map.has(key)) map.set(key, read());
    return map.get(key) as T;
  };
  return {
    ...reader,
    manifest: dir => remember(manifests, dir, () => reader.manifest(dir)),
    lock: dir => remember(locks, dir, () => reader.lock(dir)),
    real: dir => remember(reals, dir, () => reader.real(dir)),
  };
}

/** What the app at `root` is built from, as its pages carry it. */
export function describeBuild(input: DescribeBuildInput): BuiltFrom {
  const reader = cached(input.reader ?? nodeBuildReader);
  if (input.history !== undefined && !Number.isFinite(input.history)) throw new RangeError("Build history length must be finite");
  const historyLength = Math.max(1, Math.floor(input.history ?? 5));
  const rootDir = reader.real(input.root);
  const appManifest = reader.manifest(rootDir) ?? {};
  const bundled = input.bundled === null ? null : new Set([...input.bundled].map(dir => reader.real(dir)));
  const bundledByName = new Map<string, string[]>();
  for (const dir of bundled ?? []) {
    const name = reader.manifest(dir)?.name;
    if (name) bundledByName.set(name, [...(bundledByName.get(name) ?? []), dir]);
  }

  /** The folder `name` is installed in for a package in `from`, as Node finds it. */
  const resolvePackage = (name: string, from: string): string | null => {
    for (let dir = from; ; dir = path.dirname(dir)) {
      const candidate = path.join(dir, "node_modules", name);
      if (reader.exists(path.join(candidate, "package.json"))) return reader.real(candidate);
      if (path.dirname(dir) === dir) return null;
    }
  };
  const shared = new Set(input.dedupe ?? []);
  /**
   * The copy of `name` that the build holds for a package in `from`: its own,
   * the app's where the app's config or the package (as a peer) says one copy
   * serves all, or none.
   */
  const locate = (name: string, from: string, peer: boolean): string | null => {
    const found = (peer || shared.has(name) ? resolvePackage(name, rootDir) : null) ?? resolvePackage(name, from);
    if (!bundled) return found;
    if (found && bundled.has(found)) return found;
    return bundledByName.get(name)?.[0] ?? null;
  };

  const isCheckout = (dir: string): boolean => {
    // An installed copy is never a checkout of its own; a linked one is outside node_modules.
    if (dir.split(path.sep).includes("node_modules")) return false;
    const top = reader.git(dir, ["rev-parse", "--show-toplevel"]);
    return top !== null && reader.real(top) === dir;
  };
  /** How the nearest lockfile above `dir` says the package was installed. */
  const lockedSource = (dir: string): BuiltFromSource | null => {
    for (let lockDir = path.dirname(dir); ; lockDir = path.dirname(lockDir)) {
      const entry = reader.lock(lockDir)?.packages?.[path.relative(lockDir, dir).split(path.sep).join("/")];
      if (entry) return entry.resolved && /^https?:/.test(entry.resolved) ? "registry" : "file";
      if (path.dirname(lockDir) === lockDir) return null;
    }
  };
  const sourceOf = (dir: string): BuiltFromSource => (isCheckout(dir) ? "checkout" : lockedSource(dir) ?? "registry");

  const dirtyOf = (dir: string, manifest: PackageManifest, from: BuiltFromSource): boolean => {
    if (from === "app" && input.appSource) return input.appSource.endsWith("-dirty");
    // What the package publishes is what an app is built from; without a list, all of it.
    const paths = input.sourceFiles?.({ name: manifest.name ?? path.basename(dir), dir, manifest, from })
      ?? (from === "app" ? [] : (manifest.files ?? []).filter(file => reader.exists(path.join(dir, file))));
    return Boolean(reader.git(dir, ["status", "--porcelain", "--", ...(paths.length ? paths : ["."])]));
  };

  /** A checkout's latest commits, and its version, which counts the built commit among its day's. */
  const historyOf = (dir: string): { history: BuiltFromCommit[]; version: string | undefined } => {
    const commits = (reader.git(dir, ["log", `-n${Math.max(VERSION_LOOKBACK, historyLength)}`, "--format=%H%x1f%cI%x1f%s"]) ?? "")
      .split("\n")
      .map(line => line.split("\x1f"))
      .filter(([hash, at]) => COMMIT.test(hash ?? "") && Boolean(at));
    return {
      history: commits.slice(0, historyLength).map(([hash, at, ...subject]) => ({ hash, at, subject: clip(subject.join("\x1f")) })),
      version: commitVersion(commits.map(([, at]) => commitDay(at ?? ""))),
    };
  };

  /** When a checkout's entry was built, where the entry is built rather than committed, as a dist/ is. */
  const builtAt = (dir: string, manifest: PackageManifest): string | undefined => {
    const entry = entryOf(manifest);
    if (!entry) return undefined;
    const file = path.join(dir, entry);
    if (!reader.exists(file) || reader.git(dir, ["ls-files", "--error-unmatch", "--", entry]) !== null) return undefined;
    const at = reader.modified(file);
    return at === null || !Number.isFinite(at) ? undefined : new Date(at).toISOString();
  };

  const describePart = (dir: string, manifest: PackageManifest, from: BuiltFromSource): BuiltFromPart => {
    const name = manifest.name ?? path.basename(dir);
    const part: BuiltFromPart = { name, from };
    // An app's own package.json gives no version, only npm's placeholder.
    if (manifest.version && !(from === "app" && manifest.private && manifest.version === "0.0.0")) part.version = manifest.version;
    const commit = from === "app" || from === "checkout" ? reader.git(dir, ["rev-parse", "HEAD"]) : null;
    if (commit && COMMIT.test(commit)) {
      part.commit = commit;
      const repository = webRepository(reader.git(dir, ["remote", "get-url", "origin"])) ?? webRepository(manifest.repository);
      if (repository) part.repository = repository;
      if (dirtyOf(dir, manifest, from)) part.dirty = true;
      // Read from what this checkout last heard of its remotes: nothing is asked of the network.
      if (repository && !reader.git(dir, ["branch", "-r", "--contains", commit])) part.unpushed = true;
      const built = from === "checkout" ? builtAt(dir, manifest) : undefined;
      if (built) part.built = built;
      const { history, version } = historyOf(dir);
      if (history.length) part.history = history;
      // A checkout's version is its commit's, whatever its package.json says.
      if (version) part.version = version;
    } else {
      const repository = webRepository(manifest.repository);
      if (repository) part.repository = repository;
      if (manifest.gitHead && COMMIT.test(manifest.gitHead)) part.commit = manifest.gitHead;
    }
    const told = input.describe?.({ name, dir, manifest, from });
    for (const [key, value] of Object.entries(told ?? {})) {
      if (value !== undefined) (part as unknown as Record<string, unknown>)[key] = value;
    }
    return part;
  };

  // Checkouts first, then packages, each by name: the parts a person works on come before those installed.
  const ORDER: Record<BuiltFromSource, number> = { app: 0, checkout: 1, file: 2, registry: 3 };
  const sortParts = (parts: BuiltFromPart[]): BuiltFromPart[] => parts.sort((a, b) => ORDER[a.from] - ORDER[b.from] || a.name.localeCompare(b.name));

  const listed = new Map<string, BuiltFromPart>();
  /** The names listed in full so far: a second folder of one is a second copy in the build. */
  const names = new Set<string>();
  const list = (dir: string, part: BuiltFromPart): BuiltFromPart => {
    if (names.has(part.name)) part.anotherCopy = true;
    names.add(part.name);
    listed.set(dir, part);
    return part;
  };
  const app = list(rootDir, describePart(rootDir, appManifest, "app"));
  /** Lists what each package brings in, nearest the app first, so a package shared by several is listed in full where it is nearest. */
  const expand = (queue: { dir: string; manifest: PackageManifest; part: BuiltFromPart }[]): void => {
    while (queue.length) {
      const { dir, manifest, part } = queue.shift()!;
      const peers = new Set(Object.keys(manifest.peerDependencies ?? {}));
      const declared = [...new Set([
        ...Object.keys(manifest.dependencies ?? {}),
        ...peers,
        ...Object.keys(manifest.optionalDependencies ?? {}),
      ])];
      const parts: BuiltFromPart[] = [...(part.parts ?? [])];
      for (const name of declared) {
        const found = locate(name, dir, peers.has(name) && !manifest.dependencies?.[name]);
        if (!found || found === dir) continue;
        const known = listed.get(found);
        if (known) {
          parts.push({ name: known.name, ...(known.version ? { version: known.version } : {}), from: known.from, listedAbove: true });
          continue;
        }
        const childManifest = reader.manifest(found);
        if (!childManifest) continue;
        const child = list(found, describePart(found, childManifest, sourceOf(found)));
        parts.push(child);
        // Without a bundle, only a checkout's own declarations are followed: an installed package declares more than any app takes.
        if (bundled || child.from === "checkout") queue.push({ dir: found, manifest: childManifest, part: child });
      }
      if (parts.length) part.parts = sortParts(parts);
    }
  };
  expand([{ dir: rootDir, manifest: appManifest, part: app }]);
  // Whatever else the bundle holds, that nothing declares, is the app's.
  const undeclared = [...bundled ?? []].filter(dir => !listed.has(dir)).sort();
  if (undeclared.length) {
    const queue = undeclared.flatMap(dir => {
      const manifest = reader.manifest(dir);
      if (!manifest) return [];
      return [{ dir, manifest, part: list(dir, describePart(dir, manifest, sourceOf(dir))) }];
    });
    app.parts = sortParts([...(app.parts ?? []), ...queue.map(entry => entry.part)]);
    expand(queue);
  }
  const result = { built: input.built, ...(bundled ? {} : { dev: true }), app };
  if (!isBuiltFrom(result)) throw new TypeError("Build provenance does not satisfy About metadata contracts");
  return result;
}

/** The folders of the packages whose files the bundle holds: each module's and each asset's nearest package.json with a name. */
export function bundledPackages(bundle: Record<string, unknown>, root: string, reader: BuildReader = nodeBuildReader): Set<string> {
  const read = cached(reader);
  const owners = new Map<string, string | null>();
  const ownerOf = (dir: string): string | null => {
    if (owners.has(dir)) return owners.get(dir)!;
    const parent = path.dirname(dir);
    const owner = read.manifest(dir)?.name ? read.real(dir) : parent === dir ? null : ownerOf(parent);
    owners.set(dir, owner);
    return owner;
  };
  const packages = new Set<string>();
  for (const output of Object.values(bundle) as { type?: string; moduleIds?: string[]; modules?: Record<string, unknown>; originalFileNames?: string[] }[]) {
    const files = output.type === "chunk" ? output.moduleIds ?? Object.keys(output.modules ?? {}) : output.originalFileNames ?? [];
    for (const id of files) {
      // Virtual modules name no file.
      if (id.startsWith("\0") || (/^[a-z][\w+.-]*:/i.test(id) && !/^[a-z]:[\\/]/i.test(id))) continue;
      const file = path.resolve(root, id.split("?")[0]);
      const owner = ownerOf(path.dirname(file));
      if (owner) packages.add(owner);
    }
  }
  return packages;
}

/** JSON that can sit in a `<script>`: no "</script>" can end it early. */
const scriptJson = (value: unknown): string => JSON.stringify(value).replace(/</g, "\\u003c");

const DEV_BUILT_FROM_SUFFIX = "__foss-earth/built-from.json";
const DEV_CACHE_TTL_MS = 30_000;
const GIT_CONCURRENCY = 8;

function gitCacheKey(dir: string, args: readonly string[]): string {
  return `${dir}\0${args.join("\0")}`;
}

function execGitAsync(dir: string, args: readonly string[]): Promise<string | null> {
  return new Promise(resolve => {
    execFile("git", [...args], { cwd: dir, encoding: "utf8", timeout: 10_000 }, (error, stdout) => {
      resolve(error ? null : stdout.trim());
    });
  });
}

async function runPool<T>(items: readonly T[], concurrency: number, task: (item: T) => Promise<void>): Promise<void> {
  let index = 0;
  const worker = async (): Promise<void> => {
    while (index < items.length) {
      const next = items[index++];
      if (next !== undefined) await task(next);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
}

/**
 * Non-blocking dev provenance: pre-warms every Git query asynchronously in
 * parallel so the dev server's event loop stays responsive while scanning
 * linked workspace checkouts, then builds the exact same BuiltFrom tree.
 */
async function describeBuildAsync(input: DescribeBuildInput): Promise<BuiltFrom> {
  if (input.reader) {
    // Respect custom test/synthetic readers without spawning real git processes.
    await Promise.resolve();
    return describeBuild(input);
  }
  const reader = cached(nodeBuildReader);
  if (input.history !== undefined && !Number.isFinite(input.history)) throw new RangeError("Build history length must be finite");
  const historyLength = Math.max(1, Math.floor(input.history ?? 5));
  const rootDir = reader.real(input.root);
  const appManifest = reader.manifest(rootDir) ?? {};
  const shared = new Set(input.dedupe ?? []);
  const gitCache = new Map<string, string | null>();
  const gitAsync = async (dir: string, args: readonly string[]): Promise<string | null> => {
    const key = gitCacheKey(dir, args);
    if (gitCache.has(key)) return gitCache.get(key) ?? null;
    const out = await execGitAsync(dir, args);
    gitCache.set(key, out);
    return out;
  };
  const resolvePackage = (name: string, from: string): string | null => {
    for (let dir = from; ; dir = path.dirname(dir)) {
      const candidate = path.join(dir, "node_modules", name);
      if (reader.exists(path.join(candidate, "package.json"))) return reader.real(candidate);
      if (path.dirname(dir) === dir) return null;
    }
  };
  const locate = (name: string, from: string, peer: boolean): string | null =>
    (peer || shared.has(name) ? resolvePackage(name, rootDir) : null) ?? resolvePackage(name, from);

  const visited = new Set<string>([rootDir]);
  const checkouts: { dir: string; manifest: PackageManifest; from: "app" | "checkout" }[] = [
    { dir: rootDir, manifest: appManifest, from: "app" },
  ];
  let frontier: { dir: string; manifest: PackageManifest }[] = [{ dir: rootDir, manifest: appManifest }];
  while (frontier.length) {
    const candidates: { dir: string; manifest: PackageManifest }[] = [];
    for (const { dir, manifest } of frontier) {
      const peers = new Set(Object.keys(manifest.peerDependencies ?? {}));
      const declared = [...new Set([
        ...Object.keys(manifest.dependencies ?? {}),
        ...peers,
        ...Object.keys(manifest.optionalDependencies ?? {}),
      ])];
      for (const name of declared) {
        const found = locate(name, dir, peers.has(name) && !manifest.dependencies?.[name]);
        if (!found || visited.has(found)) continue;
        visited.add(found);
        if (found.split(path.sep).includes("node_modules")) continue;
        const childManifest = reader.manifest(found);
        if (childManifest) candidates.push({ dir: found, manifest: childManifest });
      }
    }
    const nextFrontier: { dir: string; manifest: PackageManifest }[] = [];
    await runPool(candidates, GIT_CONCURRENCY, async candidate => {
      const top = await gitAsync(candidate.dir, ["rev-parse", "--show-toplevel"]);
      if (top !== null && reader.real(top) === candidate.dir) {
        checkouts.push({ dir: candidate.dir, manifest: candidate.manifest, from: "checkout" });
        nextFrontier.push(candidate);
      }
    });
    frontier = nextFrontier;
  }

  await runPool(checkouts, GIT_CONCURRENCY, async ({ dir, manifest, from }) => {
    const commit = await gitAsync(dir, ["rev-parse", "HEAD"]);
    if (!commit || !COMMIT.test(commit)) return;
    const tasks: Promise<unknown>[] = [
      gitAsync(dir, ["log", `-n${Math.max(VERSION_LOOKBACK, historyLength)}`, "--format=%H%x1f%cI%x1f%s"]),
      gitAsync(dir, ["remote", "get-url", "origin"]).then(async remote => {
        const repository = webRepository(remote) ?? webRepository(manifest.repository);
        if (repository) await gitAsync(dir, ["branch", "-r", "--contains", commit]);
      }),
    ];
    if (!(from === "app" && input.appSource)) {
      const paths = input.sourceFiles?.({ name: manifest.name ?? path.basename(dir), dir, manifest, from })
        ?? (from === "app" ? [] : (manifest.files ?? []).filter(file => reader.exists(path.join(dir, file))));
      tasks.push(gitAsync(dir, ["status", "--porcelain", "--", ...(paths.length ? paths : ["."])]));
    }
    if (from === "checkout") {
      const entry = entryOf(manifest);
      if (entry && reader.exists(path.join(dir, entry))) {
        tasks.push(gitAsync(dir, ["ls-files", "--error-unmatch", "--", entry]));
      }
    }
    await Promise.all(tasks);
  });

  const preloadedReader: BuildReader = {
    ...reader,
    git(dir, args) {
      const key = gitCacheKey(dir, args);
      return gitCache.has(key) ? (gitCache.get(key) ?? null) : nodeBuildReader.git(dir, args);
    },
  };
  return describeBuild({ ...input, reader: preloadedReader });
}

/** Fast, zero-git placeholder embedded while the dev server finishes scanning checkouts in the background. */
function minimalDevBuiltFrom(root: string, reader: BuildReader = nodeBuildReader): BuiltFrom {
  const rootDir = reader.real(root);
  const manifest = reader.manifest(rootDir) ?? {};
  const part: BuiltFromPart = { name: manifest.name ?? path.basename(rootDir), from: "app" };
  if (manifest.version && !(manifest.private && manifest.version === "0.0.0")) part.version = manifest.version;
  return { built: "", dev: true, app: part };
}

function normalizedBasePath(base: string): string {
  if (!base.startsWith("/")) return "/";
  return base.endsWith("/") ? base : `${base}/`;
}

export function builtFrom(options: BuiltFromOptions = {}): Plugin {
  let root = process.cwd();
  let base = "/";
  let built = "";
  let appSource: string | null = null;
  let dedupe: readonly string[] = [];
  /** One description per build, however many pages it has. */
  const described = new WeakMap<object, string>();
  let devJson: string | null = null;
  let devJsonAt = 0;
  let devPending: Promise<string> | null = null;
  let devWarmTimer: ReturnType<typeof setTimeout> | null = null;
  let serverClosed = false;

  const computeDevJson = (): Promise<string> => {
    if (devPending) return devPending;
    devPending = describeBuildAsync({ ...options, root, built: "", appSource, dedupe, bundled: null })
      .then(result => {
        const serialized = scriptJson(result);
        devJson = serialized;
        devJsonAt = Date.now();
        return serialized;
      })
      .finally(() => {
        devPending = null;
      });
    return devPending;
  };

  return {
    name: "foss-earth-built-from",
    config(config, env) {
      built = env.command === "build" ? options.built ?? buildStamp(config.define, options.now) : "";
      appSource = options.appSource === undefined ? definedString(config.define, "__SOURCE_VERSION__") : options.appSource;
    },
    configResolved(config) {
      root = config.root;
      base = normalizedBasePath(config.base ?? "/");
      dedupe = config.resolve.dedupe ?? [];
    },
    configureServer(server) {
      serverClosed = false;
      const endpoint = `${base}${DEV_BUILT_FROM_SUFFIX}`;
      const rootEndpoint = `/${DEV_BUILT_FROM_SUFFIX}`;
      server.middlewares.use((req, res, next) => {
        if (req.method !== "GET" && req.method !== "HEAD") return next();
        const pathname = (req.url ?? "/").split("?", 1)[0];
        if (pathname !== endpoint && pathname !== rootEndpoint) return next();
        const ready = devJson !== null && Date.now() - devJsonAt < DEV_CACHE_TTL_MS
          ? Promise.resolve(devJson)
          : computeDevJson();
        void ready.then(
          json => {
            if (res.writableEnded) return;
            res.statusCode = 200;
            res.setHeader("content-type", "application/json; charset=utf-8");
            res.setHeader("cache-control", "no-store");
            res.end(req.method === "HEAD" ? undefined : json);
          },
          () => {
            if (res.writableEnded) return;
            res.statusCode = 503;
            res.setHeader("cache-control", "no-store");
            res.end();
          },
        );
      });

      const scheduleWarmup = (): void => {
        if (serverClosed || devJson !== null || devPending) return;
        devWarmTimer = setTimeout(() => {
          devWarmTimer = null;
          if (!serverClosed) void computeDevJson().catch(() => {});
        }, 25);
        devWarmTimer.unref?.();
      };
      if (server.httpServer) {
        if (server.httpServer.listening) scheduleWarmup();
        else server.httpServer.once("listening", scheduleWarmup);
        server.httpServer.once("close", () => {
          serverClosed = true;
          if (devWarmTimer) {
            clearTimeout(devWarmTimer);
            devWarmTimer = null;
          }
        });
      }
    },
    // A normal hook: in a build it runs once the bundle is written, which is what it lists.
    transformIndexHtml(_html, ctx) {
      const bundle = ctx.bundle;
      if (ctx.server && !bundle) {
        // In a live dev server, never stall HTML TTFB on synchronous git scans:
        // serve cached provenance immediately when warm, or embed a minimal
        // placeholder and hydrate it from the background scan once ready.
        if (devJson !== null) {
          if (Date.now() - devJsonAt >= DEV_CACHE_TTL_MS && !devPending && !serverClosed) {
            void computeDevJson().catch(() => {});
          }
          return [{ tag: "script", attrs: { type: "application/json", id: BUILT_FROM_ID }, children: devJson, injectTo: "body" }];
        }
        if (!serverClosed) void computeDevJson().catch(() => {});
        const placeholder = scriptJson(minimalDevBuiltFrom(root, options.reader));
        const endpoint = `${base}${DEV_BUILT_FROM_SUFFIX}`;
        const hydrate = `(()=>{const e=document.getElementById(${JSON.stringify(BUILT_FROM_ID)});if(!e)return;fetch(${JSON.stringify(endpoint)},{cache:"no-store"}).then(r=>r.ok?r.text():"").then(t=>{if(t)e.textContent=t;}).catch(()=>{});})();`;
        return [
          { tag: "script", attrs: { type: "application/json", id: BUILT_FROM_ID }, children: placeholder, injectTo: "body" },
          { tag: "script", children: hydrate, injectTo: "body" },
        ];
      }
      let json = bundle ? described.get(bundle) : undefined;
      if (json === undefined) {
        json = scriptJson(describeBuild({ ...options, root, built, appSource, dedupe, bundled: bundle ? bundledPackages(bundle, root, options.reader) : null }));
        if (bundle) described.set(bundle, json);
      }
      // At the end of the body: its tens of KB come after what the page paints first (docs/proposals/startup-loading.md),
      // and the app's modules, which run once the page is parsed, still read it at once.
      return [{ tag: "script", attrs: { type: "application/json", id: BUILT_FROM_ID }, children: json, injectTo: "body" }];
    },
  };
}
