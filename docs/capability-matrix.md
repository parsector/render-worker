# Hermes browser capability matrix (T1.4)

Purpose: state which Hermes browser behaviour survives the move to the worker, before any adapter is written.

## Finding that shapes the whole matrix

Hermes's browser surface is **one tool, `browser_exec`**, and it is not a verb set. It drives the **Browser Use CLI harness** (`browser-harness`, browser-use.com) over CDP, and the harness itself decides what to do inside the page. Supporting tools (`browser_cdp`, `browser_vault`, `browser_dialog`) are attached to that same harness session.

Consequences:

1. The three RPC operations (`screenshot`, `extract`, `readPage`) cannot express `browser_exec`'s work. A "small RPC client" in Hermes is **not** a viable adapter: the harness is the thing that clicks, types, scrolls, switches tabs and evaluates.
2. We measured that a remote harness cannot reach a sandboxed browser: Chromium binds DevTools to loopback, and Playwright exposes no port at all.

## Matrix

| Hermes behaviour | Expressible over the v1 RPC? | Verdict |
|---|---|---|
| Screenshot of a page | yes — `screenshot` | **mapped** |
| Read page text / extract content | yes — `readPage`, `extract` | **mapped** |
| Navigate | indirectly — one URL per call | **emulated** (no history, no reload, no back) |
| Click, type, press, scroll, select, upload | no | **unsupported** |
| Multi-step interaction (login, form, wizard) | no | **unsupported** |
| Tabs and window management | no | **unsupported** |
| Evaluate arbitrary JavaScript | no | **unsupported** (deliberately) |
| Downloads, file dialogs | no | **unsupported** |
| `browser_vault` credential fill | no | **unsupported** |
| `browser_cdp` raw method calls | no | **unsupported** (deliberately) |
| Real-profile / signed-in browsing | no | **unsupported** |
| Cookie persistence across calls | no — fresh browser per job | **unsupported** |

Emulation of `navigate` is honest only for stateless page reads. Anything that carries session state is lost by design, not by omission.

## What this means architecturally

Two coherent options, and only two:

**A. Harness-in-worker.** Run the Browser Use harness *inside* the worker container, next to a sandboxed Chromium it reaches over the local pipe/loopback. Hermes sends command-level requests (a wider contract) and gets an isolated browser with the harness's full behaviour. Cost: a much larger contract, the harness becomes part of the trusted computing base, and its own network egress must be constrained.

**B. Two browser paths, only one hardened.** mcp-search keeps its local browser (owner's decision, 2026-12-15), Hermes keeps `browser_exec` on its local Chromium, and the worker serves only stateless page operations for whatever caller wants them. Cost: the agent container keeps the original exposure; the worker is a partial remedy, not a fix.

The owner's instruction — leave Chromium and Playwright in place inside mcp-search, and allow a non-secure mode — points to **B** for this phase. That must be written down as an accepted risk, not left implicit.

## Sign-off

This list needs the owner's approval before the adapter is written: the **unsupported** rows are behaviours he loses if `browser_exec` is later pointed at the worker.
