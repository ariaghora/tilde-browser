#!/usr/bin/env bash
# Tilde — strict incremental SemVer release tag & push script.
#
# Validates git hygiene and strict SemVer 2.0.0 monotonicity against local and
# remote v* tags, syncs all 4 workspace package.json manifests, commits when
# versions change, creates an annotated v<semver> tag, and atomically pushes
# the branch and tag to trigger .github/workflows/release-mac.yml.
#
# Kept intentionally separate from apps/desktop/scripts/release-mac.sh (the
# artifact build / EVS VMP / Apple codesign / notarization / DRM pipeline).
set -euo pipefail

REMOTE="origin"
PRE_ID=""
USE_CURRENT=0
DRY_RUN=0
NO_PUSH=0
NO_FETCH=0
ASSUME_YES=0
TAG_MESSAGE=""
TARGET_ARG=""
END_OF_OPTS=0

MANIFEST_PATHS=(
  "package.json"
  "apps/desktop/package.json"
  "packages/tiling-core/package.json"
  "packages/ui/package.json"
)

usage() {
  cat <<'EOF'
Tilde — strict incremental SemVer release tag & push script.

Usage:
  bash scripts/release-tag.sh <patch|minor|major|prerelease|X.Y.Z|vX.Y.Z> [options]
  bash scripts/release-tag.sh --current [options]
  pnpm release:tag -- <target|--current> [options]

Targets (exactly one required):
  patch | minor | major       Compute next strict SemVer from max(package.json, latest v* tag)
  prerelease                  Increment prerelease label (or start next patch prerelease)
  X.Y.Z | vX.Y.Z              Explicit strict SemVer 2.0.0 target (must be strictly > latest tag)
  --current                   Tag the current workspace version without a bump commit
                              (only when no v* tag exists for it and no higher v* tag exists)

Options:
  --pre <id>                  Attach/switch prerelease identifier for patch/minor/major/prerelease
                              (e.g. "patch --pre beta" -> 0.1.1-beta.1;
                               "prerelease --pre rc" on 0.1.1-beta.2 -> 0.1.1-rc.1)
  --remote <name>             Git remote to check and push to (default: origin)
  --dry-run                   Run all validations and print planned transition, files, commit,
                              tag, and push command without modifying repo or remote
  --no-push                   Create version bump commit and local annotated tag without pushing
  --no-fetch                  Skip querying remote tags and remote branch status
  -y, --yes                   Skip interactive confirmation prompt (automatic with --dry-run)
  --message <text>            Custom annotation message for the git tag (default: Release v<version>)
  -h, --help                  Show this help message

Examples:
  pnpm release:tag -- --dry-run patch
  pnpm release:tag -- --current
  pnpm release:tag -- patch
  pnpm release:tag -- minor
  pnpm release:tag -- 0.2.0
  pnpm release:tag -- patch --pre beta
  pnpm release:tag -- prerelease
  pnpm release:tag -- prerelease --pre rc
EOF
}

die_usage() {
  printf 'error: %s\n' "$1" >&2
  exit 2
}

die_err() {
  printf 'error: %s\n' "$1" >&2
  exit 1
}

require_value() {
  local flag="$1"
  local count="$2"
  local value="${3:-}"
  if [[ "${count}" -lt 2 || -z "${value}" ]]; then
    die_usage "${flag} requires a value"
  fi
}

require_flag_value() {
  local flag="$1"
  local count="$2"
  local value="${3:-}"
  if [[ "${count}" -lt 2 || -z "${value}" || "${value}" == -* ]]; then
    die_usage "${flag} requires a value"
  fi
}

while [[ $# -gt 0 ]]; do
  if [[ "${END_OF_OPTS}" -eq 1 ]]; then
    if [[ -n "${TARGET_ARG}" ]]; then
      die_usage "unexpected extra positional argument: $1"
    fi
    TARGET_ARG="$1"
    shift
    continue
  fi

  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --current)
      USE_CURRENT=1
      shift
      ;;
    --pre)
      require_flag_value "$1" "$#" "${2:-}"
      PRE_ID="$2"
      shift 2
      ;;
    --remote)
      require_flag_value "$1" "$#" "${2:-}"
      REMOTE="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --no-push)
      NO_PUSH=1
      shift
      ;;
    --no-fetch)
      NO_FETCH=1
      shift
      ;;
    -y|--yes)
      ASSUME_YES=1
      shift
      ;;
    --message)
      require_value "$1" "$#" "${2:-}"
      TAG_MESSAGE="$2"
      shift 2
      ;;
    --)
      END_OF_OPTS=1
      shift
      ;;
    -*)
      die_usage "unknown option: $1 (run with --help for usage)"
      ;;
    *)
      if [[ -n "${TARGET_ARG}" ]]; then
        die_usage "unexpected extra positional argument: $1"
      fi
      TARGET_ARG="$1"
      shift
      ;;
  esac
done

if [[ "${USE_CURRENT}" -eq 1 && -n "${TARGET_ARG}" ]]; then
  die_usage "--current cannot be combined with positional target '${TARGET_ARG}'"
fi

if [[ "${USE_CURRENT}" -eq 0 && -z "${TARGET_ARG}" ]]; then
  printf 'error: missing target version or bump kind (<patch|minor|major|prerelease|X.Y.Z|vX.Y.Z> or --current)\n\n' >&2
  usage >&2
  exit 2
fi

if [[ "${USE_CURRENT}" -eq 1 && -n "${PRE_ID}" ]]; then
  die_usage "--pre cannot be combined with --current"
fi

if [[ -n "${PRE_ID}" ]]; then
  case "${TARGET_ARG}" in
    patch|minor|major|prerelease)
      ;;
    *)
      die_usage "--pre can only be used with patch, minor, major, or prerelease (got '${TARGET_ARG}')"
      ;;
  esac
fi

if ! command -v git >/dev/null 2>&1; then
  die_err "git is required but was not found on PATH"
fi

if ! command -v node >/dev/null 2>&1; then
  die_err "node is required but was not found on PATH"
fi

# ---------------------------------------------------------------------------
# 1. Git repository & hygiene checks
# ---------------------------------------------------------------------------
if ! REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null)"; then
  die_err "must be run inside a git repository"
fi

if ! git -C "${REPO_ROOT}" rev-parse --verify HEAD >/dev/null 2>&1; then
  die_err "repository has no commits yet (unborn HEAD)"
fi

BRANCH="$(git -C "${REPO_ROOT}" symbolic-ref --quiet --short HEAD || true)"
if [[ -z "${BRANCH}" ]]; then
  die_err "detached HEAD is not allowed for releases; check out a named branch first"
fi

PORCELAIN="$(git -C "${REPO_ROOT}" status --porcelain)"
if [[ -n "${PORCELAIN}" ]]; then
  printf 'error: working tree or index is dirty; commit or stash changes before tagging a release:\n%s\n' "${PORCELAIN}" >&2
  exit 1
fi

NEED_REMOTE=0
if [[ "${NO_FETCH}" -eq 0 || "${NO_PUSH}" -eq 0 ]]; then
  NEED_REMOTE=1
fi

REMOTE_URL=""
if [[ "${NEED_REMOTE}" -eq 1 ]]; then
  if ! REMOTE_URL="$(git -C "${REPO_ROOT}" remote get-url "${REMOTE}" 2>/dev/null)"; then
    die_err "git remote '${REMOTE}' does not exist (pass --remote <name> or --no-fetch --no-push)"
  fi
fi

# ---------------------------------------------------------------------------
# 2. Discover local & remote tags + verify branch is not behind remote
# ---------------------------------------------------------------------------
LOCAL_TAGS="$(git -C "${REPO_ROOT}" tag -l 'v*')"
REMOTE_TAGS=""

if [[ "${NO_FETCH}" -eq 0 ]]; then
  if ! REMOTE_TAGS_RAW="$(git -C "${REPO_ROOT}" ls-remote --tags "${REMOTE}" 'refs/tags/v*' 2>&1)"; then
    die_err "failed to query tags from remote '${REMOTE}': ${REMOTE_TAGS_RAW}"
  fi
  if [[ -n "${REMOTE_TAGS_RAW}" ]]; then
    while IFS= read -r line; do
      [[ -z "${line}" ]] && continue
      ref="${line##*$'\t'}"
      # Ignore peeled annotated-tag suffixes
      case "${ref}" in
        *'^{}')
          continue
          ;;
        refs/tags/*)
          tag_name="${ref#refs/tags/}"
          if [[ -z "${REMOTE_TAGS}" ]]; then
            REMOTE_TAGS="${tag_name}"
          else
            REMOTE_TAGS="${REMOTE_TAGS}"$'\n'"${tag_name}"
          fi
          ;;
      esac
    done <<< "${REMOTE_TAGS_RAW}"
  fi

  if ! REMOTE_HEAD_RAW="$(git -C "${REPO_ROOT}" ls-remote --heads "${REMOTE}" "refs/heads/${BRANCH}" 2>&1)"; then
    die_err "failed to query branch '${BRANCH}' from remote '${REMOTE}': ${REMOTE_HEAD_RAW}"
  fi
  if [[ -n "${REMOTE_HEAD_RAW}" ]]; then
    REMOTE_HEAD_SHA="${REMOTE_HEAD_RAW%%$'\t'*}"
    if [[ -n "${REMOTE_HEAD_SHA}" ]]; then
      if ! git -C "${REPO_ROOT}" cat-file -e "${REMOTE_HEAD_SHA}^{commit}" 2>/dev/null; then
        die_err "local branch '${BRANCH}' is missing commits from '${REMOTE}/${BRANCH}' (${REMOTE_HEAD_SHA}); fetch and pull/rebase before releasing"
      fi
      if ! git -C "${REPO_ROOT}" merge-base --is-ancestor "${REMOTE_HEAD_SHA}" HEAD 2>/dev/null; then
        die_err "local branch '${BRANCH}' is behind or has diverged from '${REMOTE}/${BRANCH}'; pull/rebase before releasing"
      fi
    fi
  fi
fi

# ---------------------------------------------------------------------------
# 3. Verify manifests & resolve strict SemVer 2.0.0 transition via Node
# ---------------------------------------------------------------------------
for rel_manifest in "${MANIFEST_PATHS[@]}"; do
  if [[ ! -f "${REPO_ROOT}/${rel_manifest}" ]]; then
    die_err "required workspace manifest not found: ${rel_manifest}"
  fi
done

PLAN_JSON=""
PLAN_STATUS=0
PLAN_JSON="$(
  REPO_ROOT="${REPO_ROOT}" \
  TARGET_ARG="${TARGET_ARG}" \
  USE_CURRENT="${USE_CURRENT}" \
  PRE_ID="${PRE_ID}" \
  LOCAL_TAGS="${LOCAL_TAGS}" \
  REMOTE_TAGS="${REMOTE_TAGS}" \
  NO_FETCH="${NO_FETCH}" \
  REMOTE_NAME="${REMOTE}" \
  node <<'NODE_EOF'
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/;
const NUMERIC_ID_RE = /^(0|[1-9]\d*)$/;
const PRE_ID_RE =
  /^(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*$/;

function fail(code, msg) {
  process.stderr.write(`error: ${msg}\n`);
  process.exit(code);
}

function parseSemver(input) {
  const m = SEMVER_RE.exec(input);
  if (!m) return null;
  return {
    raw: input,
    major: BigInt(m[1]),
    minor: BigInt(m[2]),
    patch: BigInt(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
  };
}

function formatSemver(v) {
  const core = `${v.major}.${v.minor}.${v.patch}`;
  return v.prerelease.length > 0 ? `${core}-${v.prerelease.join('.')}` : core;
}

function compareSemver(a, b) {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;

  const aHasPre = a.prerelease.length > 0;
  const bHasPre = b.prerelease.length > 0;
  if (!aHasPre && !bHasPre) return 0;
  if (!aHasPre && bHasPre) return 1;
  if (aHasPre && !bHasPre) return -1;

  const len = Math.min(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const ai = a.prerelease[i];
    const bi = b.prerelease[i];
    if (ai === bi) continue;
    const aNum = NUMERIC_ID_RE.test(ai);
    const bNum = NUMERIC_ID_RE.test(bi);
    if (aNum && bNum) {
      const av = BigInt(ai);
      const bv = BigInt(bi);
      if (av !== bv) return av < bv ? -1 : 1;
    } else if (aNum && !bNum) {
      return -1;
    } else if (!aNum && bNum) {
      return 1;
    } else {
      return ai < bi ? -1 : 1;
    }
  }
  if (a.prerelease.length !== b.prerelease.length) {
    return a.prerelease.length < b.prerelease.length ? -1 : 1;
  }
  return 0;
}

function bumpSemver(base, kind, preId) {
  if (preId && !PRE_ID_RE.test(preId)) {
    fail(2, `invalid prerelease identifier '${preId}' (must be valid SemVer 2.0.0 prerelease identifiers)`);
  }
  const preParts = preId ? preId.split('.') : [];

  if (kind === 'major') {
    if (preId) {
      return { major: base.major + 1n, minor: 0n, patch: 0n, prerelease: [...preParts, '1'] };
    }
    if (base.prerelease.length > 0 && base.minor === 0n && base.patch === 0n) {
      return { major: base.major, minor: 0n, patch: 0n, prerelease: [] };
    }
    return { major: base.major + 1n, minor: 0n, patch: 0n, prerelease: [] };
  }

  if (kind === 'minor') {
    if (preId) {
      return { major: base.major, minor: base.minor + 1n, patch: 0n, prerelease: [...preParts, '1'] };
    }
    if (base.prerelease.length > 0 && base.patch === 0n) {
      return { major: base.major, minor: base.minor, patch: 0n, prerelease: [] };
    }
    return { major: base.major, minor: base.minor + 1n, patch: 0n, prerelease: [] };
  }

  if (kind === 'patch') {
    if (preId) {
      return { major: base.major, minor: base.minor, patch: base.patch + 1n, prerelease: [...preParts, '1'] };
    }
    if (base.prerelease.length > 0) {
      return { major: base.major, minor: base.minor, patch: base.patch, prerelease: [] };
    }
    return { major: base.major, minor: base.minor, patch: base.patch + 1n, prerelease: [] };
  }

  if (kind === 'prerelease') {
    if (base.prerelease.length === 0) {
      const label = preParts.length > 0 ? preParts : ['rc'];
      return { major: base.major, minor: base.minor, patch: base.patch + 1n, prerelease: [...label, '1'] };
    }

    if (!preId) {
      const nextPre = [...base.prerelease];
      const lastIdx = nextPre.length - 1;
      if (NUMERIC_ID_RE.test(nextPre[lastIdx])) {
        nextPre[lastIdx] = String(BigInt(nextPre[lastIdx]) + 1n);
      } else {
        nextPre.push('1');
      }
      return { major: base.major, minor: base.minor, patch: base.patch, prerelease: nextPre };
    }

    const basePre = base.prerelease;
    const matchesExact =
      basePre.length === preParts.length &&
      preParts.every((p, idx) => basePre[idx] === p);
    const matchesWithCounter =
      basePre.length === preParts.length + 1 &&
      preParts.every((p, idx) => basePre[idx] === p) &&
      NUMERIC_ID_RE.test(basePre[preParts.length]);

    if (matchesExact) {
      return { major: base.major, minor: base.minor, patch: base.patch, prerelease: [...preParts, '1'] };
    }
    if (matchesWithCounter) {
      const nextCount = String(BigInt(basePre[preParts.length]) + 1n);
      return { major: base.major, minor: base.minor, patch: base.patch, prerelease: [...preParts, nextCount] };
    }

    const sameCoreCandidate = {
      major: base.major,
      minor: base.minor,
      patch: base.patch,
      prerelease: [...preParts, '1'],
    };
    if (compareSemver(sameCoreCandidate, base) > 0) {
      return sameCoreCandidate;
    }
    return {
      major: base.major,
      minor: base.minor,
      patch: base.patch + 1n,
      prerelease: [...preParts, '1'],
    };
  }

  fail(2, `unsupported bump kind: ${kind}`);
}

const repoRoot = process.env.REPO_ROOT;
const targetArg = process.env.TARGET_ARG || '';
const useCurrent = process.env.USE_CURRENT === '1';
const preId = process.env.PRE_ID || '';
const noFetch = process.env.NO_FETCH === '1';
const remoteName = process.env.REMOTE_NAME || 'origin';

const manifestRelPaths = [
  'package.json',
  'apps/desktop/package.json',
  'packages/tiling-core/package.json',
  'packages/ui/package.json',
];

const manifests = manifestRelPaths.map((relPath) => {
  const fullPath = path.join(repoRoot, relPath);
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
  } catch (err) {
    fail(1, `failed to parse ${relPath}: ${err.message}`);
  }
  if (typeof parsed.version !== 'string') {
    fail(1, `${relPath} is missing a string "version" field`);
  }
  const semver = parseSemver(parsed.version);
  if (!semver) {
    fail(1, `${relPath} contains invalid SemVer 2.0.0 version '${parsed.version}'`);
  }
  return { relPath, version: parsed.version, semver };
});

const desktopManifest = manifests.find((m) => m.relPath === 'apps/desktop/package.json');
const currentPkgSemver = desktopManifest.semver;
const distinctVersions = Array.from(new Set(manifests.map((m) => m.version)));
const manifestsOutOfSync = distinctVersions.length > 1;

let maxPkgSemver = manifests[0].semver;
for (const m of manifests) {
  if (compareSemver(m.semver, maxPkgSemver) > 0) {
    maxPkgSemver = m.semver;
  }
}

const localTagSet = new Set(
  (process.env.LOCAL_TAGS || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean),
);
const remoteTagSet = new Set(
  (process.env.REMOTE_TAGS || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean),
);

const allTags = new Set([...localTagSet, ...remoteTagSet]);
let latestTagSemver = null;
let latestTagName = null;
let latestTagSource = null;

for (const tag of allTags) {
  if (!tag.startsWith('v')) continue;
  const candidate = parseSemver(tag.slice(1));
  if (!candidate) continue;
  if (!latestTagSemver || compareSemver(candidate, latestTagSemver) > 0) {
    latestTagSemver = candidate;
    latestTagName = tag;
    const inLocal = localTagSet.has(tag);
    const inRemote = remoteTagSet.has(tag);
    if (inLocal && inRemote) latestTagSource = `local + ${remoteName}`;
    else if (inRemote) latestTagSource = `remote '${remoteName}'`;
    else latestTagSource = 'local';
  }
}

let targetSemver;
if (useCurrent) {
  if (manifestsOutOfSync) {
    const details = manifests.map((m) => `${m.relPath}=${m.version}`).join(', ');
    fail(
      2,
      `workspace manifests are out of sync (${details}); pass a strictly newer target version to reconcile them instead of --current`,
    );
  }
  targetSemver = currentPkgSemver;
} else if (['patch', 'minor', 'major', 'prerelease'].includes(targetArg)) {
  let baseSemver = maxPkgSemver;
  if (latestTagSemver && compareSemver(latestTagSemver, baseSemver) > 0) {
    baseSemver = latestTagSemver;
  }
  targetSemver = bumpSemver(baseSemver, targetArg, preId);
} else {
  const normalized = targetArg.startsWith('v') ? targetArg.slice(1) : targetArg;
  const parsed = parseSemver(normalized);
  if (!parsed) {
    fail(
      2,
      `invalid SemVer 2.0.0 target '${targetArg}' (expected MAJOR.MINOR.PATCH[-PRERELEASE] with no leading zeros or build metadata '+')`,
    );
  }
  targetSemver = parsed;
}

const targetVersion = formatSemver(targetSemver);
const targetTag = `v${targetVersion}`;

// Enforce tag non-existence locally and on remote
if (localTagSet.has(targetTag)) {
  fail(2, `tag '${targetTag}' already exists locally`);
}
if (!noFetch && remoteTagSet.has(targetTag)) {
  fail(2, `tag '${targetTag}' already exists on remote '${remoteName}'`);
}

// Enforce strict monotonicity against highest existing v* tag
if (latestTagSemver) {
  const cmpLatest = compareSemver(targetSemver, latestTagSemver);
  if (cmpLatest <= 0) {
    const relation = cmpLatest === 0 ? 'equal to' : 'lower than';
    fail(
      2,
      `target version '${targetVersion}' (${targetTag}) is ${relation} highest existing tag '${latestTagName}' (${latestTagSource}); release versions must be strictly incremental`,
    );
  }
}

// Enforce target >= current workspace manifest versions
const cmpCurrent = compareSemver(targetSemver, currentPkgSemver);
if (cmpCurrent < 0) {
  fail(
    2,
    `target version '${targetVersion}' is lower than current apps/desktop/package.json version '${currentPkgSemver.raw}'; downgrades are not allowed`,
  );
}

const cmpMaxPkg = compareSemver(targetSemver, maxPkgSemver);
if (cmpMaxPkg < 0) {
  const details = manifests.map((m) => `${m.relPath}=${m.version}`).join(', ');
  fail(
    2,
    `target version '${targetVersion}' is lower than highest workspace manifest version '${maxPkgSemver.raw}' (${details}); downgrades are not allowed`,
  );
}

if (manifestsOutOfSync && cmpMaxPkg === 0) {
  const details = manifests.map((m) => `${m.relPath}=${m.version}`).join(', ');
  fail(
    2,
    `workspace manifests are out of sync (${details}); target '${targetVersion}' must be strictly greater than '${maxPkgSemver.raw}' to reconcile all manifests`,
  );
}

const filesToUpdate = manifests
  .filter((m) => m.version !== targetVersion)
  .map((m) => m.relPath);

const plan = {
  currentPkgVersion: currentPkgSemver.raw,
  maxPkgVersion: maxPkgSemver.raw,
  manifestsOutOfSync,
  manifestSummary: manifests.map((m) => `${m.relPath}=${m.version}`),
  latestTagName: latestTagName || '',
  latestTagVersion: latestTagSemver ? latestTagSemver.raw : '',
  latestTagSource: latestTagSource || '',
  targetVersion,
  targetTag,
  isPrerelease: targetSemver.prerelease.length > 0,
  filesToUpdate,
  needsCommit: filesToUpdate.length > 0,
};

process.stdout.write(`${JSON.stringify(plan)}\n`);
NODE_EOF
)" || PLAN_STATUS=$?

if [[ "${PLAN_STATUS}" -ne 0 ]]; then
  exit "${PLAN_STATUS}"
fi

# Extract plan fields cleanly without bash 4+ features
read_plan_field() {
  local field="$1"
  PLAN_JSON="${PLAN_JSON}" FIELD_NAME="${field}" node -e '
    const p = JSON.parse(process.env.PLAN_JSON);
    const v = p[process.env.FIELD_NAME];
    if (Array.isArray(v)) process.stdout.write(v.join("\n"));
    else if (typeof v === "boolean") process.stdout.write(v ? "1" : "0");
    else process.stdout.write(String(v ?? ""));
  '
}

CURRENT_PKG_VERSION="$(read_plan_field currentPkgVersion)"
MANIFESTS_OUT_OF_SYNC="$(read_plan_field manifestsOutOfSync)"
MANIFEST_SUMMARY="$(read_plan_field manifestSummary)"
LATEST_TAG_NAME="$(read_plan_field latestTagName)"
LATEST_TAG_SOURCE="$(read_plan_field latestTagSource)"
TARGET_VERSION="$(read_plan_field targetVersion)"
TARGET_TAG="$(read_plan_field targetTag)"
IS_PRERELEASE="$(read_plan_field isPrerelease)"
NEEDS_COMMIT="$(read_plan_field needsCommit)"
FILES_TO_UPDATE="$(read_plan_field filesToUpdate)"

if [[ -z "${TAG_MESSAGE}" ]]; then
  TAG_MESSAGE="Release ${TARGET_TAG}"
fi

if [[ "${MANIFESTS_OUT_OF_SYNC}" -eq 1 ]]; then
  printf 'warning: workspace manifests are currently out of sync and will be reconciled to %s:\n' "${TARGET_VERSION}" >&2
  while IFS= read -r entry; do
    [[ -z "${entry}" ]] && continue
    printf '  - %s\n' "${entry}" >&2
  done <<< "${MANIFEST_SUMMARY}"
fi

# ---------------------------------------------------------------------------
# 4. Print release summary
# ---------------------------------------------------------------------------
MODE_LABEL="commit, tag & push"
if [[ "${DRY_RUN}" -eq 1 ]]; then
  MODE_LABEL="dry-run"
elif [[ "${NO_PUSH}" -eq 1 ]]; then
  MODE_LABEL="local only (--no-push)"
fi

RELEASE_KIND="stable"
if [[ "${IS_PRERELEASE}" -eq 1 ]]; then
  RELEASE_KIND="prerelease"
fi

LATEST_TAG_DISPLAY="none"
if [[ -n "${LATEST_TAG_NAME}" ]]; then
  LATEST_TAG_DISPLAY="${LATEST_TAG_NAME} (${LATEST_TAG_SOURCE})"
fi

REMOTE_DISPLAY="${REMOTE}"
if [[ "${NEED_REMOTE}" -eq 0 ]]; then
  REMOTE_DISPLAY="none (--no-fetch --no-push)"
fi

PUSH_CMD_DISPLAY="skipped (--no-push)"
if [[ "${NO_PUSH}" -eq 0 ]]; then
  PUSH_CMD_DISPLAY="git push --atomic ${REMOTE} refs/heads/${BRANCH} refs/tags/${TARGET_TAG}"
fi

printf 'Tilde Release Tag Plan\n'
printf '  Mode:             %s\n' "${MODE_LABEL}"
printf '  Repository:       %s\n' "${REPO_ROOT}"
printf '  Branch:           %s\n' "${BRANCH}"
printf '  Remote:           %s\n' "${REMOTE_DISPLAY}"
printf '  Current manifest: %s\n' "${CURRENT_PKG_VERSION}"
printf '  Highest v* tag:   %s\n' "${LATEST_TAG_DISPLAY}"
printf '  Target version:   %s (%s)\n' "${TARGET_VERSION}" "${RELEASE_KIND}"
printf '  Target tag:       %s\n' "${TARGET_TAG}"
printf '  Tag message:      %s\n' "${TAG_MESSAGE}"
if [[ "${NEEDS_COMMIT}" -eq 1 ]]; then
  printf '  Version commit:   chore(release): %s\n' "${TARGET_TAG}"
  printf '  Files to update:\n'
  while IFS= read -r rel_file; do
    [[ -z "${rel_file}" ]] && continue
    printf '    - %s\n' "${rel_file}"
  done <<< "${FILES_TO_UPDATE}"
else
  printf '  Version commit:   none (all 4 workspace manifests already at %s; tagging HEAD)\n' "${TARGET_VERSION}"
fi
printf '  Push command:     %s\n' "${PUSH_CMD_DISPLAY}"

if [[ "${DRY_RUN}" -eq 1 ]]; then
  printf '\nDry-run complete. No files, commits, tags, or remote refs were modified.\n'
  exit 0
fi

# ---------------------------------------------------------------------------
# 5. Interactive confirmation (unless --yes)
# ---------------------------------------------------------------------------
if [[ "${ASSUME_YES}" -eq 0 ]]; then
  if [[ ! -t 0 ]]; then
    die_usage "interactive confirmation requires a TTY; pass --yes (-y) to proceed or --dry-run to preview"
  fi
  printf '\nProceed with release %s? [y/N] ' "${TARGET_TAG}"
  IFS= read -r CONFIRM_REPLY || CONFIRM_REPLY=""
  case "${CONFIRM_REPLY}" in
    y|Y|yes|YES|Yes)
      ;;
    *)
      printf 'Aborted.\n' >&2
      exit 1
      ;;
  esac
fi

# ---------------------------------------------------------------------------
# 6. Update workspace manifests, commit (if changed), tag, and push atomically
# ---------------------------------------------------------------------------
if [[ "${NEEDS_COMMIT}" -eq 1 ]]; then
  REPO_ROOT="${REPO_ROOT}" TARGET_VERSION="${TARGET_VERSION}" node <<'NODE_EOF'
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const repoRoot = process.env.REPO_ROOT;
const targetVersion = process.env.TARGET_VERSION;
const manifestRelPaths = [
  'package.json',
  'apps/desktop/package.json',
  'packages/tiling-core/package.json',
  'packages/ui/package.json',
];

for (const relPath of manifestRelPaths) {
  const fullPath = path.join(repoRoot, relPath);
  const raw = fs.readFileSync(fullPath, 'utf8');
  const origObj = JSON.parse(raw);
  if (origObj.version === targetVersion) continue;

  const trailingNewline = raw.endsWith('\n') ? '\n' : '';
  const versionPattern = /^([ \t]*"version"[ \t]*:[ \t]*)"[^"]*"/m;
  let updated = null;

  if (versionPattern.test(raw)) {
    const candidate = raw.replace(versionPattern, `$1${JSON.stringify(targetVersion)}`);
    try {
      const nextObj = JSON.parse(candidate);
      if (
        nextObj.version === targetVersion &&
        JSON.stringify({ ...nextObj, version: origObj.version }) === JSON.stringify(origObj)
      ) {
        updated = candidate;
      }
    } catch {
      updated = null;
    }
  }

  if (updated === null) {
    const nextObj = { ...origObj, version: targetVersion };
    updated = `${JSON.stringify(nextObj, null, 2)}${trailingNewline}`;
  }

  fs.writeFileSync(fullPath, updated, 'utf8');
}
NODE_EOF

  CHANGED_MANIFESTS="$(git -C "${REPO_ROOT}" status --porcelain -- \
    package.json \
    apps/desktop/package.json \
    packages/tiling-core/package.json \
    packages/ui/package.json)"

  if [[ -n "${CHANGED_MANIFESTS}" ]]; then
    git -C "${REPO_ROOT}" add -- \
      package.json \
      apps/desktop/package.json \
      packages/tiling-core/package.json \
      packages/ui/package.json
    git -C "${REPO_ROOT}" commit -m "chore(release): ${TARGET_TAG}"
  fi
fi

git -C "${REPO_ROOT}" tag -a "${TARGET_TAG}" -m "${TAG_MESSAGE}"

if [[ "${NO_PUSH}" -eq 0 ]]; then
  git -C "${REPO_ROOT}" push --atomic "${REMOTE}" "refs/heads/${BRANCH}" "refs/tags/${TARGET_TAG}"
fi

# ---------------------------------------------------------------------------
# 7. Next-step confirmation
# ---------------------------------------------------------------------------
printf '\nRelease %s complete.\n' "${TARGET_TAG}"
if [[ "${NO_PUSH}" -eq 1 ]]; then
  printf 'Local tag created (--no-push). Push when ready with:\n'
  printf '  git push --atomic %s refs/heads/%s refs/tags/%s\n' "${REMOTE}" "${BRANCH}" "${TARGET_TAG}"
else
  printf 'Pushed branch %s and annotated tag %s to %s.\n' "${BRANCH}" "${TARGET_TAG}" "${REMOTE}"
  GITHUB_URL=""
  case "${REMOTE_URL}" in
    git@github.com:*)
      GH_SLUG="${REMOTE_URL#git@github.com:}"
      GH_SLUG="${GH_SLUG%.git}"
      GITHUB_URL="https://github.com/${GH_SLUG}/actions/workflows/release-mac.yml"
      ;;
    https://github.com/*|http://github.com/*)
      GH_SLUG="${REMOTE_URL#*github.com/}"
      GH_SLUG="${GH_SLUG%.git}"
      GITHUB_URL="https://github.com/${GH_SLUG}/actions/workflows/release-mac.yml"
      ;;
    ssh://git@github.com/*)
      GH_SLUG="${REMOTE_URL#ssh://git@github.com/}"
      GH_SLUG="${GH_SLUG%.git}"
      GITHUB_URL="https://github.com/${GH_SLUG}/actions/workflows/release-mac.yml"
      ;;
  esac
  if [[ -n "${GITHUB_URL}" ]]; then
    printf 'Monitor GitHub Actions macOS release workflow:\n  %s\n' "${GITHUB_URL}"
  fi
fi
