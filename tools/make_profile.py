#!/usr/bin/env python3
"""Regenerate the narrow seccomp profile from the pinned upstream default (T1.5).

Usage: python3 tools/make_profile.py [--check]

Source: seccomp/upstream-default.json — identical to moby/moby tag docker-v29.10.1,
sha256 6416b47770785a41ac59073cdc77d9fe98517df2799dc83ef207e622de3053f6.

Delta (frozen, T0.1):
  - capability-gated ALLOW group: kept in the JSON (Docker strips it at container
    creation because of --cap-drop=ALL) — no edit needed.
  - clone: generic rule (mask 0x7E020000, valueTwo 0) PRESERVED. Removing it blocks
    thread creation and node aborts on uv_thread_create.
  - clone: namespace rules added for USER-only, USER|PID|NET, PID-only.
  - unshare: SCMP_CMP_EQ(CLONE_NEWUSER) only.
  - clone3: ERRNO 38 (already upstream).
  - chroot: unconditional ALLOW (upstream gates it on CAP_SYS_CHROOT).

Rules are patched by name MEMBERSHIP, never by exact-name equality, and grouped
entries keep their unrelated syscalls. Nothing here relies on rule ordering.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "seccomp" / "upstream-default.json"
DST = ROOT / "seccomp" / "docker-29.10.1-narrow.json"

CLONE_NEWUSER = 0x10000000
CLONE_NEWPID = 0x20000000
CLONE_NEWNET = 0x40000000
CLONE_NS_MASK = 0x7E020000
TARGETS = {"chroot", "clone", "clone3", "unshare"}


def build() -> dict:
    prof = json.loads(SRC.read_text())
    assert prof["defaultAction"] == "SCMP_ACT_ERRNO", prof["defaultAction"]

    kept, generic_clone = [], None
    for rule in prof["syscalls"]:
        names = rule.get("names", [])
        if not TARGETS.intersection(names):
            kept.append(rule)
            continue
        # preserve the generic clone rule (mask == 0 means "no namespace flags")
        if names == ["clone"] and not rule.get("includes"):
            args = rule.get("args") or []
            if (len(args) == 1 and args[0].get("op") == "SCMP_CMP_MASKED_EQ"
                    and args[0].get("index", 0) == 0 and args[0].get("valueTwo", 0) == 0):
                generic_clone = rule
        rest = [n for n in names if n not in TARGETS]
        if rest:
            trimmed = dict(rule)
            trimmed["names"] = rest
            kept.append(trimmed)

    assert generic_clone, "generic clone rule missing upstream; refusing to build"
    prof["syscalls"] = kept + [generic_clone]

    def masked(value_two: int) -> dict:
        return {"index": 0, "value": CLONE_NS_MASK, "valueTwo": value_two,
                "op": "SCMP_CMP_MASKED_EQ"}

    prof["syscalls"].extend([
        {"names": ["chroot"], "action": "SCMP_ACT_ALLOW",
         "comment": "narrow: userns-only worker"},
        {"names": ["clone"], "action": "SCMP_ACT_ALLOW",
         "comment": "narrow: userns / pid / net combinations",
         "args": [masked(CLONE_NEWUSER),
                  masked(CLONE_NEWUSER | CLONE_NEWPID | CLONE_NEWNET),
                  masked(CLONE_NEWPID)]},
        {"names": ["unshare"], "action": "SCMP_ACT_ALLOW",
         "comment": "narrow: userns only",
         "args": [{"index": 0, "value": CLONE_NEWUSER, "op": "SCMP_CMP_EQ"}]},
        {"names": ["clone3"], "action": "SCMP_ACT_ERRNO", "errnoRet": 38,
         "comment": "narrow: ENOSYS forces the clone fallback"},
    ])
    return prof


def main() -> int:
    prof = build()

    # invariants
    for name in ("chroot", "clone3", "unshare"):
        hits = [r for r in prof["syscalls"] if name in r.get("names", [])]
        assert len(hits) == 1, f"{name}: {len(hits)} rules"
    clones = [r for r in prof["syscalls"] if r.get("names") == ["clone"]]
    assert len(clones) == 2, f"clone: {len(clones)} rules (expected generic + namespaces)"
    # mount/setns/ptrace/umount2 must never be allowed unconditionally: upstream only
    # allows them behind `includes.caps` (stripped by --cap-drop=ALL) or behind args.
    for name in ("mount", "umount2", "setns", "ptrace"):
        for rule in prof["syscalls"]:
            if name in rule.get("names", []) and rule["action"] == "SCMP_ACT_ALLOW":
                assert rule.get("includes") or rule.get("args"), \
                    f"{name} unconditionally allowed"

    rendered = json.dumps(prof, indent=2) + "\n"
    if "--check" in sys.argv:
        current = DST.read_text() if DST.exists() else ""
        if json.loads(current or "{}") != prof:
            print("MISMATCH: checked-in profile differs from regeneration", file=sys.stderr)
            return 1
        print(f"OK: {DST.name} matches regeneration ({len(prof['syscalls'])} rules)")
        return 0

    DST.write_text(rendered)
    print(f"wrote {DST} ({len(prof['syscalls'])} rules)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
