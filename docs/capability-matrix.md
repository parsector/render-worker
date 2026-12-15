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

**Owner decision (2026-12-15): option B, with the worker as a triage layer.**

The worker is not a replacement browser. It is the place where a page is *looked at safely before it
is explored*: render once, extract, and report the signals a caller needs to decide whether to go
further with its own `browser_exec`. Hermes keeps its local browser for interactive work; mcp-search
keeps its local browser (also per owner decision). The worker earns its place by making the
first look cheap and disposable, and by returning evidence that argues against exploring further.

That means the stateless operations (`screen`, `extract`, `readPage`, `screenshot`) are the whole
product for now, and `screen` carries most of the value.

The two options, recorded for the record:

**A. Harness-in-worker.** Run the Browser Use harness inside the worker next to a sandboxed Chromium.
Full behaviour, isolated browser, but a far wider contract and the harness joins the trusted
computing base. **Not chosen.**

**B. Two browser paths, one hardened.** The worker serves stateless operations; interactive browsing
stays local. The agent container keeps its original exposure — an accepted risk, stated plainly, not
an oversight. **Chosen.**

## Sign-off

Approved by the owner on the triage rationale: check and find first, so a suspicious page can be
abandoned before an interactive browser touches it.

